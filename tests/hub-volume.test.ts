import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedMusicAdapter } from '../src/adapters/simulated-music.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import { FakeClock } from '../src/core/clock.js';
import {
  MusicCommandRecoverySchema,
  type ComputerPlaybackRouteSnapshot,
  type MusicCommandRecord,
} from '../src/core/schemas.js';
import { lightingFeedbackBrowserScript } from '../src/runtime/lighting-feedback-script.js';
import { flush } from './support/async.js';
import { runBrowserScript } from './support/browser-script.js';
import {
  HubElement,
  hubElements,
  hubEventSources,
  type HubListener,
} from './support/hub-dom.js';

type Listener = HubListener;

/** display.js shows what it renders; everything else starts hidden. */
class Element extends HubElement {
  override hidden = true;
}

const microtasks = () => flush(30);

function dashboard(
  initialVolume = 0.3,
  streaming = false,
  presenceCorrection = false,
) {
  const clock = new FakeClock(Date.parse('2026-10-03T12:00:00Z'));
  const adapter = new SimulatedMusicAdapter(clock);
  const engine = new LugnEngine(clock, {
    deviceIds: [],
    scenes: [],
    music: { targets: { 'music.room': ['Optical'] }, adapter },
  });
  const registry = new CapabilityRegistry(engine);
  const observe = (
    volume: number | null,
    playback: 'playing' | 'paused' = 'paused',
  ) =>
    adapter.observe('music.room', {
      playback,
      volume,
      source: 'Optical',
      title: null,
    });
  observe(initialVolume);
  const get = hubElements(() => new Element());
  const documentListeners = new Map<string, Listener>();
  const windowListeners = new Map<string, Listener>();
  const { streams, EventSource } = hubEventSources();
  const document = {
    visibilityState: 'visible',
    querySelector: get,
    createElement: () => new Element(),
    createTextNode: (text: string) => {
      const node = new Element();
      node.textContent = text;
      return node;
    },
    addEventListener: (type: string, listener: Listener) =>
      documentListeners.set(type, listener),
  };
  const apiCalls: Array<{
    target: string;
    request: { property: string; value: number | string };
  }> = [];
  const authorityCalls: Array<{ target: string; mode: 'auto' | 'manual' }> = [];
  let nextStateGate: Promise<void> | undefined;
  let nextStateStatus = 200;
  let stateReads = 0;
  let presenceCorrections = 0;
  const held: Array<() => void> = [];
  const holdNextState = (status = 200) => {
    nextStateStatus = status;
    let release = () => {};
    nextStateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    held.push(release);
    return release;
  };
  const fetch = async (
    url: string,
    options: { method: string; body?: string },
  ) => {
    if (options.method === 'GET') {
      // HTTP serializes the real engine state. A successful control response does
      // not fabricate a media-player observation; the adapter controls feedback.
      const snapshot = JSON.parse(
        JSON.stringify({
          state: engine.state,
          scenes: [],
          role: 'desk',
          instanceId: 'runtime-a',
          deliveryRevision: stateReads + 1,
          generatedAt: clock.now(),
          presenceCountCorrectionAvailable: presenceCorrection,
          musicVolumePolicies: engine.getMusicVolumePolicySnapshots(),
          musicPlaybackPolicies: engine.getMusicPlaybackPolicySnapshots(),
        }),
      ) as unknown;
      stateReads += 1;
      const gate = nextStateGate;
      const status = nextStateStatus;
      nextStateGate = undefined;
      nextStateStatus = 200;
      if (gate) await gate;
      return { ok: status === 200, status, json: async () => snapshot };
    }
    if (url.endsWith('/display-api/presence-count-one')) {
      expect(JSON.parse(options.body ?? '{}')).toEqual({});
      presenceCorrections += 1;
      return { ok: true, json: async () => ({ accepted: true, count: 1 }) };
    }
    if (url.endsWith('/display-api/volume-authority')) {
      const input = JSON.parse(options.body ?? '{}') as {
        target: string;
        mode: 'auto' | 'manual';
      };
      authorityCalls.push(input);
      try {
        const result = await registry.invoke(
          'music.setVolumeAuthority',
          input,
          {
            actor: { type: 'user', id: 'nest-dashboard:desk' },
            source: 'lugn.cast_dashboard.desk',
          },
        );
        return { ok: true, json: async () => result };
      } catch (error) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: (error as { code: string }).code }),
        };
      }
    }
    const body = JSON.parse(options.body ?? '{}') as {
      target: string;
      request:
        | { property: 'volume'; value: number }
        | { property: 'playback'; value: 'playing' | 'paused' };
    };
    apiCalls.push(body);
    if (!url.endsWith('/display-api/music'))
      throw new Error('Unexpected music command');
    try {
      const result = await registry.invoke(
        body.request.property === 'volume'
          ? 'music.setVolume'
          : body.request.value === 'playing'
            ? 'music.play'
            : 'music.pause',
        body.request.property === 'volume'
          ? { target: body.target, volume: body.request.value }
          : { target: body.target },
        {
          actor: { type: 'user', id: 'nest-dashboard' },
          source: 'lugn.cast_dashboard',
        },
      );
      return { ok: true, json: async () => result };
    } catch {
      // Match the display server's response when the adapter rejects a request.
      return {
        ok: false,
        status: 502,
        json: async () => ({ error: 'capability_failed' }),
      };
    }
  };
  const context = createContext({
    location: { pathname: `/k/${'a'.repeat(32)}/` },
    document,
    fetch,
    Date,
    Intl,
    AbortController,
    console,
    window: {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      addEventListener: (type: string, listener: Listener) =>
        windowListeners.set(type, listener),
      ...(streaming ? { EventSource } : {}),
    },
  });
  runInContext(lightingFeedbackBrowserScript, context);
  runBrowserScript(context, 'src/ui/display.js');
  return {
    clock,
    adapter,
    engine,
    observe,
    presence: (presence: 'occupied' | 'unknown', personCount: number | null) =>
      engine.handlePresence({
        type: 'presence.changed',
        presence,
        personCount,
      }),
    get,
    apiCalls,
    authorityCalls,
    context,
    holdNextState,
    stateReads: () => stateReads,
    presenceCorrections: () => presenceCorrections,
    streams,
    document,
    documentListeners,
    windowListeners,
    payload: () => ({
      state: structuredClone(engine.state),
      scenes: [],
      role: 'desk',
      generatedAt: clock.now(),
      presenceCountCorrectionAvailable: presenceCorrection,
      musicVolumePolicies: engine.getMusicVolumePolicySnapshots(),
      musicPlaybackPolicies: engine.getMusicPlaybackPolicySnapshots(),
    }),
    render: (value: unknown) =>
      runInContext(`render(${JSON.stringify(value)})`, context),
    /** Pushes a stream message from the current runtime instance. */
    deliver: (value: object, deliveryRevision: number, stream = 0) =>
      streams[stream]!.emit({
        ...value,
        instanceId: 'runtime-a',
        deliveryRevision,
      }),
    /** Releases held state reads, closes the page and the engine. */
    close: async () => {
      for (const release of held) release();
      await microtasks();
      windowListeners.get('pagehide')?.();
      engine.dispose();
    },
  };
}

const opened: Array<ReturnType<typeof dashboard>> = [];
/** A dashboard on fake timers after its first state read; closed after the test. */
async function open(...args: Parameters<typeof dashboard>) {
  vi.useFakeTimers();
  const ui = dashboard(...args);
  opened.push(ui);
  await microtasks();
  return ui;
}

afterEach(async () => {
  for (const ui of opened.splice(0)) await ui.close();
  vi.useRealTimers();
});

it.each(['bed', 'desk'] as const)(
  'keeps %s correction acknowledgement distinct from reported occupancy and music Details',
  async (role) => {
    const ui = await open(0.3, false, true);
    await ui.presence('occupied', 2);
    ui.render({ ...ui.payload(), role });
    const before = structuredClone(ui.engine.state.presence);
    const button = ui.get('#presence-count-one');
    expect(button.hidden).toBe(false);
    ui.get('#music-details-button').click();
    expect(ui.get('#music-details').hidden).toBe(false);
    button.click();
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    await microtasks();
    expect(ui.presenceCorrections()).toBe(1);
    expect(button.disabled).toBe(false);
    expect(ui.engine.state.presence).toEqual(before);
    expect(ui.get('#room-presence').textContent).toContain('2 personer');
    expect(ui.get('#toast').textContent).toBe(
      'Räknaren har bekräftat 1 person. Väntar på sensorstatus.',
    );
    expect(ui.get('#music-details').hidden).toBe(false);
  },
);

describe('Hub role action hierarchy', () => {
  const sceneIds = [
    'scene.movie_light',
    'scene.soft_light',
    'scene.focus_light',
    'scene.all_off',
    'scene.everyday_light',
    'scene.sleep',
  ];
  it.each(['bed', 'desk'])(
    'keeps larger configured scene sets paired for %s without hiding actions',
    async (role) => {
      const ui = await open();
      const ids = [...sceneIds, 'scene.extra_a', 'scene.extra_b'];
      ui.render({
        ...ui.payload(),
        role,
        scenes: ids.map((id) => ({ id, name: id, lighting: {} })),
      });
      const buttons = ui.get('#scene-grid').children;
      expect(buttons).toHaveLength(6);
      expect(ui.get('#scene-off').hidden).toBe(false);
      expect(ui.get('#scene-pagination').hidden).toBe(false);
      expect(
        buttons.every((button) => button.dataset['featured'] === 'false'),
      ).toBe(true);
      expect(
        buttons.slice(0, 2).map((button) => button.dataset['scene']),
      ).toEqual(
        role === 'bed'
          ? ['scene.soft_light', 'scene.sleep']
          : ['scene.focus_light', 'scene.everyday_light'],
      );
    },
  );
  it('leaves custom presets off the Hub, so the room scenes need no paging', async () => {
    const ui = await open();
    const ids = [
      'scene.all_off',
      'scene.soft_light',
      'scene.everyday_light',
      'scene.movie_light',
      'scene.focus_light',
      'scene.party',
      'scene.custom_ring',
      'scene.custom_ceiling',
    ];
    ui.render({
      ...ui.payload(),
      role: 'bed',
      scenes: ids.map((id) => ({ id, name: id, lighting: {} })),
    });
    const shown = ui
      .get('#scene-grid')
      .children.map((button) => button.dataset['scene']);
    expect(shown).toHaveLength(5);
    expect(shown.some((id) => id?.startsWith('scene.custom_'))).toBe(false);
    expect(ui.get('#scene-pagination').hidden).toBe(true);
  });
  it.each([
    [
      'bed',
      [
        'scene.all_off',
        'scene.soft_light',
        'scene.sleep',
        'scene.everyday_light',
        'scene.movie_light',
        'scene.focus_light',
      ],
      true,
    ],
    [
      'desk',
      [
        'scene.focus_light',
        'scene.everyday_light',
        'scene.all_off',
        'scene.soft_light',
        'scene.movie_light',
        'scene.sleep',
      ],
      false,
    ],
    [
      'unrecognized',
      [
        'scene.all_off',
        'scene.soft_light',
        'scene.everyday_light',
        'scene.movie_light',
        'scene.focus_light',
        'scene.sleep',
      ],
      true,
    ],
  ] as const)(
    'orders configured actions for %s with one-touch controls',
    async (role, expected, djFirst) => {
      const ui = await open();
      const payload = {
        ...ui.payload(),
        role,
        scenes: sceneIds.map((id) => ({ id, name: id, lighting: {} })),
      };
      ui.render(payload);
      expect(
        ui.get('#scene-grid').children.map((button) => button.dataset['scene']),
      ).toEqual(expected.filter((id) => id !== 'scene.all_off'));
      expect(
        ui
          .get('#scene-grid')
          .children.filter((button) => button.dataset['featured'] === 'true')
          .map((button) => button.dataset['scene']),
      ).toEqual(expected.filter((id) => id !== 'scene.all_off').slice(0, 1));
      expect(ui.get('#music-presets').children.slice(0, 2)).toEqual(
        djFirst
          ? [ui.get('#music-preset-dj'), ui.get('#music-preset-optical')]
          : [ui.get('#music-preset-optical'), ui.get('#music-preset-dj')],
      );
      const before = structuredClone(ui.engine.state.presence);
      ui.get('#music-playback').click();
      await microtasks();
      expect(ui.apiCalls).toHaveLength(1);
      expect(ui.engine.state.presence).toEqual(before);
    },
  );
  it('keeps missing preferred scenes and music honest while adapting roles', async () => {
    const ui = await open();
    const payload = {
      ...ui.payload(),
      role: 'desk',
      scenes: [
        { id: 'scene.custom', name: 'Custom', lighting: {} },
        { id: 'scene.soft_light', name: 'Mysljus', lighting: {} },
      ],
    };
    payload.state.music.devices = {};
    ui.render(payload);
    expect(
      ui.get('#scene-grid').children.map((button) => button.dataset['scene']),
    ).toEqual(['scene.soft_light', 'scene.custom']);
    expect(ui.get('#music-playback').disabled).toBe(true);
    expect(ui.get('#music-preset-optical').disabled).toBe(true);
    expect(ui.get('#music-preset-dj').disabled).toBe(true);
    expect(ui.get('#app-root').dataset['role']).toBe('desk');
    expect(
      ui
        .get('#scene-grid')
        .children.some((button) => button.dataset['scene'] === 'scene.sleep'),
    ).toBe(false);
    const before = ui.get('#music-presets').children;
    ui.render({ ...payload, role: 'bed' });
    expect(ui.get('#music-presets').children[0]).toBe(
      ui.get('#music-preset-dj'),
    );
    expect(ui.get('#music-presets').children).not.toBe(before);
    expect(
      ui.get('#scene-grid').children.map((button) => button.dataset['scene']),
    ).toEqual(['scene.soft_light', 'scene.custom']);
  });
});

function explainedMusic(ui: ReturnType<typeof dashboard>) {
  const now = Date.now();
  const payload = ui.payload();
  return {
    ...payload,
    generatedAt: now,
    state: {
      ...payload.state,
      music: {
        ...payload.state.music,
        volumeChanges: {
          'music.room': {
            volume: 0.6,
            observedAt: now,
            provenance: { actor: { type: 'automation' }, source: 'lugn.music' },
            attribution: 'matched',
          },
        },
        decisions: payload.state.music.decisions ?? [],
      },
    },
    musicVolumePolicies: {
      'music.room': {
        activeOwner: 'manual',
        lastIntentActor: 'manual',
        controller: 'you',
        automatic: false,
        policyEnabled: true,
        policyActive: false,
        activityReason: 'manual_hold',
        manualHold: {
          volume: 0.4,
          createdAt: now,
          expiresAt: now + 10 * 60_000,
          provenance: { actor: { type: 'user' }, source: 'dashboard' },
        },
        baseline: 0.4,
        baselineSource: 'user',
        dailyOffset: -0.05,
        personOffset: -0.1,
        target: 0.25,
        effectiveTarget: 0.4,
      },
    },
    musicPlaybackPolicies: {
      'music.room': {
        activityReason: 'manual_pause',
        entryEligible: false,
        quietHours: true,
        manualPause: { createdAt: now },
        resumeExpiresAt: null,
      },
    },
  };
}

type ComputerNowPlayingProjection = {
  status: 'playing' | 'idle' | 'unavailable' | 'ambiguous';
  title: string | null;
  artist: string | null;
  application: string | null;
  deviceId: string;
  reason: string;
};

type ComputerSnapshot = ReturnType<ReturnType<typeof dashboard>['payload']> & {
  computerNowPlaying?: Record<string, ComputerNowPlayingProjection>;
};

/** A receiver on Optical In showing preset 4, with this computer projection. */
function mappedComputerPayload(
  ui: ReturnType<typeof dashboard>,
  values: Partial<ComputerNowPlayingProjection>,
): ComputerSnapshot {
  const projection: ComputerNowPlayingProjection = {
    status: 'playing',
    title: null,
    artist: 'Artist',
    application: 'Spotify',
    deviceId: 'kuffe',
    reason: 'active_audio',
    ...values,
  };
  const payload = ui.payload() as ComputerSnapshot;
  Object.assign(payload.state.music.devices['music.room']!.observed, {
    playback: 'playing',
    source: 'Optical In',
    title: '4',
  });
  payload.computerNowPlaying = { 'music.room': projection };
  return payload;
}

function withComputerPlayback(
  payload: ReturnType<ReturnType<typeof dashboard>['payload']>,
  route: ComputerPlaybackRouteSnapshot,
) {
  payload.state.music.computerPlayback = { 'music.room': route };
  return payload;
}

function desktopMusicCommand(
  id: string,
  issuedAt: number,
  status: MusicCommandRecord['status'],
  requested: MusicCommandRecord['requested'] = {
    property: 'playback',
    value: 'paused',
  },
): MusicCommandRecord {
  return {
    id,
    target: 'music.room',
    requested,
    issuedAt,
    status,
    ...(status === 'pending' ? { acceptedAt: issuedAt } : {}),
    provenance: { actor: { type: 'user' }, source: 'test.desktop' },
  };
}

describe('Hub music authority explanations', () => {
  it('keeps an outstanding volume request visible after a newer playback request confirms', async () => {
    const ui = await open();
    const human = {
      actor: { type: 'user' as const },
      source: 'test.dashboard',
    };
    await ui.engine.requestMusic(
      'music.room',
      { property: 'volume', value: 0.4 },
      human,
    );
    await ui.engine.requestMusic(
      'music.room',
      { property: 'playback', value: 'paused' },
      human,
    );
    ui.observe(0.3);
    await runInContext('refresh()', ui.context);
    expect(
      ui.engine.state.music.commands.map((command) => command.status),
    ).toEqual(['pending', 'confirmed']);
    expect(ui.get('#music-command-state').textContent).toContain('Volym');
    expect(ui.get('#music-command-state').textContent).toContain('inväntar');
    expect(ui.get('#music-volume-value').textContent).toBe('30%');
  });

  it('marks cached controller authority and volume as stale after connection loss', async () => {
    const ui = await open();
    const payload = explainedMusic(ui);
    Object.assign(payload.musicPlaybackPolicies['music.room'], {
      entryEligible: true,
      quietHours: false,
      manualPause: null,
    });
    ui.render(payload);
    runInContext(
      "setConnection('offline', 'Lugn svarar inte'); renderMusic(latestPayload)",
      ui.context,
    );
    expect(ui.get('#music-volume-controller').textContent).toBe(
      'Styrning okänd',
    );
    expect(ui.get('#music-volume-policy-activity').textContent).toBe('Okänt');
    expect(ui.get('#music-volume-observed-label').textContent).toBe('Senast');
    expect(ui.get('#music-volume-value').textContent).toBe('30%');
    expect(ui.get('#music-volume-up').disabled).toBe(true);
    expect(ui.get('#music-playback-eligibility').textContent).toContain(
      'okända',
    );
    expect(ui.get('#music-playback-quiet').textContent).toContain('okända');
    expect(ui.get('#music-playback-hold').textContent).toContain('okänd');
    expect(ui.get('#music-resume-window').textContent).toContain('okänt');
  });

  it('offers Play to release a failed Pause hold while retaining manual volume ownership', async () => {
    const ui = await open();
    const human = {
      actor: { type: 'user' as const },
      source: 'test.dashboard',
    };
    ui.observe(0.3, 'playing');
    await ui.engine.requestMusic(
      'music.room',
      { property: 'volume', value: 0.4 },
      human,
    );
    vi.spyOn(ui.adapter, 'dispatch').mockRejectedValueOnce(
      new Error('pause failed'),
    );
    await expect(
      ui.engine.requestMusic(
        'music.room',
        { property: 'playback', value: 'paused' },
        human,
      ),
    ).rejects.toThrow('Music command failed');
    await runInContext('refresh()', ui.context);
    expect(ui.get('#music-playback-label').textContent).toBe('Spela');
    expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe('true');
    expect(ui.get('#music-command-state').textContent).toContain(
      'misslyckades',
    );
    ui.get('#music-playback').click();
    await microtasks();
    expect(ui.apiCalls.at(-1)?.request).toEqual({
      property: 'playback',
      value: 'playing',
    });
    expect(
      ui.engine.getMusicPlaybackPolicySnapshots()['music.room']?.manualPause,
    ).toBeNull();
    expect(
      ui.engine.getMusicVolumePolicySnapshots()['music.room']?.activeOwner,
    ).toBe('manual');
  });

  it.each(['pending', 'failed', 'unconfirmed'] as const)(
    'explains a %s request without inventing reported playback or volume',
    async (status) => {
      const ui = await open();
      const payload = explainedMusic(ui);
      payload.state.music.commands.push({
        id: 'latest',
        target: 'music.room',
        requested: { property: 'playback', value: 'playing' },
        issuedAt: Date.now(),
        acceptedAt: Date.now(),
        status,
        provenance: { actor: { type: 'user' }, source: 'test' },
      });
      ui.render(payload);
      expect(ui.get('#music-command-state').textContent).toContain(
        {
          pending: 'inväntar',
          failed: 'misslyckades',
          unconfirmed: 'Kvittens saknas',
        }[status],
      );
      expect(ui.get('#music-player-status').textContent).toBe('Pausad');
      expect(ui.get('#music-volume-value').textContent).toBe('30%');
    },
  );

  it.each([
    ['verifying', null, 'läser HA-status'],
    ['waiting_retry', null, 'ny kontroll om 2 s'],
    ['retrying', null, 'Återförsök 2/3'],
    ['awaiting_feedback', null, 'Försök 2/3'],
    ['matched', null, 'HA-kontroll: 40% · matchar begäran, orsak okänd'],
    ['stopped', 'attempt_limit', 'efter 3 försök'],
    ['stopped', 'read_unavailable', 'statuskontroll stöds inte'],
    ['stopped', 'policy_changed', 'ändrade villkor'],
    ['stopped', 'newer_report', 'avstår återförsök'],
    ['stopped', 'read_timeout', 'svarade inte i tid'],
    ['stopped', 'deadline', 'Tidsgräns 60 s'],
  ])(
    'explains recovery %s/%s without replacing reported state',
    async (stage, stopReason, message) => {
      const ui = await open();
      const payload = explainedMusic(ui);
      payload.state.music.commands.push({
        id: 'recovery',
        target: 'music.room',
        requested: { property: 'volume', value: 0.4 },
        issuedAt: ui.clock.now(),
        acceptedAt: ui.clock.now(),
        status: 'unconfirmed',
        provenance: { actor: { type: 'user' }, source: 'test' },
        recovery: MusicCommandRecoverySchema.parse({
          stage,
          stopReason,
          attemptCount:
            stage === 'stopped' && stopReason === 'attempt_limit' ? 3 : 2,
          lastAttemptAt: payload.generatedAt,
          deadlineAt: payload.generatedAt + 60_000,
          nextAttemptAt: payload.generatedAt + 2_000,
          verifiedAt: payload.generatedAt,
          reported: {
            volume: 0.4,
            playback: 'playing',
            source: 'Optical',
            title: null,
          },
        }),
      });
      ui.render(payload);
      expect(ui.get('#music-command-state').textContent).toContain(message);
      expect(ui.get('#music-volume-value').textContent).toBe('30%');
      expect(ui.get('#music-volume-observed-label').textContent).toBe('Senast');
      expect(ui.get('#music-player-status').textContent).toBe(
        'Senast rapporterat: Pausad',
      );
    },
  );

  it('shows only the selected player’s newest eight typed decisions', async () => {
    const ui = await open();
    const payload = explainedMusic(ui);
    payload.state.music.decisions = Array.from({ length: 12 }, (_, index) => ({
      target: index === 11 ? 'music.other' : 'music.room',
      at: Date.now() + index,
      reason: {
        kind: 'volume' as const,
        value: index === 10 ? ('manual_hold' as const) : ('active' as const),
      },
      owner: 'manual' as const,
      policyEnabled: true,
      manualExpiresAt: null,
      resumeExpiresAt: null,
    }));
    ui.render(payload);
    const rows = ui.get('#music-decision-history').children;
    expect(rows).toHaveLength(8);
    expect(rows[0]?.children[1]?.textContent).toContain('Manuellt val');
    ui.render(payload);
    expect(ui.get('#music-decision-history').children[0]).toBe(rows[0]);
  });

  it('separates manual authority, last reported changer, enable state and every volume value', async () => {
    const ui = await open();
    const payload = explainedMusic(ui);
    payload.state.music.devices['music.room']!.requested.volume = 0.55;
    ui.render(payload);
    expect(ui.get('#music-volume-controller').textContent).toBe(
      'Manuell volym',
    );
    // The selector already shows Manual, so no status line claims the space.
    expect(ui.get('#music-authority-state').dataset['notice']).toBe('false');
    expect(ui.get('#music-volume-last-change').textContent).toContain(
      'Matchar Lugn',
    );
    expect(ui.get('#music-volume-policy-enabled').textContent).toBe('På');
    expect(ui.get('#music-volume-policy-activity').textContent).toBe(
      'Manuell volym',
    );
    expect(ui.get('#music-volume-value').textContent).toBe('30%');
    expect(ui.get('#music-volume-requested').textContent).toBe('55%');
    expect(ui.get('#music-volume-baseline').textContent).toBe('40%');
    expect(ui.get('#music-volume-automatic-target').textContent).toBe('25%');
    expect(ui.get('#music-volume-target').textContent).toBe('40%');
    expect(ui.get('#music-volume-target-state').textContent).toContain(
      '10 min',
    );
    expect(ui.get('#music-playback-policy').textContent).toContain(
      'Manuell paus',
    );
    expect(ui.get('#music-playback-quiet').textContent).toContain('23–06');
  });

  it('never assigns authority from last intent while the automatic policy is active', async () => {
    const ui = await open();
    const payload = explainedMusic(ui);
    Object.assign(payload.musicVolumePolicies['music.room'], {
      activeOwner: 'lugn',
      policyActive: true,
      automatic: true,
      activityReason: 'active',
      manualHold: null,
      effectiveTarget: 0.25,
    });
    ui.render(payload);
    expect(ui.get('#music-volume-controller').textContent).toBe(
      'Lugn styr volymen',
    );
    expect(ui.get('#music-volume-policy-activity').textContent).toBe('Aktiv');
    expect(ui.get('#music-volume-target').textContent).toBe('25%');
  });

  it('uses server time for expiration and waits for backend authority at the boundary', async () => {
    const ui = await open();
    const payload = explainedMusic(ui);
    payload.generatedAt -= 24 * 60 * 60_000;
    payload.musicVolumePolicies['music.room'].manualHold.expiresAt =
      payload.generatedAt + 1_000;
    ui.render(payload);
    expect(ui.get('#music-volume-target-state').textContent).toContain('1 min');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ui.get('#music-volume-controller').textContent).toBe(
      'Manuell volym',
    );
    expect(ui.get('#music-volume-target-state').textContent).toContain(
      'inväntar',
    );
    expect(ui.apiCalls).toEqual([]);
  });

  it('reveals details in place while retaining the music controls', async () => {
    const ui = await open();
    ui.get('#music-details-button').click();
    expect(ui.get('#music-details').hidden).toBe(false);
    expect(ui.get('#scene-section').hidden).toBe(false);
    expect(ui.get('#scene-grid').hidden).toBe(true);
    expect(ui.get('#music-details-button').getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(ui.get('#music-volume-up').disabled).toBe(false);
    ui.get('#music-details-button').click();
    expect(ui.get('#scene-section').hidden).toBe(false);
    expect(ui.get('#music-details').hidden).toBe(true);
  });
});

describe('Hub live state with resilient polling fallback', () => {
  it('keeps a periodic verification poll despite continuing stream heartbeats', async () => {
    const ui = await open(0.3, true);
    ui.deliver(ui.payload(), 2);
    const reads = ui.stateReads();
    for (const deliveryRevision of [3, 4]) {
      await vi.advanceTimersByTimeAsync(5000);
      ui.deliver(ui.payload(), deliveryRevision);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(ui.stateReads()).toBe(reads + 1);
  });

  it.each([
    ['Kelvin', 3, 3, 2699, 'Bekräftat'],
    ['Kelvin', 3, 3, 2727, 'Bekräftat'],
    ['Kelvin', 3, 3, 2728, 'Valt'],
    ['brightness', 55, 53, 2700, 'Bekräftat'],
    ['brightness', 55, 54, 2700, 'Bekräftat'],
    ['brightness', 55, 57, 2700, 'Bekräftat'],
    ['brightness', 55, 52, 2700, 'Valt'],
    ['brightness', 55, 58, 2700, 'Valt'],
  ] as const)(
    'confirms Hub scenes using %s tolerance (asked %i, reported %i %i)',
    async (_kind, brightness, observedBrightness, kelvin, label) => {
      const ui = await open(0.3, true);
      const payload = {
        ...ui.payload(),
        scenes: [{ id: 'scene.test', name: 'Test', lighting: {} }],
      };
      payload.state.lighting.currentScene = 'scene.test';
      const desired = { power: true, brightness, colorTemperature: 2700 };
      payload.state.lighting.devices['lighting.desk'] = {
        effectiveDesired: desired,
        baselineDesired: desired,
        observed: {
          power: true,
          brightness: observedBrightness,
          colorTemperature: kelvin,
        },
        ownership: {},
        availability: 'available',
      };
      ui.render(payload);
      const button = ui.get('#scene-grid').children[0]!;
      expect(button.querySelector('.scene-status')?.textContent).toBe(label);
    },
  );

  it('does not claim a pending default scene is confirmed before device feedback', async () => {
    const ui = await open(0.3, true);
    const payload = {
      ...ui.payload(),
      scenes: [{ id: 'scene.focus_light', name: 'Fokus', lighting: {} }],
    };
    payload.state.lighting.currentScene = 'scene.focus_light';
    payload.state.revision += 1;
    ui.deliver(payload, 2);
    const button = ui.get('#scene-grid').children[0]!;
    expect(button.querySelector('.scene-status')?.textContent).toBe('Valt');
    payload.state.lighting.devices['lighting.desk'] = {
      effectiveDesired: { power: true },
      baselineDesired: { power: true },
      observed: { power: true },
      ownership: {},
      availability: 'available',
    };
    payload.state.revision += 1;
    ui.deliver(payload, 3);
    expect(button.querySelector('.scene-status')?.textContent).toBe(
      'Bekräftat',
    );
  });
  it('renders pushed presence and volume intent immediately while keeping observed volume separate', async () => {
    const ui = await open(0.3, true);
    const reads = ui.stateReads();
    const payload = ui.payload();
    payload.state.presence.state = 'occupied';
    payload.state.presence.personCount = 2;
    payload.state.music.devices['music.room']!.requested.volume = 0.35;
    payload.state.revision += 1;
    ui.deliver(payload, 2);
    expect(ui.get('#room-presence').textContent).toContain('2 personer');
    expect(ui.get('#music-volume-value').textContent).toBe('30%');
    expect(ui.get('#music-volume-requested').textContent).toBe('35%');
    expect(ui.get('#music-volume-target').textContent).toBe('—');
    expect(ui.get('#music-volume-target-label').textContent).toBe('Aktivt mål');
    await vi.advanceTimersByTimeAsync(2000);
    expect(ui.stateReads()).toBe(reads);
  });

  it('falls back to polling on disconnect and reconnects with bounded delay', async () => {
    const ui = await open(0.3, true);
    ui.deliver(ui.payload(), 2);
    const reads = ui.stateReads();
    ui.streams[0]!.fail();
    await microtasks();
    expect(ui.streams[0]!.closed).toBe(true);
    expect(ui.stateReads()).toBe(reads + 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ui.streams).toHaveLength(2);
    expect(ui.streams[1]!.url).toContain('/display-api/events');
    ui.deliver(ui.payload(), 4, 1);
    const afterReconnect = ui.stateReads();
    await vi.advanceTimersByTimeAsync(2000);
    expect(ui.stateReads()).toBe(afterReconnect);
  });

  it('cannot replace newer stream state with an old in-flight poll or replay', async () => {
    const ui = await open(0.3, true);
    const release = ui.holdNextState();
    const poll = runInContext('refresh()', ui.context);
    await microtasks();
    const current = ui.payload();
    current.state.revision += 10;
    current.state.music.devices['music.room']!.observed.volume = 0.6;
    ui.deliver(current, 20);
    release();
    await poll;
    ui.deliver(ui.payload(), 1);
    expect(ui.get('#music-volume-value').textContent).toBe('60%');
  });

  it('accepts a restarted runtime with lower revisions and ignores delayed retired-instance state', async () => {
    const ui = await open(0.3, true);
    const old = ui.payload();
    old.state.revision = 100;
    ui.deliver(old, 100);
    const release = ui.holdNextState();
    const poll = runInContext('refresh()', ui.context);
    await microtasks();
    const fresh = ui.payload();
    fresh.state.revision = 1;
    fresh.state.music.devices['music.room']!.observed.volume = 0.45;
    ui.streams[0]!.emit({
      ...fresh,
      instanceId: 'runtime-b',
      deliveryRevision: 1,
    });
    release();
    await poll;
    old.state.revision = 200;
    ui.deliver(old, 200);
    expect(ui.get('#music-volume-value').textContent).toBe('45%');
    expect(runInContext('latestPayload.state.revision', ui.context)).toBe(1);
  });

  it('releases streams when hidden or closed and bounds sockets that never deliver state', async () => {
    const ui = await open(0.3, true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(ui.streams[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ui.streams).toHaveLength(2);
    ui.document.visibilityState = 'hidden';
    ui.documentListeners.get('visibilitychange')?.();
    expect(ui.streams[1]!.closed).toBe(true);
    ui.document.visibilityState = 'visible';
    ui.documentListeners.get('visibilitychange')?.();
    await microtasks();
    expect(ui.streams).toHaveLength(3);
    ui.windowListeners.get('pagehide')?.();
    expect(ui.streams[2]!.closed).toBe(true);
    const reads = ui.stateReads();
    await vi.advanceTimersByTimeAsync(60000);
    expect(ui.stateReads()).toBe(reads);
  });
});

describe('Hub volume steps preserve accepted user intent', () => {
  it.each([200, 503])(
    'reads fresh state after acceptance while an older background poll returns %s',
    async (status) => {
      const ui = await open();
      const releaseBackground = ui.holdNextState(status);
      const backgroundPoll = runInContext('refresh()', ui.context);
      await microtasks();
      expect(ui.stateReads()).toBe(2);
      ui.get('#music-volume-up').click();
      await microtasks();
      expect(ui.apiCalls.map((call) => call.request.value)).toEqual([0.35]);
      expect(ui.get('#music-volume-up').disabled).toBe(true);
      const releaseFreshState = ui.holdNextState();
      releaseBackground();
      await backgroundPoll;
      await microtasks();
      expect(ui.stateReads()).toBe(3);
      expect(ui.get('#music-volume-up').disabled).toBe(true);
      releaseFreshState();
      await microtasks();
      expect(ui.get('#music-volume-up').disabled).toBe(false);
      ui.clock.advanceBy(500);
      ui.get('#music-volume-up').click();
      await microtasks();
      expect(ui.apiCalls.map((call) => call.request.value)).toEqual([
        0.35, 0.4,
      ]);
      const reads = ui.stateReads();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(ui.stateReads()).toBe(reads + 1);
    },
  );

  it('steps to 45% after late feedback for an older accepted 35% request', async () => {
    const ui = await open();
    ui.get('#music-volume-up').click();
    await microtasks();
    ui.clock.advanceBy(500);
    ui.get('#music-volume-up').click();
    await microtasks();
    ui.clock.advanceBy(500);
    ui.observe(0.35);
    await runInContext('refresh()', ui.context);
    expect(ui.engine.state.music.devices['music.room']?.requested.volume).toBe(
      0.4,
    );
    expect(ui.get('#music-volume-value').textContent).toBe('35%');
    ui.get('#music-volume-up').click();
    await microtasks();
    expect(ui.apiCalls.map((call) => call.request.value)).toEqual([
      0.35, 0.4, 0.45,
    ]);
  });

  it.each(['expiry', 'external change', 'rejection'] as const)(
    'returns to the freshest observation after %s',
    async (lifecycle) => {
      const ui = await open();
      ui.get('#music-volume-up').click();
      await microtasks();
      expect(
        ui.engine.state.music.devices['music.room']?.requested.volume,
      ).toBe(0.35);
      if (lifecycle === 'expiry') {
        ui.clock.advanceBy(10_000);
      } else if (lifecycle === 'external change') {
        ui.clock.advanceBy(1);
        ui.observe(0.5);
      } else {
        vi.spyOn(ui.adapter, 'dispatch').mockRejectedValueOnce(
          new Error('rejected'),
        );
        ui.get('#music-volume-up').click();
        await microtasks();
        expect(ui.engine.state.music.commands.at(-1)?.status).toBe('failed');
      }
      expect(
        ui.engine.state.music.devices['music.room']?.requested.volume,
      ).toBeUndefined();
      await runInContext('refresh()', ui.context);
      ui.get('#music-volume-up').click();
      await microtasks();
      expect(ui.apiCalls.at(-1)?.request.value).toBe(
        lifecycle === 'external change' ? 0.55 : 0.35,
      );
    },
  );

  it.each([
    { volume: 0, first: 'up', second: 'down', expected: [0.05, 0] },
    { volume: 1, first: 'down', second: 'up', expected: [0.95, 1] },
    { volume: 0.99, first: 'up', second: 'down', expected: [1, 0.95] },
    { volume: 0.01, first: 'down', second: 'up', expected: [0, 0.05] },
  ])(
    'preserves bounded reversal from $volume without changing the reported value',
    async ({ volume, first, second, expected }) => {
      const ui = await open(volume);
      ui.get(`#music-volume-${first}`).click();
      await microtasks();
      expect(ui.get(`#music-volume-${second}`).disabled).toBe(false);
      ui.get(`#music-volume-${second}`).click();
      await microtasks();
      expect(ui.apiCalls.map((call) => call.request.value)).toEqual(expected);
      expect(ui.engine.state.music.devices['music.room']?.observed.volume).toBe(
        volume,
      );
      expect(ui.get('#music-volume-value').textContent).toBe(
        `${Math.round(volume * 100)}%`,
      );
    },
  );

  it('accumulates two completed + presses from 30% to 40% before feedback', async () => {
    const ui = await open();
    expect(ui.get('#music-volume-up').disabled).toBe(false);
    ui.get('#music-volume-up').click();
    await microtasks();
    expect(ui.engine.state.music.devices['music.room']?.requested.volume).toBe(
      0.35,
    );
    expect(ui.engine.state.music.devices['music.room']?.observed.volume).toBe(
      0.3,
    );
    expect(ui.get('#music-volume-up').disabled).toBe(false);
    ui.clock.advanceBy(500);
    await vi.advanceTimersByTimeAsync(500);
    ui.get('#music-volume-up').click();
    await microtasks();
    expect(ui.apiCalls.map((call) => call.request.value)).toEqual([0.35, 0.4]);
    expect(ui.adapter.dispatched.map((call) => call.requested.value)).toEqual([
      0.35, 0.4,
    ]);
    expect(ui.engine.state.music.devices['music.room']?.requested.volume).toBe(
      0.4,
    );
  });

  it('returns the requested target to 30% after + then minus before feedback', async () => {
    const ui = await open();
    ui.get('#music-volume-up').click();
    await microtasks();
    expect(ui.get('#music-volume-down').disabled).toBe(false);
    ui.clock.advanceBy(500);
    await vi.advanceTimersByTimeAsync(500);
    ui.get('#music-volume-down').click();
    await microtasks();
    expect(ui.apiCalls.map((call) => call.request.value)).toEqual([0.35, 0.3]);
  });

  it('CONTROL: still reaches 40% with device feedback between the presses', async () => {
    const ui = await open();
    ui.get('#music-volume-up').click();
    await microtasks();
    ui.clock.advanceBy(500);
    ui.observe(0.35);
    await runInContext('refresh()', ui.context);
    ui.get('#music-volume-up').click();
    await microtasks();
    expect(ui.apiCalls.map((call) => call.request.value)).toEqual([0.35, 0.4]);
  });
});

describe('truthful Hub music and presence labels', () => {
  it.each([
    ['playing', 'Spelar'],
    ['paused', 'Pausad'],
    ['idle', 'Inaktiv'],
    ['off', 'Av'],
    ['unknown', 'Okänt'],
  ])(
    'renders reported %s separately from requests',
    async (playback, label) => {
      const ui = await open();
      const payload = ui.payload();
      Object.assign(payload.state.music.devices['music.room']!.observed, {
        playback,
        title: 'Previous track',
      });
      ui.render(payload);
      expect(ui.get('#music-player-status').textContent).toBe(label);
      expect(ui.get('#music-title').textContent).toBe(
        playback === 'playing'
          ? 'Previous track'
          : 'Senast spelat: Previous track',
      );
    },
  );

  it.each([
    ['manual_hold', 'Manuell volym'],
    ['automation_disabled', 'Automatik av'],
    ['presence_unknown', 'Väntar på närvaro'],
    ['confirmed_empty', 'Rummet tomt'],
    ['home_away', 'Borta'],
    ['fade_active', 'Toning pågår'],
    ['volume_unavailable', 'Spelaren saknar volymrapport'],
  ])('explains inactive volume policy: %s', async (activityReason, label) => {
    const ui = await open();
    const payload = explainedMusic(ui);
    Object.assign(payload.musicVolumePolicies['music.room'], {
      activityReason,
      policyActive: false,
    });
    ui.render(payload);
    expect(ui.get('#music-volume-policy-activity').textContent).toBe(label);
  });

  it('keeps playback Pause and quiet hours independent from active volume automation', async () => {
    const ui = await open();
    const payload = explainedMusic(ui);
    Object.assign(payload.musicVolumePolicies['music.room'], {
      activityReason: 'active',
      policyActive: true,
      activeOwner: 'lugn',
      manualHold: null,
    });
    ui.render(payload);
    expect(ui.get('#music-volume-policy-activity').textContent).toBe('Aktiv');
    expect(ui.get('#music-playback-policy').textContent).toContain(
      'Manuell paus',
    );
    expect(ui.get('#music-playback-quiet').textContent).toContain('23–06');
    expect(ui.get('#music-player-status').textContent).toBe('Pausad');
  });

  it('qualifies cached presence and playback on stream + polling loss and restores them on recovery', async () => {
    const ui = await open(0.3, true);
    const payload = ui.payload();
    payload.state.presence.state = 'occupied';
    payload.state.presence.personCount = 2;
    payload.state.music.devices['music.room']!.observed.playback = 'playing';
    ui.streams[0]!.emit(payload);
    const release = ui.holdNextState(503);
    vi.setSystemTime(Date.now() + 20_000);
    ui.streams[0]!.fail();
    release();
    await microtasks();
    expect(ui.get('#room-presence').textContent).toBe('2 personer');
    expect(ui.get('#music-player-status').textContent).toBe(
      'Senast rapporterat: Spelar',
    );
    expect(ui.get('#music-playback').disabled).toBe(true);
    runInContext(`acceptPayload(${JSON.stringify(payload)})`, ui.context);
    expect(ui.get('#room-presence').textContent).toBe('2 personer');
    expect(ui.get('#music-player-status').textContent).toBe('Spelar');
    expect(ui.get('#music-playback').disabled).toBe(false);
  });

  it('marks observations as last reported when the player becomes unavailable', async () => {
    const ui = await open();
    const payload = ui.payload();
    payload.state.music.devices['music.room']!.availability = 'unavailable';
    ui.render(payload);
    expect(ui.get('#music-player-status').textContent).toBe(
      'Senast rapporterat: Pausad',
    );
    expect(ui.get('#music-volume-controller').textContent).toBe(
      'Styrning okänd',
    );
    expect(ui.get('#music-volume-up').disabled).toBe(true);
  });
  it('qualifies cached playback when the HA subscription is disconnected', async () => {
    const ui = await open();
    const payload = { ...ui.payload(), musicObservationConnected: false };
    payload.state.music.devices['music.room']!.observed.playback = 'playing';
    ui.render(payload);
    expect(ui.get('#music-player-status').textContent).toBe(
      'Senast rapporterat: Spelar',
    );
    expect(ui.get('#music-volume-controller').textContent).toBe(
      'Styrning okänd',
    );
    expect(ui.get('#music-playback').disabled).toBe(false);
    expect(ui.get('#music-volume-observed-label').textContent).toBe('Senast');
    expect(ui.get('#music-volume-value').getAttribute('aria-label')).toBe(
      'Senast rapporterade spelarvolym',
    );
  });
  it('preserves uncertainty when playback is unknown and no title is reported', async () => {
    const ui = await open();
    const payload = ui.payload();
    payload.state.music.devices['music.room']!.observed.playback = 'unknown';
    ui.render(payload);
    expect(ui.get('#music-player-status').textContent).toBe('Okänt');
    expect(ui.get('#music-title').textContent).toBe('Uppspelning okänd');
  });

  it('qualifies only the music target awaiting reconciliation', async () => {
    const ui = await open();
    const payload = {
      ...ui.payload(),
      musicObservationTrust: { 'music.room': false },
    };
    ui.render(payload);
    expect(ui.get('#music-player-status').textContent).toBe(
      'Senast rapporterat: Pausad',
    );
    expect(ui.get('#music-volume-observed-label').textContent).toBe('Senast');
    expect(ui.get('#music-volume-value').getAttribute('aria-label')).toBe(
      'Senast rapporterade spelarvolym',
    );
    expect(ui.get('#music-volume-controller').textContent).toBe(
      'Styrning okänd',
    );
    expect(ui.get('#music-playback').disabled).toBe(false);
  });

  it('explains the backend session-scoped Pause release condition', async () => {
    const ui = await open();
    const payload = explainedMusic(ui);
    const hold = payload.musicPlaybackPolicies['music.room']!.manualPause!;
    Object.assign(hold, { resetPolicy: 'room_session_or_explicit_playback' });
    ui.render(payload);
    expect(ui.get('#music-playback-hold').textContent).toContain(
      'rumsbesöket avslutas',
    );
  });
});

it.each(['bed', 'desk'] as const)(
  'renders %s volume authority from backend and blocks rapid taps without optimistic selection',
  async (role) => {
    const ui = await open();
    await ui.presence('occupied', 1);
    ui.render({ ...ui.payload(), role });
    const manual = ui.get('#music-volume-manual');
    const auto = ui.get('#music-volume-auto');
    expect(auto.getAttribute('aria-pressed')).toBe('true');
    expect(manual.disabled).toBe(false);
    const release = ui.holdNextState();
    manual.click();
    manual.click();
    auto.click();
    await microtasks();
    expect(ui.authorityCalls).toEqual([
      { target: 'music.room', mode: 'manual' },
    ]);
    expect(manual.disabled).toBe(true);
    expect(manual.getAttribute('aria-busy')).toBe('true');
    expect(ui.get('#music-playback').disabled).toBe(false);
    expect(ui.get('#music-volume-up').disabled).toBe(true);
    expect(manual.getAttribute('aria-pressed')).toBe('false');
    expect(ui.adapter.dispatched).toHaveLength(0);
    release();
    await microtasks();
    expect(manual.getAttribute('aria-pressed')).toBe('true');
    expect(ui.get('#music-authority-state').textContent).toContain(
      'behålls tills du väljer Auto',
    );
    await ui.presence('occupied', 1);
    ui.render({ ...ui.payload(), role });
    expect(manual.getAttribute('aria-pressed')).toBe('true');
    await ui.presence('unknown', null);
    ui.render({ ...ui.payload(), role });
    expect(manual.getAttribute('aria-pressed')).toBe('true');
    expect(auto.getAttribute('aria-pressed')).toBe('false');
    expect(ui.get('#music-volume-target-state').textContent).toContain(
      'närvaro okänd',
    );
  },
);

it('explains unknown/offline/pending volume and handles a backend race without claiming success', async () => {
  const ui = await open();
  ui.adapter.observe(
    'music.room',
    { playback: 'paused', volume: null, source: 'Optical', title: null },
    false,
  );
  ui.render(ui.payload());
  expect(ui.get('#music-volume-manual').disabled).toBe(true);
  expect(ui.get('#music-authority-state').textContent).toContain(
    'tillförlitlig volym',
  );
  ui.observe(0.3);
  ui.render(ui.payload());
  expect(ui.get('#music-volume-manual').disabled).toBe(false);
  // State changes after the last snapshot, before the tap reaches the backend.
  await ui.engine.requestMusic(
    'music.room',
    { property: 'volume', value: 0.4 },
    { actor: { type: 'user' } },
  );
  ui.get('#music-volume-manual').click();
  await microtasks();
  expect(ui.get('#toast').textContent).toContain('Volymen ändras redan');
  expect(
    ui.engine.getMusicVolumePolicySnapshots()['music.room']?.selectorIntent,
  ).toBeNull();
  expect(ui.get('#music-volume-auto').disabled).toBe(true);
  expect(ui.get('#music-authority-state').textContent).toContain(
    'volymkvittens',
  );
  runInContext(
    `setConnection('offline', 'Offline', true); renderMusic(latestPayload);`,
    ui.context,
  );
  expect(ui.get('#music-volume-manual').disabled).toBe(true);
  expect(ui.get('#music-volume-manual').getAttribute('aria-pressed')).toBe(
    'false',
  );
  expect(ui.get('#music-authority-state').textContent).toContain(
    'Lugn svarar inte',
  );
});

it.each(['bed', 'desk'] as const)(
  '%s disables and qualifies authority when upstream observations disconnect while Lugn stays fresh',
  async (role) => {
    const ui = await open();
    await ui.presence('occupied', 1);
    const payload = { ...ui.payload(), role };
    ui.render(payload);
    expect(ui.get('#music-volume-auto').getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(ui.get('#music-volume-manual').disabled).toBe(false);
    ui.render({ ...payload, musicObservationConnected: false });
    for (const id of ['#music-volume-auto', '#music-volume-manual']) {
      expect(ui.get(id).disabled).toBe(true);
      expect(ui.get(id).getAttribute('aria-pressed')).toBe('false');
      ui.get(id).click();
    }
    expect(ui.authorityCalls).toHaveLength(0);
    expect(ui.get('#music-authority-state').textContent).toContain(
      'Spelarstatus saknar kontakt',
    );
    expect(ui.get('#music-authority-state').hidden).toBe(false);
    expect(ui.get('#music-authority-state').dataset['notice']).toBe('true');
    expect(ui.get('#app-root').dataset['volumeNotice']).toBe('true');
    for (const restored of [
      { ...payload, musicObservationConnected: true },
      payload,
    ]) {
      ui.render(restored);
      expect(ui.get('#music-volume-manual').disabled).toBe(false);
      expect(ui.get('#music-volume-auto').getAttribute('aria-pressed')).toBe(
        'true',
      );
    }
  },
);

describe('Hub Optical computer media projection', () => {
  it.each(['bed', 'desk'] as const)(
    'shows fresh computer media for the %s role without changing transport controls',
    async (role) => {
      const ui = await open();
      const payload = {
        ...mappedComputerPayload(ui, { title: 'Catch Me', artist: 'WizTheMc' }),
        role,
      };
      ui.render(payload);

      expect(ui.get('#music-title').textContent).toBe('Catch Me');
      expect(ui.get('#music-artist').textContent).toBe('WizTheMc');
      expect(ui.get('#music-source').textContent).toBe('Optical');
      expect(ui.get('#music-player-status').textContent).toBe('Spelar');
      expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe(
        'true',
      );
      expect(ui.get('#music-playback-label').textContent).toBe('Pausa');
      expect(ui.get('#music-playback').disabled).toBe(false);
      expect(ui.get('#music-preset-optical').disabled).toBe(false);
    },
  );

  it('keeps the last title for two minutes without heartbeats extending the pause', async () => {
    const ui = await open();
    // Isolate presentation timing from the harness's background state polling.
    runInContext('window.clearTimeout(timer)', ui.context);
    const playing = mappedComputerPayload(ui, { title: 'Last track' });
    ui.render(playing);
    const paused = structuredClone(playing);
    paused.computerNowPlaying!['music.room'] = {
      ...paused.computerNowPlaying!['music.room']!,
      status: 'idle',
      title: null,
      artist: null,
    };
    ui.render(paused);
    expect(ui.get('#music-title').textContent).toBe('Last track');
    expect(ui.get('#music-player-status').textContent).toBe('Senast spelat');
    // Heartbeats keep the connection fresh; none extends the pause.
    for (let elapsed = 0; elapsed < 119_000; elapsed += 7_000) {
      await vi.advanceTimersByTimeAsync(Math.min(7_000, 119_000 - elapsed));
      runInContext(`acceptPayload(${JSON.stringify(paused)})`, ui.context);
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(ui.get('#music-title').textContent).toBe('Last track');
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.get('#music-title').textContent).toBe(
      'Inget media spelas på datorn',
    );
    ui.render(paused);
    expect(ui.get('#music-title').textContent).toBe(
      'Inget media spelas på datorn',
    );
  });

  it('bridges the agent media-null refresh into pause without extending the deadline', async () => {
    const ui = await open();
    runInContext('window.clearTimeout(timer)', ui.context);
    const payload = mappedComputerPayload(ui, {
      title: 'Last track',
      reason: 'single_playing',
    });
    Object.assign(payload.state.computer.devices, {
      kuffe: {
        sessionId: 'same-session',
        availability: 'online',
        freshness: 'fresh',
        observed: { media: null },
      },
    });
    ui.render(payload);
    payload.computerNowPlaying!['music.room']!.status = 'unavailable';
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Last track');
    expect(ui.get('#music-player-status').textContent).toBe('Senast spelat');
    await vi.advanceTimersByTimeAsync(2_000);
    payload.computerNowPlaying!['music.room']!.status = 'idle';
    ui.render(payload);
    for (let elapsed = 0; elapsed < 118_000; elapsed += 7_000) {
      await vi.advanceTimersByTimeAsync(Math.min(7_000, 118_000 - elapsed));
      runInContext(`acceptPayload(${JSON.stringify(payload)})`, ui.context);
    }
    expect(ui.get('#music-title').textContent).toBe(
      'Inget media spelas på datorn',
    );
    payload.computerNowPlaying!['music.room']!.status = 'playing';
    ui.render(payload);
    payload.computerNowPlaying!['music.room']!.status = 'unavailable';
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Last track');
    Object.assign(payload.state.computer.devices['kuffe']!, {
      availability: 'offline',
      freshness: 'unknown',
    });
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Datorns media är okänt');
  });

  it.each(['paused', 'idle'] as const)(
    'shows resumed or new media immediately after receiver %s and cancels the old pause deadline',
    async (playback) => {
      const ui = await open();
      runInContext('window.clearTimeout(timer)', ui.context);
      const payload = mappedComputerPayload(ui, { title: 'First track' });
      ui.render(payload);
      payload.state.music.devices['music.room']!.observed.playback = playback;
      ui.render(payload);
      expect(ui.get('#music-title').textContent).toBe('First track');
      expect(ui.get('#music-player-status').textContent).toBe(
        playback === 'paused' ? 'Pausad' : 'Senast spelat',
      );
      await vi.advanceTimersByTimeAsync(4_000);
      payload.state.music.devices['music.room']!.observed.playback = 'playing';
      payload.computerNowPlaying!['music.room']!.title = 'New video';
      ui.render(payload);
      expect(ui.get('#music-title').textContent).toBe('New video');
      expect(ui.get('#music-player-status').textContent).toBe('Spelar');
      await vi.advanceTimersByTimeAsync(4_000);
      expect(ui.get('#music-title').textContent).toBe('New video');
    },
  );

  it.each([
    'unavailable',
    'ambiguous',
    'untrusted',
    'session',
    'instance',
    'source',
  ])('clears the paused title immediately on %s changes', async (change) => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, { title: 'Last track' });
    ui.render(payload);
    payload.computerNowPlaying!['music.room']!.status = 'idle';
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Last track');
    if (change === 'unavailable' || change === 'ambiguous') {
      payload.computerNowPlaying!['music.room']!.status = change;
    } else if (change === 'untrusted') {
      Object.assign(payload, {
        musicObservationTrust: { 'music.room': false },
      });
    } else if (change === 'instance') {
      Object.assign(payload, { instanceId: 'new-server' });
    } else if (change === 'session') {
      Object.assign(payload.state.computer, {
        devices: { kuffe: { sessionId: 'new-session' } },
      });
    } else {
      delete payload.computerNowPlaying;
      payload.state.music.devices['music.room']!.observed.source = 'Spotify DJ';
    }
    ui.render(payload);
    expect(ui.get('#music-title').textContent).not.toBe('Last track');
    payload.computerNowPlaying = {
      'music.room': {
        status: 'idle',
        title: null,
        artist: null,
        application: null,
        deviceId: 'kuffe',
        reason: 'idle',
      },
    };
    ui.render(payload);
    expect(ui.get('#music-title').textContent).not.toBe('Last track');
  });

  it('uses the selected video title when that is the active computer media', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, {
      title: 'Gränsbevakarna Sverige',
      artist: null,
      application: 'Firefox',
      reason: 'active_video',
    });
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Gränsbevakarna Sverige');
    expect(ui.get('#music-source').textContent).toBe('Optical');
  });

  it.each([
    ['idle', 'Inget media spelas på datorn'],
    ['unavailable', 'Datorns media är okänt'],
    ['ambiguous', 'Flera medier spelas på datorn'],
  ] as const)(
    'shows the %s state without leaking the receiver preset number',
    async (status, title) => {
      const ui = await open();
      const payload = mappedComputerPayload(ui, {
        status,
        artist: null,
        application: null,
        reason: status,
      });
      ui.render(payload);
      expect(ui.get('#music-title').textContent).toBe(title);
      expect(ui.get('#music-title').textContent).not.toBe('4');
      expect(ui.get('#music-source').textContent).toBe('Optical');
      expect(ui.get('#music-player-status').textContent).not.toBe('Spelar');
    },
  );

  it('qualifies stale observations, restores on recovery, and drops the projection after a source switch', async () => {
    const ui = await open();
    const fresh = mappedComputerPayload(ui, { title: 'First track' });
    ui.render(fresh);
    expect(ui.get('#music-title').textContent).toBe('First track');

    const stale = { ...fresh, musicObservationConnected: false };
    ui.render(stale);
    expect(ui.get('#music-title').textContent).toBe('Datorns media är okänt');
    expect(ui.get('#music-player-status').textContent).toBe(
      'Senast rapporterat',
    );
    expect(ui.get('#music-source').textContent).toBe('Optical');

    const recovered = mappedComputerPayload(ui, {
      title: 'Second track',
      artist: 'Another Artist',
    });
    ui.render(recovered);
    expect(ui.get('#music-title').textContent).toBe('Second track');

    const switchedSource = ui.payload() as ComputerSnapshot;
    Object.assign(switchedSource.state.music.devices['music.room']!.observed, {
      playback: 'playing',
      source: 'Spotify DJ',
      title: 'Regular player track',
    });
    ui.render(switchedSource);
    expect(ui.get('#music-title').textContent).toBe('Regular player track');
    expect(ui.get('#music-source').textContent).toBe('Spotify DJ');
  });

  it('keeps the computer label cautious while the dashboard is disconnected', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, { title: 'Current track' });
    ui.render(payload);
    runInContext(
      `setConnection('offline', 'Lugn svarar inte', true);`,
      ui.context,
    );
    expect(ui.get('#music-title').textContent).toBe('Datorns media är okänt');
    expect(ui.get('#music-player-status').textContent).toBe(
      'Senast rapporterat',
    );
    expect(ui.get('#music-source').textContent).toBe('Optical');
  });

  it('does not replace a known paused player or change its controls', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, {
      title: 'Do not show while paused',
      artist: null,
      application: 'Firefox',
      reason: 'active_video',
    });
    payload.state.music.devices['music.room']!.observed.playback = 'paused';
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Ingen musik spelar');
    expect(ui.get('#music-source').textContent).toBe('Optical');
    expect(ui.get('#music-player-status').textContent).toBe('Pausad');
    expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(ui.get('#music-playback').disabled).toBe(false);
  });

  it('leaves normal source display unchanged without a computer projection', async () => {
    const ui = await open();
    const payload = ui.payload();
    Object.assign(payload.state.music.devices['music.room']!.observed, {
      playback: 'playing',
      source: 'Spotify DJ',
      title: 'Regular player track',
    });
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Regular player track');
    expect(ui.get('#music-source').textContent).toBe('Spotify DJ');
  });

  it('writes long and markup-like media metadata as plain text', async () => {
    const ui = await open();
    const title = `<img src=x onerror=alert(1)> ${'very long title '.repeat(40).trim()}`;
    const application = '<script>bad()</script>';
    const payload = mappedComputerPayload(ui, { title, application });
    ui.render(payload);
    expect(
      Array.from(ui.get('#music-title').textContent).length,
    ).toBeLessThanOrEqual(56);
    expect(ui.get('#music-title').textContent).toMatch(/^<img.*…$/);
    expect(ui.get('#music-title').children).toHaveLength(0);
    expect(ui.get('#music-artist').textContent).toBe('Artist');
    expect(ui.get('#music-source').textContent).toBe('Optical');
    expect(ui.get('#music-source').children).toHaveLength(0);
  });

  it('masks numeric HA metadata when the mapped player is unavailable', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, { title: 'Current track' });
    payload.state.music.devices['music.room']!.availability = 'unavailable';
    ui.render(payload);
    expect(ui.get('#music-title').textContent).toBe('Datorns media är okänt');
    expect(ui.get('#music-player-status').textContent).toBe(
      'Senast rapporterat',
    );
    expect(ui.get('#music-source').textContent).toBe('Optical');
  });
});

describe('Hub desktop playback controls', () => {
  const route = (
    values: Partial<ComputerPlaybackRouteSnapshot>,
  ): ComputerPlaybackRouteSnapshot => ({
    active: true,
    deviceId: 'kuffe',
    playback: 'unknown',
    canPause: false,
    canResume: false,
    pending: false,
    lastCommand: null,
    ...values,
  });

  it('offers Play for a paused owned desktop lease while HA still reports playing', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, {
      status: 'idle',
      artist: null,
      application: null,
      reason: 'no_playing_media',
    });
    withComputerPlayback(
      payload,
      route({ playback: 'paused', canResume: true }),
    );
    ui.render(payload);

    expect(payload.state.music.devices['music.room']!.observed.playback).toBe(
      'playing',
    );
    expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(ui.get('#music-playback').getAttribute('aria-label')).toBe(
      'Starta musik',
    );
    expect(ui.get('#music-playback-label').textContent).toBe('Spela');
    expect(ui.get('#music-playback').disabled).toBe(false);

    const volume = ui.get('#music-volume-value').value;
    ui.get('#music-playback').click();
    await microtasks();
    expect(ui.apiCalls).toEqual([
      {
        target: 'music.room',
        request: { property: 'playback', value: 'playing' },
      },
    ]);
    expect(ui.get('#music-volume-value').value).toBe(volume);
  });

  it('disables Play for a paused desktop without an owned resumable lease', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, {
      status: 'idle',
      artist: null,
      application: null,
      reason: 'no_playing_media',
    });
    withComputerPlayback(
      payload,
      route({ playback: 'paused', canResume: false }),
    );
    ui.render(payload);

    expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(ui.get('#music-playback-label').textContent).toBe('Spela');
    expect(ui.get('#music-playback').disabled).toBe(true);
    ui.get('#music-playback').click();
    await microtasks();
    expect(ui.apiCalls).toEqual([]);
  });

  it('offers Pause for desktop playback even during a manual music hold', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, { title: 'Desktop track' });
    withComputerPlayback(
      payload,
      route({ playback: 'playing', canPause: true }),
    );
    Object.assign(payload.musicPlaybackPolicies['music.room']!, {
      manualPause: { createdAt: Date.now() },
    });
    ui.render(payload);

    expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe('true');
    expect(ui.get('#music-playback').getAttribute('aria-label')).toBe(
      'Pausa musik',
    );
    expect(ui.get('#music-playback-label').textContent).toBe('Pausa');
    expect(ui.get('#music-playback').disabled).toBe(false);
    ui.get('#music-playback').click();
    await microtasks();
    expect(ui.apiCalls).toEqual([
      {
        target: 'music.room',
        request: { property: 'playback', value: 'paused' },
      },
    ]);
  });

  it('disables a pending desktop command and exposes its busy state', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, {
      status: 'idle',
      artist: null,
      application: null,
      reason: 'no_playing_media',
    });
    withComputerPlayback(
      payload,
      route({ playback: 'paused', canResume: true, pending: true }),
    );
    ui.render(payload);
    expect(ui.get('#music-playback').disabled).toBe(true);
    expect(ui.get('#music-playback').getAttribute('aria-busy')).toBe('true');
    expect(ui.get('#music-playback-label').textContent).toBe('Spela');
    ui.get('#music-playback').click();
    await microtasks();
    expect(ui.apiCalls).toEqual([]);
  });

  it('disables unknown desktop playback even if a resume capability is present', async () => {
    const ui = await open();
    const payload = mappedComputerPayload(ui, {
      status: 'unavailable',
      artist: null,
      application: null,
      reason: 'computer_unavailable',
    });
    withComputerPlayback(
      payload,
      route({ playback: 'unknown', canResume: true }),
    );
    ui.render(payload);
    expect(ui.get('#music-playback').disabled).toBe(true);
    expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe(
      'false',
    );
    ui.get('#music-playback').click();
    await microtasks();
    expect(ui.apiCalls).toEqual([]);
  });

  it('uses receiver playback and leaves volume controls unchanged when the desktop route is inactive', async () => {
    const ui = await open();
    const payload = ui.payload();
    Object.assign(payload.state.music.devices['music.room']!.observed, {
      playback: 'paused',
      source: 'Spotify DJ',
      title: 'Receiver track',
    });
    withComputerPlayback(
      payload,
      route({ active: false, playback: 'playing', canPause: true }),
    );
    ui.render(payload);

    expect(ui.get('#music-title').textContent).toBe(
      'Senast spelat: Receiver track',
    );
    expect(ui.get('#music-source').textContent).toBe('Spotify DJ');
    expect(ui.get('#music-playback').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(ui.get('#music-playback-label').textContent).toBe('Spela');
    expect(ui.get('#music-playback').disabled).toBe(false);
    expect(ui.get('#music-volume-value').value).toBe('30%');
    expect(ui.get('#music-volume-down').disabled).toBe(false);
    expect(ui.get('#music-volume-up').disabled).toBe(false);

    ui.get('#music-playback').click();
    await microtasks();
    expect(ui.apiCalls).toEqual([
      {
        target: 'music.room',
        request: { property: 'playback', value: 'playing' },
      },
    ]);
    expect(ui.get('#music-volume-value').value).toBe('30%');
    expect(ui.get('#music-volume-down').disabled).toBe(false);
    expect(ui.get('#music-volume-up').disabled).toBe(false);
  });
});

describe('Hub desktop playback command status', () => {
  const route = (
    lastCommand: MusicCommandRecord | null,
    active = true,
    pending = false,
  ): ComputerPlaybackRouteSnapshot => ({
    active,
    deviceId: 'kuffe',
    playback: 'unknown',
    canPause: false,
    canResume: false,
    pending,
    lastCommand,
  });

  it('shows an active desktop command without confirmation in Details', async () => {
    const ui = await open();
    const now = ui.clock.now();
    const payload = ui.payload();
    withComputerPlayback(
      payload,
      route(desktopMusicCommand('desktop-uncertain', now, 'unconfirmed')),
    );
    ui.render(payload);
    ui.get('#music-details-button').click();

    expect(ui.get('#music-details').hidden).toBe(false);
    expect(ui.get('#music-command-state').hidden).toBe(false);
    expect(ui.get('#music-command-state').textContent).toContain(
      'Kvittens saknas',
    );
    expect(ui.get('#music-command-state').dataset['notice']).toBe('true');
    expect(ui.get('#app-root').dataset['volumeNotice']).toBe('true');
  });

  it('shows a pending active desktop command in the existing Details row', async () => {
    const ui = await open();
    const now = ui.clock.now();
    const payload = ui.payload();
    withComputerPlayback(
      payload,
      route(desktopMusicCommand('desktop-pending', now, 'pending'), true, true),
    );
    ui.render(payload);
    ui.get('#music-details-button').click();

    expect(ui.get('#music-command-state').hidden).toBe(false);
    expect(ui.get('#music-command-state').textContent).toContain(
      'Musik begärd · inväntar spelaren',
    );
  });

  it('orders active desktop and HA commands by issue time so a newer HA volume command wins', async () => {
    const ui = await open();
    const now = ui.clock.now();
    const payload = ui.payload();
    payload.state.music.commands.push(
      desktopMusicCommand('ha-volume', now + 1, 'confirmed', {
        property: 'volume',
        value: 0.4,
      }),
    );
    withComputerPlayback(
      payload,
      route(desktopMusicCommand('older-desktop-pause', now, 'unconfirmed')),
    );
    ui.render(payload);
    ui.get('#music-details-button').click();

    expect(ui.get('#music-command-state').textContent).toBe(
      'Begäran rapporterad av spelaren',
    );
  });

  it('omits an old desktop command after the desktop route becomes inactive', async () => {
    const ui = await open();
    const payload = ui.payload();
    withComputerPlayback(
      payload,
      route(
        desktopMusicCommand(
          'inactive-desktop-pause',
          ui.clock.now(),
          'unconfirmed',
        ),
        false,
      ),
    );
    ui.render(payload);
    ui.get('#music-details-button').click();

    expect(ui.get('#music-command-state').hidden).toBe(true);
    expect(ui.get('#music-command-state').textContent).toBe('');
  });
});
