import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  buildSnapshot,
  snapshotKey,
} from '../agents/browser-extension/src/model.js';
import {
  BrowserContextPublisher,
  type NativePort,
  type PublisherEnv,
  type WindowSnapshot,
} from '../agents/browser-extension/src/publisher.js';
import { classifyUrl } from '../agents/browser-extension/src/sites.js';

describe('browser extension: site classification', () => {
  it('reduces an address to a fixed category, site and YouTube page kind', () => {
    expect(classifyUrl('https://www.youtube.com/watch?v=abc')).toEqual({
      category: 'video',
      site: 'youtube',
      page: 'watch',
    });
    expect(
      classifyUrl('https://www.youtube.com/results?search_query=x').page,
    ).toBe('results');
    expect(classifyUrl('https://www.youtube.com/').page).toBe('home');
    expect(classifyUrl('https://www.youtube.com/@someone/videos').page).toBe(
      'channel',
    );
    expect(classifyUrl('https://www.youtube.com/shorts/xyz').page).toBe(
      'shorts',
    );
    expect(classifyUrl('https://music.youtube.com/watch?v=1')).toMatchObject({
      category: 'music',
      site: 'youtube_music',
    });
    expect(classifyUrl('https://chatgpt.com/c/123')).toMatchObject({
      category: 'assistant',
      site: 'chatgpt',
    });
    expect(
      classifyUrl('https://mail.google.com/mail/u/0/#inbox'),
    ).toMatchObject({
      category: 'mail',
      site: 'gmail',
    });
    expect(classifyUrl('https://canvas.kth.se/courses/1')).toMatchObject({
      category: 'learning',
      site: 'canvas',
    });
    expect(classifyUrl('https://kth.instructure.com/')).toMatchObject({
      category: 'learning',
      site: 'canvas',
    });
    expect(classifyUrl('https://www.google.com/search?q=x').category).toBe(
      'search',
    );
    expect(classifyUrl('https://www.google.com/maps').category).toBe('other');
  });

  it('never lets an unknown host, path or query out', () => {
    const unknown = classifyUrl('https://secret-bank.example/account?token=1');
    expect(unknown).toEqual({ category: 'other', site: null, page: null });
    for (const address of [
      'about:preferences',
      'moz-extension://x/page.html',
      'file:///home/bruno/x',
      'not a url',
      undefined,
      '',
    ])
      expect(classifyUrl(address)).toEqual({
        category: 'other',
        site: null,
        page: null,
      });
    // Look-alike hosts do not match a table entry by suffix trickery.
    expect(classifyUrl('https://notyoutube.com/watch?v=1').site).toBeNull();
    expect(
      classifyUrl('https://youtube.com.evil.example/watch?v=1').site,
    ).toBeNull();
  });
});

const windowOf = (over = {}) => ({
  id: 1,
  focused: true,
  focusedAt: 1_000,
  state: 'normal' as const,
  ...over,
});
const tabOf = (over = {}) => ({
  id: 10,
  windowId: 1,
  active: true,
  audible: false,
  url: 'https://www.youtube.com/watch?v=abc',
  pageAt: 900,
  activatedAt: 800,
  media: null,
  ...over,
});

describe('browser extension: snapshot model', () => {
  it('describes the active tab of each window and never carries an address', () => {
    const snapshot = buildSnapshot({
      now: 5_000,
      seq: 3,
      windows: [windowOf()],
      tabs: [
        tabOf({
          audible: true,
          media: {
            state: 'paused',
            state_at_ms: 4_000,
            changed_at_ms: 900,
            fullscreen: true,
            ad: false,
            live: false,
            interaction_at_ms: 4_500,
            visible: true,
          },
        }),
        tabOf({ id: 11, active: false, url: 'https://secret.example/x?y=1' }),
      ],
    });
    expect(snapshot.windows).toHaveLength(1);
    expect(snapshot.windows[0]?.tab).toMatchObject({
      category: 'video',
      site: 'youtube',
      page: 'watch',
      media: { state: 'paused', fullscreen: true },
    });
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('abc');
    expect(snapshot.windows[0]?.tab?.media).not.toHaveProperty('visible');
    // An inactive, silent, non-playing tab is not reported at all.
    expect(snapshot.background).toEqual([]);
  });

  it('lists playing or audible tabs that are not in front as background', () => {
    const snapshot = buildSnapshot({
      now: 1,
      seq: 1,
      windows: [windowOf()],
      tabs: [
        tabOf({ url: 'https://chatgpt.com/' }),
        tabOf({
          id: 12,
          active: false,
          audible: true,
          media: {
            state: 'playing',
            state_at_ms: 1,
            changed_at_ms: 1,
            fullscreen: false,
            ad: false,
            live: false,
            interaction_at_ms: null,
            visible: false,
          },
        }),
      ],
    });
    expect(snapshot.windows[0]?.tab?.category).toBe('assistant');
    expect(snapshot.background).toEqual([
      { category: 'video', site: 'youtube', state: 'playing', audible: true },
    ]);
  });

  it('bounds the windows and ignores seq and time when comparing', () => {
    const windows = Array.from({ length: 12 }, (_, i) =>
      windowOf({ id: i + 1, focused: i === 5 }),
    );
    const snapshot = buildSnapshot({ now: 1, seq: 1, windows, tabs: [] });
    expect(snapshot.windows).toHaveLength(8);
    expect(snapshot.windows[0]?.focused).toBe(true);
    const later = { ...snapshot, seq: 99, at_ms: 12345 };
    expect(snapshotKey(later)).toBe(snapshotKey(snapshot));
  });
});

class FakePort implements NativePort {
  sent: Array<Record<string, unknown>> = [];
  messageListener: (m: unknown) => void = () => undefined;
  disconnectListener: () => void = () => undefined;
  disconnected = false;
  onMessage = {
    addListener: (l: (m: unknown) => void) => void (this.messageListener = l),
  };
  onDisconnect = {
    addListener: (l: () => void) => void (this.disconnectListener = l),
  };
  postMessage(message: unknown) {
    this.sent.push(message as Record<string, unknown>);
  }
  disconnect() {
    this.disconnected = true;
  }
}

function publisherFixture() {
  let now = 1_000_000;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  const ports: FakePort[] = [];
  let windows: WindowSnapshot[] = [
    {
      id: 1,
      focused: true,
      state: 'normal',
      tabs: [
        { id: 10, active: true, audible: false, url: 'https://chatgpt.com/' },
      ],
    },
  ];
  let failConnect = 0;
  let failQuery = 0;
  let queries = 0;
  const env: PublisherEnv = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout: (handle) => {
      const i = timers.findIndex((timer) => timer.id === handle);
      if (i >= 0) timers.splice(i, 1);
    },
    connect: () => {
      if (failConnect > 0) {
        failConnect--;
        throw new Error('no host');
      }
      const port = new FakePort();
      ports.push(port);
      return port;
    },
    queryWindows: () => {
      queries++;
      if (failQuery > 0) {
        failQuery--;
        return Promise.reject(new Error('windows.getAll failed'));
      }
      return Promise.resolve(windows);
    },
    extensionVersion: '0.1.0',
    browserName: 'zen',
  };
  const publisher = new BrowserContextPublisher(env);
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      now = next.at;
      next.fn();
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    now = end;
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    publisher,
    ports,
    advance,
    setWindows: (next: WindowSnapshot[]) => void (windows = next),
    failNextConnects: (n: number) => void (failConnect = n),
    failNextQueries: (n: number) => void (failQuery = n),
    pendingTimers: () => timers.length,
    queries: () => queries,
  };
}

describe('browser extension: publisher', () => {
  it('says hello, sends a first snapshot, then only real changes, coalesced', async () => {
    const f = publisherFixture();
    f.publisher.start();
    await f.advance(0);
    const port = f.ports[0]!;
    expect(port.sent[0]).toMatchObject({
      type: 'hello',
      protocol: 1,
      browser: 'zen',
    });
    expect(port.sent[1]).toMatchObject({ type: 'snapshot', seq: 1 });
    const before = port.sent.length;
    // Several changes inside the coalescing window make one snapshot.
    f.setWindows([
      {
        id: 1,
        focused: true,
        state: 'fullscreen',
        tabs: [
          { id: 10, active: true, audible: true, url: 'https://chatgpt.com/' },
        ],
      },
    ]);
    f.publisher.noteChange();
    f.publisher.noteChange();
    f.publisher.noteUrl(10);
    await f.advance(300);
    expect(port.sent.length).toBe(before + 1);
    // An unchanged world sends nothing until the keepalive.
    f.publisher.noteChange();
    await f.advance(300);
    expect(port.sent.length).toBe(before + 1);
    await f.advance(15_500);
    expect(port.sent.length).toBe(before + 2);
    expect(port.sent[port.sent.length - 1]).toMatchObject({ seq: 3 });
  });

  it('posts the first change after a quiet spell at once and folds a burst into one trailing snapshot', async () => {
    const f = publisherFixture();
    f.publisher.start();
    await f.advance(0);
    await f.advance(1_000);
    const port = f.ports[0]!;
    const snapshots = () =>
      port.sent.filter((message) => message['type'] === 'snapshot');
    expect(snapshots()).toHaveLength(1);
    const video = (state: WindowSnapshot['state'], audible: boolean) => [
      {
        id: 1,
        focused: true,
        state,
        tabs: [
          {
            id: 10,
            active: true,
            audible,
            url: 'https://www.youtube.com/watch?v=x',
          },
        ],
      },
    ];
    // The first change after a quiet spell goes out without waiting.
    f.setWindows(video('normal', false));
    f.publisher.noteUrl(10);
    await f.advance(0);
    expect(snapshots()).toHaveLength(2);
    // A storm of tab and window events inside the window: nothing yet, then
    // one trailing snapshot with the final state.
    f.setWindows(video('fullscreen', false));
    f.publisher.noteChange();
    await f.advance(40);
    f.setWindows(video('normal', true));
    f.publisher.noteChange();
    f.publisher.noteTabActivated(10);
    await f.advance(40);
    f.setWindows(video('fullscreen', true));
    f.publisher.noteChange();
    await f.advance(100);
    expect(snapshots()).toHaveLength(2);
    await f.advance(70);
    expect(snapshots()).toHaveLength(3);
    expect(snapshots()[2]).toMatchObject({
      windows: [{ state: 'fullscreen', tab: { audible: true } }],
    });
    // Nothing more until the keepalive.
    await f.advance(5_000);
    expect(snapshots()).toHaveLength(3);
  });

  it('asks the browser at most every 250 ms in a storm of unchanged tab events, yet sends a pause at once', async () => {
    const f = publisherFixture();
    f.setWindows([
      {
        id: 1,
        focused: true,
        state: 'normal',
        tabs: [
          {
            id: 10,
            active: true,
            audible: true,
            url: 'https://www.youtube.com/watch?v=x',
          },
        ],
      },
    ]);
    f.publisher.start();
    await f.advance(0);
    const media = (state: 'playing' | 'paused') => ({
      state,
      state_at_ms: 1_000_000,
      changed_at_ms: null,
      fullscreen: false,
      ad: false,
      live: false,
      interaction_at_ms: null,
      visible: true,
    });
    f.publisher.noteMedia(10, media('playing'));
    await f.advance(1_000);
    const port = f.ports[0]!;
    const snapshots = () =>
      port.sent.filter((message) => message['type'] === 'snapshot');
    const posted = snapshots().length;
    const queried = f.queries();
    // 100 tab events that change nothing (background tabs loading) in 500 ms.
    for (let i = 0; i < 100; i++) {
      f.publisher.noteChange();
      await f.advance(5);
    }
    // At most one query per 250 ms, as before leading edges were added.
    expect(f.queries() - queried).toBeLessThanOrEqual(3);
    expect(snapshots()).toHaveLength(posted);
    // A pause right after the storm waits at most 100 ms for the last query.
    f.publisher.noteMedia(10, media('paused'));
    await f.advance(100);
    expect(snapshots()).toHaveLength(posted + 1);
    expect(snapshots()[posted]).toMatchObject({
      windows: [{ tab: { media: { state: 'paused' } } }],
    });
    // After a quiet spell, an unchanged tab event does not hold up a pause.
    await f.advance(1_000);
    f.publisher.noteChange();
    await f.advance(150);
    f.publisher.noteMedia(10, media('playing'));
    await f.advance(0);
    expect(snapshots()).toHaveLength(posted + 2);
  });

  it('keeps the keepalive going after the browser refuses one window query', async () => {
    const f = publisherFixture();
    f.publisher.start();
    await f.advance(0);
    const port = f.ports[0]!;
    const snapshots = () =>
      port.sent.filter((message) => message['type'] === 'snapshot').length;
    expect(snapshots()).toBe(1);
    // The keepalive's query fails once; nothing changes in the browser after.
    f.failNextQueries(1);
    await f.advance(15_100);
    expect(snapshots()).toBe(1);
    // The agent drops a feed quiet for 45 s; the keepalive must not stop.
    await f.advance(30_000);
    expect(snapshots()).toBe(3);
    f.publisher.dispose();
    expect(f.pendingTimers()).toBe(0);
  });

  it('reconnects with backoff after the host goes away and starts over', async () => {
    const f = publisherFixture();
    f.failNextConnects(2);
    f.publisher.start();
    await f.advance(0);
    expect(f.ports).toHaveLength(0);
    await f.advance(2_100);
    expect(f.ports).toHaveLength(0);
    await f.advance(4_100);
    expect(f.ports).toHaveLength(1);
    f.ports[0]!.messageListener({ type: 'welcome', protocol: 1 });
    f.ports[0]!.disconnectListener();
    await f.advance(2_100);
    expect(f.ports).toHaveLength(2);
    expect(f.ports[1]!.sent[1]).toMatchObject({ type: 'snapshot', seq: 1 });
    f.publisher.dispose();
    expect(f.ports[1]!.disconnected).toBe(true);
    expect(f.pendingTimers()).toBe(0);
  });
});

/** Runs the real content script against a fake page. */
function contentScript(host: string) {
  const source = ts.transpileModule(
    readFileSync(
      new URL(
        '../agents/browser-extension/src/content-video.ts',
        import.meta.url,
      ),
      'utf8',
    ),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const messages: Array<Record<string, unknown>> = [];
  let now = 5_000_000;
  const timers: Array<{ at: number; fn: () => void }> = [];
  class FakeVideo {
    paused = true;
    ended = false;
    seeking = false;
    readyState = 4;
    duration = 600;
    clientWidth = 1280;
    clientHeight = 720;
  }
  const video = new FakeVideo();
  const doc = {
    fullscreenElement: null as unknown,
    visibilityState: 'visible',
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    querySelector: (selector: string) =>
      selector === 'video.html5-main-video' ? video : null,
    getElementsByTagName: () => [video],
  };
  const sandbox: Record<string, unknown> = {
    document: doc,
    location: { hostname: host },
    HTMLVideoElement: FakeVideo,
    window: {
      setTimeout: (fn: () => void, ms: number) => {
        timers.push({ at: now + ms, fn });
        return timers.length;
      },
    },
    Date: { now: () => now },
    browser: {
      runtime: {
        sendMessage: (message: Record<string, unknown>) => {
          messages.push(message);
          return Promise.resolve();
        },
        onMessage: { addListener: () => undefined },
      },
    },
  };
  vm.runInNewContext(source, sandbox);
  const run = (ms: number) => {
    now += ms;
    // Timers that are not due yet stay; ones added while running wait a turn.
    const due = timers.filter((timer) => timer.at <= now);
    timers.splice(0, timers.length, ...timers.filter((t) => t.at > now));
    for (const timer of due) timer.fn();
  };
  /** Dispatches a page event without letting any time pass. */
  const fire = (type: string) => {
    for (const fn of listeners.get(type) ?? []) fn({ type, target: video });
  };
  const emit = (type: string) => {
    fire(type);
    run(150);
  };
  const last = () =>
    (messages[messages.length - 1]?.['media'] ?? null) as Record<
      string,
      unknown
    > | null;
  return {
    video,
    doc,
    emit,
    fire,
    run,
    messages,
    last,
    tick: (ms: number) => void (now += ms),
  };
}

describe('browser extension: video page script', () => {
  it('reports play, pause, buffering, ended and next-video loading', () => {
    const page = contentScript('www.youtube.com');
    page.run(150);
    expect(page.last()).toMatchObject({ state: 'paused' });
    page.video.paused = false;
    page.emit('playing');
    expect(page.last()).toMatchObject({
      state: 'playing',
      fullscreen: false,
      ad: false,
    });
    page.video.readyState = 2;
    page.emit('waiting');
    expect(page.last()).toMatchObject({ state: 'buffering' });
    page.video.readyState = 4;
    page.emit('playing');
    page.video.paused = true;
    page.emit('pause');
    expect(page.last()).toMatchObject({ state: 'paused' });
    page.video.ended = true;
    page.emit('ended');
    expect(page.last()).toMatchObject({ state: 'ended' });
    // The next video: the same element loads a new source.
    page.video.ended = false;
    page.emit('loadstart');
    expect(page.last()).toMatchObject({ state: 'loading' });
    page.video.paused = false;
    page.emit('playing');
    expect(page.last()).toMatchObject({ state: 'playing' });
    expect(page.last()?.['changed_at_ms']).toEqual(expect.any(Number));
  });

  it('reports a pause at once and folds a next-video burst into one trailing message', () => {
    const page = contentScript('www.youtube.com');
    page.video.paused = false;
    page.emit('playing');
    page.run(1_000);
    const before = page.messages.length;
    // Pause after a quiet spell: posted with no time passing at all.
    page.video.paused = true;
    page.fire('pause');
    expect(page.messages.length).toBe(before + 1);
    expect(page.last()).toMatchObject({ state: 'paused' });
    page.run(1_000);
    // Play again: the first event is posted at once.
    page.video.paused = false;
    page.fire('play');
    expect(page.messages.length).toBe(before + 2);
    expect(page.last()).toMatchObject({ state: 'playing' });
    page.run(1_000);
    // The next video: YouTube's burst of player events within 100 ms gives the
    // loading state at once and the final state once, at the end of the window.
    // Loading a new source pauses the element.
    page.video.paused = true;
    page.fire('emptied');
    expect(page.messages.length).toBe(before + 3);
    expect(page.last()).toMatchObject({ state: 'loading' });
    for (const type of ['loadstart', 'waiting', 'canplay', 'play']) {
      page.run(10);
      if (type === 'play') page.video.paused = false;
      page.fire(type);
    }
    page.video.readyState = 2;
    page.run(10);
    page.fire('waiting');
    page.video.readyState = 4;
    page.run(10);
    page.fire('playing');
    expect(page.messages.length).toBe(before + 3);
    page.run(40);
    expect(page.messages.length).toBe(before + 4);
    expect(page.last()).toMatchObject({ state: 'playing' });
    page.run(1_000);
    expect(page.messages.length).toBe(before + 4);
  });

  it('reports full screen and visibility, and sends nothing when nothing changed', () => {
    const page = contentScript('www.youtube.com');
    page.video.paused = false;
    page.emit('playing');
    const count = page.messages.length;
    page.emit('playing');
    expect(page.messages.length).toBe(count);
    page.doc.fullscreenElement = {};
    page.emit('fullscreenchange');
    expect(page.last()).toMatchObject({ fullscreen: true });
    page.doc.visibilityState = 'hidden';
    page.emit('visibilitychange');
    expect(page.last()).toMatchObject({ visible: false });
  });

  it('sends a coarse interaction time at most every 30 seconds and no key or pointer data', () => {
    const page = contentScript('www.youtube.com');
    page.video.paused = false;
    page.emit('playing');
    page.tick(5_000);
    const before = page.messages.length;
    page.emit('pointermove');
    expect(page.messages.length).toBe(before + 1);
    expect(page.last()?.['interaction_at_ms']).toEqual(expect.any(Number));
    const sent = page.messages.length;
    for (let i = 0; i < 10; i++) {
      page.tick(2_500);
      page.emit('pointermove');
    }
    // 25 s later: still the same interaction report.
    expect(page.messages.length).toBe(sent);
    page.tick(10_000);
    page.emit('keydown');
    expect(page.messages.length).toBe(sent + 1);
    expect(JSON.stringify(page.messages)).not.toMatch(/key|clientX|button/i);
  });
});
