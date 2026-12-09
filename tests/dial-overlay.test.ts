import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync(
  new URL('../src/ui/dial-overlay.js', import.meta.url),
  'utf8',
);

class Element {
  textContent = '';
  className = '';
  hidden = false;
  dataset: Record<string, string> = {};
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void;
  };
  children: Element[] = [];
  constructor() {
    const style = {} as Record<string, string> & {
      setProperty: (k: string, v: string) => void;
    };
    style.setProperty = (key, value) => (style[key] = value);
    this.style = style;
  }
  replaceChildren(...items: Element[]) {
    this.children = items;
  }
  append(...items: Element[]) {
    this.children.push(...items);
  }
}

function overlay(now: () => number) {
  const parts: Record<string, Element> = {};
  for (const name of [
    '.do-label',
    '.do-value-number',
    '.do-value-unit',
    '.do-bar-fill',
    '.do-meta',
    '.do-strip',
    '.do-track',
    '.do-strip-state',
  ])
    parts[name] = new Element();
  const root = Object.assign(new Element(), {
    hidden: true,
    querySelector: (selector: string) => parts[selector],
  });
  const app = Object.assign(new Element(), { dataset: { role: 'bed' } });
  const listeners = new Map<string, (event: unknown) => void>();
  const frames: Array<() => void> = [];
  const posted: Array<() => void> = [];
  const fetch = vi.fn(() => Promise.resolve({}));
  class MessageChannel {
    port1: { onmessage?: () => void } = {};
    port2 = {
      postMessage: () => posted.push(() => this.port1.onmessage?.()),
    };
  }
  let clock = 0;
  const window = {
    innerWidth: 1024,
    innerHeight: 600,
    addEventListener: (name: string, fn: (event: unknown) => void) =>
      listeners.set(name, fn),
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    setTimeout,
    clearTimeout,
  };
  const context = createContext({
    window,
    document: {
      getElementById: (id: string) =>
        id === 'dial-overlay' ? root : id === 'app-root' ? app : null,
      createElement: () => new Element(),
    },
    location: { pathname: '/k/token/' },
    performance: { now: () => clock },
    MessageChannel,
    fetch,
    estimatedServerNow: now,
    globalThis: {},
  });
  runInContext(source, context);
  const dial = (view: object, arrivedAt = clock) =>
    listeners.get('lugn:dial')!({
      detail: { data: JSON.stringify(view), arrivedAt },
    });
  return {
    root,
    parts,
    frames,
    posted,
    fetch,
    dial,
    tick: (ms: number) => (clock += ms),
    frame: () => frames.splice(0).forEach((fn) => fn()),
    paint: () => posted.splice(0).forEach((fn) => fn()),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Hub dial overlay', () => {
  it('draws only the newest view in the next frame and reports the timing once a minute', async () => {
    vi.useFakeTimers();
    const ui = overlay(() => 1_000);
    ui.dial({ kind: 'brightness', percent: 40, lights: 7, at: 1_000 });
    ui.tick(2);
    ui.dial({ kind: 'brightness', percent: 45, lights: 7, at: 1_000 });
    // One frame asked for; nothing drawn before it.
    expect(ui.frames).toHaveLength(1);
    expect(ui.root.hidden).toBe(true);
    ui.tick(10);
    ui.frame();
    expect(ui.root.hidden).toBe(false);
    expect(ui.root.dataset).toMatchObject({
      kind: 'brightness',
      visible: 'true',
      role: 'bed',
    });
    expect(ui.parts['.do-value-number']!.textContent).toBe('45');
    expect(ui.parts['.do-meta']!.textContent).toBe('7 lampor');
    expect(ui.parts['.do-bar-fill']!.style['transform']).toBe('scaleX(0.45)');
    ui.tick(4);
    ui.paint();
    // A view older than 2.5 s by the server's clock is not drawn.
    ui.dial({ kind: 'toast', title: 'Dynamisk', detail: null, at: -5_000 });
    ui.frame();
    expect(ui.root.dataset['kind']).toBe('brightness');
    expect(ui.fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ui.fetch).toHaveBeenCalledOnce();
    const [url, init] = ui.fetch.mock.calls[0] as unknown as [
      string,
      { body: string },
    ];
    expect(url).toBe('/k/token/display-api/probe');
    expect(JSON.parse(init.body)).toEqual({
      run: 'dial',
      phase: 'dial',
      data: {
        role: 'bed',
        views: 1,
        // From arrival of the drawn view to the task after its frame.
        paintP50: 14,
        paintP95: 14,
        paintMax: 14,
        coalesced: 1,
        stale: 1,
      },
    });
    // Nothing more to say: no report.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ui.fetch).toHaveBeenCalledOnce();
  });

  it('draws the volume card with what is playing', async () => {
    vi.useFakeTimers();
    const ui = overlay(() => 0);
    ui.dial({ kind: 'volume', percent: 36, detail: 'Bandet – Låten' });
    ui.frame();
    expect(ui.root.dataset['kind']).toBe('volume');
    expect(ui.parts['.do-label']!.textContent).toBe('Volym');
    expect(ui.parts['.do-value-number']!.textContent).toBe('36');
    expect(ui.parts['.do-meta']!.textContent).toBe('Bandet – Låten');
    expect(ui.parts['.do-bar-fill']!.style['transform']).toBe('scaleX(0.36)');
    // The bar follows each card, also back to a level it showed before.
    ui.dial({ kind: 'brightness', percent: 36, lights: 2 });
    ui.frame();
    ui.dial({ kind: 'volume', percent: 50, detail: null });
    ui.frame();
    ui.dial({ kind: 'brightness', percent: 36, lights: 2 });
    ui.frame();
    expect(ui.parts['.do-bar-fill']!.style['transform']).toBe('scaleX(0.36)');
    ui.dial({ kind: 'volume', percent: null, detail: 'Ingen musikspelare' });
    ui.frame();
    expect(ui.parts['.do-value-number']!.textContent).toBe('–');
    expect(ui.parts['.do-bar-fill']!.style['transform']).toBe('scaleX(0)');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(ui.root.dataset['visible']).toBe('false');
  });

  it('centres the highlighted scene and fades after the last view', async () => {
    vi.useFakeTimers();
    const ui = overlay(() => 0);
    const scenes = [
      { id: 'a', name: 'Mysljus' },
      { id: 'b', name: 'Vardagsljus' },
      { id: 'c', name: 'Filmkväll' },
    ];
    ui.dial({ kind: 'scenes', scenes, index: 1, state: 'browsing' });
    ui.frame();
    const track = ui.parts['.do-track']!;
    expect(track.children.map((item) => item.children[0]!.textContent)).toEqual(
      ['Mysljus', 'Vardagsljus', 'Filmkväll'],
    );
    expect(track.children.map((item) => item.dataset['on'] === 'true')).toEqual(
      [false, true, false],
    );
    // One 300 px item and a 20 px gap to the left, then half an item.
    expect(track.style['transform']).toBe('translateX(-470px)');
    ui.dial({ kind: 'scenes', scenes, index: 1, state: 'selected' });
    ui.frame();
    expect(ui.parts['.do-strip-state']!.textContent).toBe('Valt');
    await vi.advanceTimersByTimeAsync(1_300);
    expect(ui.root.dataset['visible']).toBe('false');
  });

  it('drops duplicate or out-of-order sequences within a server instance and resets after restart', () => {
    const ui = overlay(() => 1_000);
    ui.dial({
      kind: 'brightness',
      percent: 40,
      lights: 6,
      at: 1_000,
      sid: 'inst-a',
      seq: 5,
    });
    ui.frame();
    expect(ui.parts['.do-value-number']!.textContent).toBe('40');

    // Duplicate and older seq within same server instance are ignored.
    ui.dial({
      kind: 'brightness',
      percent: 35,
      lights: 6,
      at: 1_000,
      sid: 'inst-a',
      seq: 5,
    });
    ui.dial({
      kind: 'brightness',
      percent: 30,
      lights: 6,
      at: 1_000,
      sid: 'inst-a',
      seq: 4,
    });
    expect(ui.frames).toHaveLength(0);
    expect(ui.parts['.do-value-number']!.textContent).toBe('40');

    // Higher seq draws normally.
    ui.dial({
      kind: 'brightness',
      percent: 45,
      lights: 6,
      at: 1_000,
      sid: 'inst-a',
      seq: 6,
    });
    ui.frame();
    expect(ui.parts['.do-value-number']!.textContent).toBe('45');

    // After a server restart (new sid), seq 1 is accepted.
    ui.dial({
      kind: 'brightness',
      percent: 50,
      lights: 6,
      at: 1_000,
      sid: 'inst-b',
      seq: 1,
    });
    ui.frame();
    expect(ui.parts['.do-value-number']!.textContent).toBe('50');
  });

  it('skips redundant dataset writes on repeated brightness ticks', () => {
    const ui = overlay(() => 1_000);
    ui.dial({ kind: 'brightness', percent: 40, lights: 6, at: 1_000 });
    ui.frame();
    const writes: string[] = [];
    ui.root.dataset = new Proxy(ui.root.dataset, {
      set(target, prop, val) {
        writes.push(String(prop));
        target[String(prop)] = String(val);
        return true;
      },
    });
    ui.dial({ kind: 'brightness', percent: 45, lights: 6, at: 1_000 });
    ui.frame();
    expect(ui.parts['.do-value-number']!.textContent).toBe('45');
    expect(writes).toEqual([]);
  });

  it('connects to the dedicated /dial-events SSE stream and respects page visibility', async () => {
    vi.useFakeTimers();
    const parts: Record<string, Element> = {};
    for (const name of [
      '.do-label',
      '.do-value-number',
      '.do-value-unit',
      '.do-bar-fill',
      '.do-meta',
      '.do-strip',
      '.do-track',
      '.do-strip-state',
    ])
      parts[name] = new Element();
    const root = Object.assign(new Element(), {
      hidden: true,
      querySelector: (selector: string) => parts[selector],
    });
    const app = Object.assign(new Element(), { dataset: { role: 'desk' } });
    const winListeners = new Map<string, (event: unknown) => void>();
    const docListeners = new Map<string, () => void>();
    const frames: Array<() => void> = [];
    const opened: Array<{
      url: string;
      closed: boolean;
      listeners: Map<string, (ev: { data: string }) => void>;
      onerror?: () => void;
      onopen?: () => void;
    }> = [];
    class FakeEventSource {
      closed = false;
      listeners = new Map<string, (ev: { data: string }) => void>();
      onerror?: () => void;
      onopen?: () => void;
      constructor(public readonly url: string) {
        opened.push(this);
      }
      addEventListener(name: string, fn: (ev: { data: string }) => void) {
        this.listeners.set(name, fn);
      }
      close() {
        this.closed = true;
      }
    }
    const doc = {
      visibilityState: 'visible',
      getElementById: (id: string) =>
        id === 'dial-overlay' ? root : id === 'app-root' ? app : null,
      createElement: () => new Element(),
      addEventListener: (name: string, fn: () => void) =>
        docListeners.set(name, fn),
    };
    const context = createContext({
      window: {
        innerWidth: 1024,
        innerHeight: 600,
        EventSource: FakeEventSource,
        addEventListener: (name: string, fn: (event: unknown) => void) =>
          winListeners.set(name, fn),
        requestAnimationFrame: (fn: () => void) => frames.push(fn),
        setTimeout,
        clearTimeout,
      },
      document: doc,
      location: { pathname: '/k/token/' },
      performance: { now: () => 5 },
      estimatedServerNow: () => 1_000,
      globalThis: {},
    });
    runInContext(source, context);

    expect(opened).toHaveLength(1);
    expect(opened[0]!.url).toBe('/k/token/display-api/dial-events');
    opened[0]!.onopen?.();
    opened[0]!.listeners.get('dial')!({
      data: JSON.stringify({
        kind: 'brightness',
        percent: 72,
        lights: 6,
        at: 1_000,
        sid: 's1',
        seq: 1,
      }),
    });
    frames.splice(0).forEach((fn) => fn());
    expect(parts['.do-value-number']!.textContent).toBe('72');

    // Error triggers bounded reconnect; hidden closes and visible reconnects.
    opened[0]!.onerror?.();
    expect(opened[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened).toHaveLength(2);
    doc.visibilityState = 'hidden';
    docListeners.get('visibilitychange')?.();
    expect(opened[1]!.closed).toBe(true);
    doc.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.();
    expect(opened).toHaveLength(3);
    winListeners.get('pagehide')?.({});
    expect(opened[2]!.closed).toBe(true);
  });
});
