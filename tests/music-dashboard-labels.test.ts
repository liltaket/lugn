import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

class Element {
  textContent = '';
  className = '';
  dataset: Record<string, string> = {};
  children: Element[] = [];
  disabled = false;
  attributes = new Map<string, string>();
  listeners = new Map<string, () => void>();
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  addEventListener(name: string, listener: () => void) {
    this.listeners.set(name, listener);
  }
}

function webPanel() {
  const source = readFileSync(
    new URL('../web/app.js', import.meta.url),
    'utf8',
  );
  // Run production functions with a small DOM, without login/network startup.
  const functions = [
    ...source.matchAll(/^(?:async )?function \w+\([\s\S]*?^\}/gm),
  ]
    .map(([fn]) => fn)
    .join('\n');
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const context = createContext({
    document: { createElement: () => new Element() },
    ...Object.fromEntries(
      [
        'roomPresence',
        'presenceTitle',
        'presenceDetail',
        'healthTitle',
        'healthChip',
        'integrationList',
        'liveStatus',
        'liveStatusLabel',
        'systemAlert',
      ].map((id) => [id, get(id)]),
    ),
    window: {
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
    },
    AbortController,
    Date,
  });
  runInContext(
    `let overviewStale = false; let lastOverviewAt = 0; let lastStreamAt = 0; let overviewInstanceGeneration = 0;
    let overviewInstanceId; let overviewDeliveryRevision = -1;
    let overviewSnapshots = 0;
    const retiredOverviewInstances = new Set();
    let overview = null; let eventSource = null; let pollTimer = null;
    let authProvider = 'token'; let clerkClient = null;
    const API_ROOT = '/ui/api'; const pendingActions = new Set();
    class SessionExpiredError extends Error {}
    ${functions}`,
    context,
  );
  return { context, get };
}

function texts(element: Element): string[] {
  return [element.textContent, ...element.children.flatMap(texts)].filter(
    Boolean,
  );
}

it('keeps desktop Manual selected during suspension and sends explicit Auto hand-back', () => {
  const ui = webPanel();
  runInContext(
    `overview = { musicVolumePolicies: { 'music.room': {
    mode: 'manual', activityReason: 'presence_unknown', authorityControlBlocked: null,
  } } }`,
    ui.context,
  );
  const invoke = vi.fn();
  Object.assign(ui.context, { invokeCapability: invoke });
  const article = runInContext(
    `renderMusicPlayer('music.room', ${JSON.stringify(device)}, [])`,
    ui.context,
  ) as Element;
  const descendants = (item: Element): Element[] => [
    item,
    ...item.children.flatMap(descendants),
  ];
  const auto = descendants(article).find(
    (item) => item.textContent === 'Auto',
  )!;
  const manual = descendants(article).find(
    (item) => item.textContent === 'Manuellt',
  )!;
  expect(manual.attributes.get('aria-pressed')).toBe('true');
  expect(auto.attributes.get('aria-pressed')).toBe('false');
  expect(texts(article)).toContain('Volymstyrningen väntar på närvaro');
  auto.listeners.get('click')!();
  expect(invoke).toHaveBeenCalledWith(
    'music.setVolumeAuthority',
    { target: 'music.room', mode: 'auto' },
    'volume-authority:music.room',
  );
  expect(manual.attributes.get('aria-pressed')).toBe('true');
});

const device = {
  availability: 'available',
  observed: { playback: 'playing', title: 'Track', volume: 0.3 },
  requested: {},
  allowedSources: [],
};

function overviewPayload(
  revision: number,
  deliveryRevision: number,
  playback = 'playing',
  instanceId = 'runtime-a',
) {
  return {
    instanceId,
    deliveryRevision,
    state: {
      revision,
      presence: {},
      lighting: { devices: {} },
      music: {
        devices: {
          'music.room': {
            ...device,
            observed: { ...device.observed, playback },
          },
        },
      },
    },
  };
}

function liveWebPanel() {
  const ui = webPanel();
  type Listener = (event: { data: string }) => void;
  const streams: Array<{
    onmessage?: Listener;
    readyState: number;
    listeners: Map<string, Listener>;
  }> = [];
  class EventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    readyState = 0;
    onmessage?: Listener;
    listeners = new Map<string, Listener>();
    constructor() {
      streams.push(this);
    }
    addEventListener(name: string, listener: Listener) {
      this.listeners.set(name, listener);
    }
    close() {}
  }
  let poll: (() => void) | undefined;
  Object.assign(ui.context['window'] as object, {
    setInterval: (callback: () => void) => {
      poll = callback;
      return 1;
    },
  });
  Object.assign(ui.context, { EventSource });
  runInContext('render = () => {}; startLiveUpdates()', ui.context);
  return {
    ...ui,
    emit: (payload: unknown) =>
      streams[0]!.onmessage?.({ data: JSON.stringify(payload) }),
    beat: (payload: unknown) =>
      streams[0]!.listeners.get('heartbeat')?.({
        data: JSON.stringify(payload),
      }),
    setStreamState: (state: number) => {
      streams[0]!.readyState = state;
    },
    poll: () => poll!(),
    respond: (payload: unknown) => {
      ui.context['fetch'] = async () => ({
        ok: true,
        json: async () => payload,
      });
    },
  };
}

describe('web music observation labels', () => {
  it.each([
    ['playing', 'Spelar', 'Nu spelas'],
    ['paused', 'Pausad', 'Senaste titel'],
    ['idle', 'Inaktiv', 'Senaste titel'],
    ['off', 'Av', 'Senaste titel'],
    ['unknown', 'Okänt', 'Senaste titel'],
  ])('qualifies titles for %s', (playback, label, titleLabel) => {
    const ui = webPanel();
    const value = { ...device, observed: { ...device.observed, playback } };
    const article = runInContext(
      `renderMusicPlayer('music.room', ${JSON.stringify(value)}, [])`,
      ui.context,
    ) as Element;
    const content = texts(article);
    expect(content).toContain(label);
    expect(content).toContain(titleLabel);
    if (playback !== 'playing') expect(content).not.toContain('Nu spelas');
  });

  it.each(['unavailable', 'offline'])(
    'marks cached values when %s and disables commands',
    (state) => {
      const ui = webPanel();
      const value = {
        ...device,
        availability: state === 'unavailable' ? state : 'available',
      };
      runInContext(`overviewStale = ${state === 'offline'}`, ui.context);
      const article = runInContext(
        `renderMusicPlayer('music.room', ${JSON.stringify(value)}, [])`,
        ui.context,
      ) as Element;
      expect(texts(article)).toContain('Senast rapporterad titel');
      expect(texts(article)).toContain('Senast rapporterad uppspelning');
      const descendants = (item: Element): Element[] => [
        item,
        ...item.children.flatMap(descendants),
      ];
      expect(
        descendants(article).filter(
          (item) => item.textContent === 'Spela / återuppta',
        )[0]?.disabled,
      ).toBe(true);
    },
  );

  it.each(['pending', 'failed', 'unconfirmed'])(
    'keeps %s requests separate from reported playback',
    (status) => {
      const ui = webPanel();
      const value = {
        ...device,
        observed: { ...device.observed, playback: 'paused' },
        requested: { playback: 'playing' },
      };
      const commands = [
        {
          target: 'music.room',
          requested: { property: 'playback', value: 'playing' },
          status,
        },
      ];
      const article = runInContext(
        `renderMusicPlayer('music.room', ${JSON.stringify(value)}, ${JSON.stringify(commands)})`,
        ui.context,
      ) as Element;
      expect(texts(article)).toContain('Pausad');
      expect(texts(article)).not.toContain('Nu spelas');
      expect(
        texts(article).some((text) => text.startsWith('Lugn begär: Spela')),
      ).toBe(true);
    },
  );

  it('qualifies presence after failed polling and restores it after recovery', async () => {
    vi.useFakeTimers();
    try {
      const ui = webPanel();
      const data = {
        state: {
          revision: 1,
          presence: { state: 'occupied', personCount: 2 },
          lighting: { devices: {} },
        },
        health: {},
      };
      const fetch = vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => data,
        });
      Object.assign(ui.context, { fetch, data });
      runInContext(
        `overview = data; render = () => renderRoomStatus(overview)`,
        ui.context,
      );
      await runInContext('refreshOverview()', ui.context);
      expect(ui.get('presenceTitle').textContent).toBe(
        'Senast rapporterat: Någon i rummet',
      );
      await runInContext('refreshOverview()', ui.context);
      expect(ui.get('presenceTitle').textContent).toBe('Någon i rummet');
    } finally {
      vi.useRealTimers();
    }
  });
  it('says the room looks empty and counts the exit grace down on the server clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    try {
      const ui = webPanel();
      const data = {
        // The server's clock is a minute off the browser's; only elapsed time may matter.
        generatedAt: 5_000_000,
        state: {
          revision: 1,
          presence: {
            state: 'occupied',
            personCount: 1,
            exitPending: { startedAt: 5_000_000 - 6_000, until: 5_014_000 },
          },
          lighting: { devices: {} },
        },
        health: {},
      };
      Object.assign(ui.context, { data });
      runInContext(
        'overview = data; overviewReceivedAt = Date.now(); renderRoomStatus(overview)',
        ui.context,
      );
      expect(ui.get('presenceTitle').textContent).toBe('Rummet verkar tomt');
      expect(ui.get('presenceDetail').textContent).toContain('om 14 s');
      expect(ui.get('roomPresence').dataset['tone']).toBe('warn');
      vi.advanceTimersByTime(4_000);
      runInContext('renderRoomStatus(overview)', ui.context);
      expect(ui.get('presenceDetail').textContent).toContain('om 10 s');
      vi.advanceTimersByTime(20_000);
      runInContext('renderRoomStatus(overview)', ui.context);
      expect(ui.get('presenceDetail').textContent).toContain('släcks nu');
      // A fresh wait after an unknown report is just as real, and just as visible.
      runInContext(
        "overview.state.presence.state = 'unknown'; overview.state.presence.exitPending = { startedAt: 5_000_000, until: 5_020_000 }; renderRoomStatus(overview)",
        ui.context,
      );
      expect(ui.get('presenceTitle').textContent).toBe('Rummet verkar tomt');
      runInContext(
        "overview.state.presence.state = 'occupied'; delete overview.state.presence.exitPending",
        ui.context,
      );
      // Without a wait, nothing changes.
      runInContext('renderRoomStatus(overview)', ui.context);
      expect(ui.get('presenceTitle').textContent).toBe('Någon i rummet');
      expect(ui.get('roomPresence').dataset['tone']).toBe('good');
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['http-first', 'sse-first'])(
    'orders HTTP and SSE snapshots regardless of arrival order: %s',
    async (order) => {
      const ui = liveWebPanel();
      const older = overviewPayload(10, 10, 'playing');
      const newer = overviewPayload(11, 11, 'paused');
      if (order === 'http-first') {
        ui.respond(newer);
        await runInContext('refreshOverview()', ui.context);
        ui.emit(older);
      } else {
        let release!: (value: unknown) => void;
        ui.context['fetch'] = () =>
          new Promise((resolve) => {
            release = resolve;
          });
        const poll = runInContext('refreshOverview()', ui.context);
        ui.emit(newer);
        release({ ok: true, json: async () => older });
        await poll;
      }
      expect(runInContext('overview.state.revision', ui.context)).toBe(11);
      expect(
        runInContext(
          "overview.state.music.devices['music.room'].observed.playback",
          ui.context,
        ),
      ).toBe('paused');
    },
  );

  it.each([false, true])(
    'accepts the newest overlapping poll (reverse completion: %s)',
    async (reverse) => {
      const ui = liveWebPanel();
      const releases: Array<(value: unknown) => void> = [];
      ui.context['fetch'] = () =>
        new Promise((resolve) => releases.push(resolve));
      const first = runInContext('refreshOverview()', ui.context);
      const second = runInContext('refreshOverview()', ui.context);
      const old = () =>
        releases[0]!({ ok: true, json: async () => overviewPayload(12, 12) });
      const fresh = () =>
        releases[1]!({ ok: true, json: async () => overviewPayload(13, 13) });
      if (reverse) {
        fresh();
        await second;
        old();
        await first;
      } else {
        old();
        await first;
        fresh();
        await second;
      }
      expect(runInContext('overview.state.revision', ui.context)).toBe(13);
    },
  );

  it('orders equal-revision health changes, accepts restart and rejects retired or obsolete in-flight instances', async () => {
    const ui = liveWebPanel();
    ui.emit(overviewPayload(100, 100));
    ui.respond({
      ...overviewPayload(100, 102),
      musicObservationTrust: { 'music.room': false },
    });
    await runInContext('refreshOverview()', ui.context);
    ui.emit({
      ...overviewPayload(100, 101),
      musicObservationTrust: { 'music.room': true },
    });
    expect(
      runInContext("overview.musicObservationTrust['music.room']", ui.context),
    ).toBe(false);
    ui.emit({
      ...overviewPayload(100, 103),
      musicObservationTrust: { 'music.room': true },
    });
    expect(
      runInContext("overview.musicObservationTrust['music.room']", ui.context),
    ).toBe(true);
    let release!: (value: unknown) => void;
    ui.context['fetch'] = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const poll = runInContext('refreshOverview()', ui.context);
    ui.emit(overviewPayload(1, 1, 'paused', 'runtime-b'));
    release({
      ok: true,
      json: async () => overviewPayload(200, 200, 'playing', 'runtime-c'),
    });
    await poll;
    ui.emit(overviewPayload(201, 201));
    expect(runInContext('overview.instanceId', ui.context)).toBe('runtime-b');
    expect(runInContext('overview.state.revision', ui.context)).toBe(1);
  });

  it('brings the revision, update time and server clock forward from a heartbeat', async () => {
    const ui = liveWebPanel();
    ui.emit({
      ...overviewPayload(10, 10),
      generatedAt: 1_000,
      state: { ...overviewPayload(10, 10).state, updatedAt: 900 },
    });
    const music = runInContext('overview.state.music', ui.context);
    const beat = (instanceId: string, delivery: number, revision: number) =>
      ui.beat({
        instanceId,
        deliveryRevision: delivery,
        generatedAt: 5_000 + delivery,
        state: { revision, updatedAt: 4_000 + revision },
      });
    runInContext(
      'var renders = 0; render = () => { renders += 1; }',
      ui.context,
    );
    beat('runtime-a', 14, 12);
    expect(runInContext('overview.state.revision', ui.context)).toBe(12);
    // Every accepted heartbeat redraws, so texts that count time keep moving.
    beat('runtime-a', 14, 12);
    expect(runInContext('renders', ui.context)).toBe(2);
    expect(runInContext('overview.state.updatedAt', ui.context)).toBe(4_012);
    expect(runInContext('overview.generatedAt', ui.context)).toBe(5_014);
    // Only the counters move: what the panel draws stays the last snapshot.
    expect(runInContext('overview.state.music', ui.context)).toBe(music);
    // Another instance or an older delivery changes nothing.
    beat('runtime-b', 20, 30);
    beat('runtime-a', 13, 30);
    expect(runInContext('overview.state.revision', ui.context)).toBe(12);
    // A slower HTTP read from before the heartbeat cannot replace it.
    ui.respond(overviewPayload(11, 11, 'paused'));
    await runInContext('refreshOverview()', ui.context);
    expect(
      runInContext(
        "overview.state.music.devices['music.room'].observed.playback",
        ui.context,
      ),
    ).toBe('playing');
  });

  it('reads the overview only while the live stream is closed or silent', () => {
    vi.useFakeTimers();
    try {
      const ui = liveWebPanel();
      const fetch = vi.fn(() => new Promise(() => undefined));
      Object.assign(ui.context, { fetch });
      ui.emit(overviewPayload(1, 1));
      ui.setStreamState(1);
      ui.poll();
      expect(fetch).not.toHaveBeenCalled();
      vi.advanceTimersByTime(15_000);
      ui.beat({
        instanceId: 'runtime-a',
        deliveryRevision: 2,
        generatedAt: 0,
        state: { revision: 1 },
      });
      vi.advanceTimersByTime(15_000);
      ui.poll();
      expect(fetch).not.toHaveBeenCalled();
      // Open but silent for over 20 s: read at this tick, before the
      // snapshot counts as stale.
      vi.advanceTimersByTime(6_000);
      ui.poll();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(runInContext('overviewStale', ui.context)).toBe(false);
      // A closed or reconnecting stream is backed by the read as before.
      ui.emit(overviewPayload(2, 3));
      ui.setStreamState(0);
      ui.poll();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps reading a silent open stream after its own read answered', async () => {
    vi.useFakeTimers();
    try {
      const ui = liveWebPanel();
      const fetch = vi.fn(async () => ({
        ok: true,
        json: async () => overviewPayload(1, 1),
      }));
      Object.assign(ui.context, { fetch });
      ui.emit(overviewPayload(1, 1));
      ui.setStreamState(1);
      for (const tick of [1, 2]) {
        await vi.advanceTimersByTimeAsync(tick === 1 ? 30_000 : 15_000);
        ui.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledTimes(tick);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    // stream state, snapshot during the request, snapshot 1 s after, reads at once, reads after 2 s
    ['open, change arrived with the request', 1, true, false, 0, 0],
    ['open, change arrives just after', 1, false, true, 0, 0],
    ['open, nothing arrives', 1, false, false, 0, 1],
    ['reconnecting', 0, false, false, 1, 1],
  ])(
    'reads the overview after an action only when the live stream does not bring it: %s',
    async (_, readyState, during, after, readsAtOnce, readsLater) => {
      vi.useFakeTimers();
      try {
        const ui = webPanel();
        const reads = () =>
          fetch.mock.calls.filter(([url]) => url.endsWith('/overview')).length;
        const fetch = vi.fn(async (url: string) => {
          // A read that never answers: the action must not wait for it.
          if (url.endsWith('/overview'))
            return new Promise<never>(() => undefined);
          if (during)
            runInContext('acceptOverview(overviewPayload(2, 2))', ui.context);
          return {
            ok: true,
            status: 200,
            json: async () => ({ sceneRevision: 2 }),
          };
        });
        Object.assign(ui.context, {
          fetch,
          overviewPayload,
          EventSource: { OPEN: 1 },
        });
        runInContext(
          `let csrfToken = 'csrf'; eventSource = { readyState: ${readyState} };
          acceptOverview(overviewPayload(1, 1));
          render = () => {}; setActionMessage = () => {};`,
          ui.context,
        );
        await runInContext(
          "invokeCapability('lighting.activateScene', { sceneId: 'scene.cozy' }, 'scene')",
          ui.context,
        );
        expect(fetch.mock.calls.map(([url]) => url)).toContain(
          '/ui/api/capabilities/lighting.activateScene',
        );
        expect(reads()).toBe(readsAtOnce);
        // The buttons are free again without waiting for any read.
        expect(runInContext("pendingActions.has('scene')", ui.context)).toBe(
          false,
        );
        await vi.advanceTimersByTimeAsync(1000);
        if (after)
          runInContext('acceptOverview(overviewPayload(2, 2))', ui.context);
        await vi.advanceTimersByTimeAsync(1500);
        expect(reads()).toBe(readsLater);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('remembers only a few retired instances however often Lugn restarts', () => {
    const ui = liveWebPanel();
    for (let restart = 1; restart <= 40; restart += 1)
      ui.emit(overviewPayload(1, 1, 'paused', `runtime-${restart}`));
    expect(runInContext('retiredOverviewInstances.size', ui.context)).toBe(16);
    ui.emit(overviewPayload(2, 2, 'paused', 'runtime-39'));
    expect(runInContext('overview.instanceId', ui.context)).toBe('runtime-40');
  });

  it('qualifies HA-disconnected observations while keeping commands available', () => {
    const ui = webPanel();
    runInContext(
      `overview = {health:{integrations:{home_assistant:'disconnected'}}}`,
      ui.context,
    );
    const article = runInContext(
      `renderMusicPlayer('music.room', ${JSON.stringify(device)}, [])`,
      ui.context,
    ) as Element;
    expect(texts(article)).toContain('Senast rapporterad titel');
    expect(texts(article)).not.toContain('Nu spelas');
  });

  it('keeps cached observations qualified while HA is connected but unreconciled', () => {
    const ui = webPanel();
    runInContext(
      `overview = { health: { integrations: { home_assistant: 'connected' } }, musicObservationTrust: { 'music.room': false } }`,
      ui.context,
    );
    const article = runInContext(
      `renderMusicPlayer('music.room', ${JSON.stringify(device)}, [])`,
      ui.context,
    ) as Element;
    expect(texts(article)).toContain('Senast rapporterad uppspelning');
    expect(texts(article)).toContain('Senast rapporterad volym');
    expect(texts(article)).not.toContain('Nu spelas');
  });

  it('qualifies older observations without permanently locking controls after recovery', () => {
    const ui = webPanel();
    const commands = [
      {
        target: 'music.room',
        requested: { property: 'playback', value: 'paused' },
        status: 'unconfirmed',
        recovery: { verifiedAt: 10, reported: { playback: 'paused' } },
      },
    ];
    const article = runInContext(
      `renderMusicPlayer('music.room', ${JSON.stringify(device)}, ${JSON.stringify(commands)})`,
      ui.context,
    ) as Element;
    expect(texts(article)).toContain('Senast rapporterad uppspelning');
    const descendants = (item: Element): Element[] => [
      item,
      ...item.children.flatMap(descendants),
    ];
    expect(
      descendants(article).find(
        (item) => item.textContent === 'Spela / återuppta',
      )?.disabled,
    ).toBe(false);
  });
});
