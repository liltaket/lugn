import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lightingFeedbackBrowserScript } from '../src/runtime/lighting-feedback-script.js';

type Listener = (event?: {
  target?: Element;
  pointerId?: number;
  key?: string;
  shiftKey?: boolean;
  preventDefault?: () => void;
}) => void;
class Element {
  textContent = '';
  innerHTML = '';
  className = '';
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  children: Element[] = [];
  parentElement: Element | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener>();
  classList = {
    contains: (name: string) => this.className.split(' ').includes(name),
    add: (...names: string[]) => {
      for (const name of names)
        if (!this.classList.contains(name))
          this.className = `${this.className} ${name}`.trim();
    },
    remove: (...names: string[]) => {
      this.className = this.className
        .split(' ')
        .filter((name) => name && !names.includes(name))
        .join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const on = force ?? !this.classList.contains(name);
      if (on) this.classList.add(name);
      else this.classList.remove(name);
      return on;
    },
  };
  /** A style declaration that remembers custom properties (set per test). */
  withStyle(): this {
    const values = new Map<string, string>();
    (this as unknown as { style: unknown }).style = {
      values,
      setProperty: (name: string, value: string) => values.set(name, value),
      removeProperty: (name: string) => values.delete(name),
    };
    return this;
  }
  prepend(...children: Element[]): void {
    for (const child of children) child.remove();
    this.children.unshift(...children);
    for (const child of children) child.parentElement = this;
  }
  get firstElementChild() {
    return this.children[0];
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name);
  }
  append(...children: Element[]) {
    for (const child of children) {
      child.remove();
      child.parentElement = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children: Element[]) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.append(...children);
  }
  remove() {
    if (this.parentElement)
      this.parentElement.children = this.parentElement.children.filter(
        (item) => item !== this,
      );
    this.parentElement = null;
  }
  contains(element: Element): boolean {
    return (
      this === element || this.children.some((item) => item.contains(element))
    );
  }
  closest(selector: string): Element | undefined {
    return selector === 'button[data-scene]' && this.dataset['scene']
      ? this
      : this.parentElement?.closest(selector);
  }
  querySelector(selector: string): Element | undefined {
    return (
      this.children.find((item) => item.className === selector.slice(1)) ??
      this.children.map((item) => item.querySelector(selector)).find(Boolean)
    );
  }
  addEventListener(name: string, fn: Listener) {
    this.listeners.set(name, fn);
  }
  focus = vi.fn();
  click() {
    if (!this.disabled) this.bubble({ target: this });
  }
  private bubble(event: { target: Element }) {
    this.listeners.get('click')?.(event);
    this.parentElement?.bubble(event);
  }
}
const source = readFileSync(
  new URL('../src/ui/display.js', import.meta.url),
  'utf8',
);
const initial = JSON.parse(
  readFileSync(new URL('./fixtures/hub/state.json', import.meta.url), 'utf8'),
);
async function settle() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}
function dashboard(hash = '', themed = false) {
  let payload = structuredClone(initial);
  let offline = false;
  let stateAnswer: { status?: number; body?: string } | undefined;
  let postGate: Promise<void> | undefined;
  let postStatus = 200;
  let postResponse: Record<string, unknown> = { accepted: true };
  let stateGets = 0;
  const elements = new Map<string, Element>();
  const get = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector)!;
  };
  if (themed) {
    get('#app-root').withStyle();
    get('.music-section').withStyle();
  }
  get('#music-presets').append(
    get('#music-preset-dj'),
    get('#music-preset-optical'),
    get('#music-details-button'),
  );
  const documentListeners = new Map<string, Listener>();
  const windowListeners = new Map<string, Listener>();
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const streams: Stream[] = [];
  const reports: Record<string, unknown>[] = [];
  const scripts: Array<Element & { src?: string }> = [];
  const pager = new Element();
  class Stream {
    onmessage?: (event: { data: string; lastEventId?: string }) => void;
    onerror?: () => void;
    closed = false;
    constructor(readonly url: string) {
      streams.push(this);
    }
    // Named events (the dial's); the tests here send none.
    addEventListener() {}
    close() {
      this.closed = true;
    }
    emit(value: unknown, lastEventId = '') {
      this.onmessage?.({ data: JSON.stringify(value), lastEventId });
    }
  }
  const context = createContext({
    location: { pathname: '/k/mock-only/', hash },
    document: {
      getElementById: (id: string) => (id === 'hub-pager' ? pager : undefined),
      head: {
        append: (element: Element & { src?: string }) => scripts.push(element),
      },
      visibilityState: 'visible',
      querySelector: get,
      createElement: () => (themed ? new Element().withStyle() : new Element()),
      createTextNode: (text: string) => {
        const el = new Element();
        el.textContent = text;
        return el;
      },
      addEventListener: (name: string, fn: Listener) =>
        documentListeners.set(name, fn),
    },
    window: {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      EventSource: Stream,
      addEventListener: (name: string, fn: Listener) =>
        windowListeners.set(name, fn),
    },
    Date,
    Intl,
    AbortController,
    console,
    fetch: async (
      url: string,
      options: { method: string; body?: string; signal?: AbortSignal },
    ) => {
      if (url.endsWith('display-api/probe')) {
        reports.push(JSON.parse(options.body!).data);
        return { ok: true, status: 202, json: async () => ({}) };
      }
      if (options.method === 'POST') {
        calls.push({ url, body: JSON.parse(options.body!) });
        let onAbort = () => {};
        try {
          await Promise.race([
            postGate,
            new Promise((_, reject) => {
              onAbort = () => reject(options.signal?.reason);
              options.signal?.addEventListener('abort', onAbort, {
                once: true,
              });
            }),
          ]);
        } finally {
          options.signal?.removeEventListener('abort', onAbort);
        }
        return {
          ok: postStatus === 200,
          status: postStatus,
          json: async () => structuredClone(postResponse),
        };
      }
      stateGets += 1;
      if (offline) throw new Error('simulated offline');
      if (stateAnswer) {
        const { status = 200, body = '' } = stateAnswer;
        return { ok: status === 200, status, text: async () => body };
      }
      return { ok: true, json: async () => structuredClone(payload) };
    },
  });
  runInContext(lightingFeedbackBrowserScript + source, context);
  return {
    get,
    context,
    calls,
    streams,
    reports,
    scripts,
    pager,
    windowListeners,
    themeValues: (selector: string) =>
      (get(selector) as unknown as { style: { values: Map<string, string> } })
        .style.values,
    layers: () =>
      get('#app-root').children.filter((child) =>
        child.className.includes('theme-bg'),
      ),
    documentListeners,
    payload: () => payload,
    render: (value = payload) => {
      payload = value;
      runInContext(`render(${JSON.stringify(payload)})`, context);
    },
    setOffline: (value: boolean) => {
      offline = value;
    },
    /** Answer state reads with this status, or with this unreadable body. */
    answerState: (answer: { status?: number; body?: string } | undefined) => {
      stateAnswer = answer;
    },
    holdPost: () => {
      let release = () => {};
      postGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    failPost: (status: number) => {
      postStatus = status;
    },
    setPostResponse: (value: Record<string, unknown>) => {
      postResponse = value;
    },
    stateGets: () => stateGets,
    dispose: () => windowListeners.get('pagehide')?.(),
  };
}
/** Lugn stops answering and the stream breaks after a long silence. */
async function loseLugn(target: ReturnType<typeof dashboard>) {
  target.setOffline(true);
  vi.setSystemTime(Date.now() + 20_000);
  target.streams.at(-1)!.onerror?.();
  await settle();
}
function actions(element: Element): Element[] {
  return element.children.flatMap((item) =>
    item.className === 'context-action' ? [item] : actions(item),
  );
}
let ui: ReturnType<typeof dashboard>;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(initial.generatedAt);
  ui = dashboard();
  await settle();
});
afterEach(() => {
  ui.dispose();
  vi.useRealTimers();
});

describe('Hub optional Lugn 2 presentation', () => {
  it('restarts pulse animations only while the dashboard is the page on screen', () => {
    const frames: Array<() => void> = [];
    (ui.context as { requestAnimationFrame?: unknown }).requestAnimationFrame =
      (fn: () => void) => frames.push(fn);
    const home = ui.get('#app-root');
    const run = () =>
      runInContext("pulse(document.querySelector('#x'), 'lit')", ui.context);
    ui.get('#x');
    (home as unknown as { closest: unknown }).closest = () => ({
      dataset: { state: 'near' },
    });
    ui.get('#x').classList.add('lit');
    run();
    // Off screen: nothing is queued for a flush, and a class left from before
    // is taken off (an off-screen animation would tick on the main thread).
    expect(frames).toHaveLength(0);
    expect(ui.get('#x').classList.contains('lit')).toBe(false);
    (home as unknown as { closest: unknown }).closest = () => ({
      dataset: { state: 'active' },
    });
    run();
    expect(frames).toHaveLength(1);
  });

  it('keeps the clock current while another page is on screen, and nothing else', () => {
    const home = ui.get('#app-root');
    (home as unknown as { closest: unknown }).closest = () => ({
      dataset: { state: 'near' },
    });
    ui.get('#clock-time').textContent = 'gammal';
    ui.get('#clock-date').textContent = 'gammal';
    const status = ui.get('#music-command-state');
    status.textContent = 'orörd';
    runInContext('setClock()', ui.context);
    expect(ui.get('#clock-time').textContent).toMatch(/^\d\d:\d\d$/);
    expect(ui.get('#clock-date').textContent).not.toBe('gammal');
    expect(status.textContent).toBe('orörd');
  });

  it('never starts routines or accepts suggestions on load; missing projections retain manual controls', () => {
    expect(ui.calls).toEqual([]);
    const legacy = ui.payload();
    delete legacy.routines;
    delete legacy.intelligence;
    delete legacy.artwork;
    ui.render(legacy);
    expect(ui.get('#context-strip').hidden).toBe(true);
    expect(ui.get('#context-details-button').hidden).toBe(false);
    expect(
      ui
        .get('#scene-grid')
        .children.some((button) => button.dataset['scene'] === 'scene.all_off'),
    ).toBe(false);
    expect(ui.get('#scene-off').hidden).toBe(false);
    expect(ui.get('#scene-off').disabled).toBe(false);
    expect(ui.get('#music-preset-optical').disabled).toBe(false);
    expect(ui.get('#music-volume-up').disabled).toBe(false);
    expect(ui.get('#presence-count-one').disabled).toBe(false);
  });
  it('starts only an enabled configured night routine, guards double taps and waits for authoritative run state', async () => {
    expect(ui.get('#context-title').textContent).toBe('God natt');
    const release = ui.holdPost();
    actions(ui.get('#context-actions'))[0]!.click();
    actions(ui.get('#context-actions'))[0]!.click();
    await settle();
    expect(ui.calls).toEqual([
      {
        url: '/k/mock-only/display-api/routine',
        body: { id: 'night', action: 'start', requestId: expect.any(String) },
      },
    ]);
    expect(ui.get('#context-description').textContent).not.toContain('Pågår');
    const data = ui.payload();
    data.routines.runs = [
      { id: 'run-1', routineId: 'night', status: 'running', stepIndex: 1 },
    ];
    release();
    await settle();
    expect(ui.get('#context-description').textContent).toBe(
      'Pågår · steg 2 av 3',
    );
    const cancel = actions(ui.get('#context-actions'))[0]!;
    expect(cancel.textContent).toBe('Avbryt');
    cancel.click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({
      id: 'night',
      action: 'cancel',
      requestId: expect.any(String),
    });
    expect(ui.get('#context-description').textContent).toContain('Pågår');
    data.routines.runs[0].status = 'cancelled';
    ui.render(data);
    expect(ui.get('#context-description').textContent).not.toContain('Pågår');
  });
  it('allows Cancel from authoritative state while Start is stalled and blocks duplicate cancels', async () => {
    const release = ui.holdPost();
    actions(ui.get('#context-actions'))[0]!.click();
    await settle();
    const data = ui.payload();
    data.routines.runs = [
      { id: 'run-1', routineId: 'night', status: 'running', stepIndex: 1 },
    ];
    ui.render(data);
    const cancel = actions(ui.get('#context-actions'))[0]!;
    expect(cancel.disabled).toBe(false);
    cancel.click();
    actions(ui.get('#context-actions'))[0]!.click();
    await settle();
    expect(ui.calls.map((call) => call.body)).toEqual([
      { id: 'night', action: 'start', requestId: expect.any(String) },
      { id: 'night', action: 'cancel', requestId: expect.any(String) },
    ]);
    release();
    await settle();
  });
  it('bounds stalled routine requests, reports an unknown outcome and never retries them', async () => {
    const release = ui.holdPost();
    actions(ui.get('#context-actions'))[0]!.click();
    await settle();
    const data = ui.payload();
    data.routines.runs = [
      { id: 'run-1', routineId: 'night', status: 'running', stepIndex: 1 },
    ];
    ui.render(data);
    await vi.advanceTimersByTimeAsync(8_001);
    await settle();
    expect(ui.calls).toHaveLength(1);
    expect(ui.get('#toast').textContent).toContain('Kvittens saknas');
    expect(actions(ui.get('#context-actions'))[0]!.disabled).toBe(false);
    release();
    await settle();
    expect(ui.calls).toHaveLength(1);
  });
  it('never invents wake times from morning hours, presence or disabled definitions', () => {
    const data = ui.payload();
    data.generatedAt += 9 * 3600000;
    data.routines.next = [];
    ui.render(data);
    expect(ui.get('#context-strip').hidden).toBe(true);
    data.routines.definitions[0].enabled = false;
    data.routines.definitions[1].enabled = false;
    data.routines.next = [
      { routineId: 'morning', at: data.generatedAt + 3600000 },
    ];
    ui.render(data);
    expect(ui.get('#context-strip').hidden).toBe(true);
    ui.get('#context-details-button').click();
    expect(actions(ui.get('#context-list'))).toHaveLength(0); // disabled routines and expired suggestion
  });
  it('snoozes and skips an actual configured wake occurrence using contracted actions', async () => {
    const data = ui.payload();
    data.generatedAt += 9 * 3600000;
    ui.render(data);
    expect(ui.get('#context-title').textContent).toBe('God morgon');
    expect(ui.get('#context-description').textContent).toContain('Planerad');
    actions(ui.get('#context-actions'))[0]!.click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({
      id: 'morning',
      action: 'snooze',
      minutes: 10,
      requestId: expect.any(String),
    });
    actions(ui.get('#context-actions'))[1]!.click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({
      id: 'morning',
      action: 'skip',
      requestId: expect.any(String),
    });
  });
  it('prioritizes Desk suggestions, hides expired or unconfigured scenes and uses authenticated-path routes', async () => {
    const data = ui.payload();
    data.role = 'desk';
    ui.render(data);
    expect(ui.get('#scene-grid').children[0]!.dataset['scene']).toBe(
      'scene.focus_light',
    );
    expect(ui.get('#music-presets').children[0]).toBe(
      ui.get('#music-preset-optical'),
    );
    expect(ui.get('#context-title').textContent).toBe(
      'Fokus för arbetsstunden',
    );
    actions(ui.get('#context-actions'))[1]!.click();
    await settle();
    expect(ui.calls.at(-1)).toEqual({
      url: '/k/mock-only/display-api/suggestion',
      body: { id: 'focus', action: 'dismiss' },
    });
    data.intelligence.suggestions[0].expiresAt = data.generatedAt - 1;
    ui.render(data);
    expect(ui.get('#context-strip').hidden).toBe(true);
    data.intelligence.suggestions[0].expiresAt = data.generatedAt + 3600000;
    data.intelligence.suggestions[0].sceneId = 'imaginary';
    ui.render(data);
    expect(ui.get('#context-strip').hidden).toBe(true);
  });
  it('supports accept/reject in the accessible secondary pane without hiding music controls', async () => {
    ui.get('#context-details-button').click();
    expect(ui.get('#context-panel').hidden).toBe(false);
    expect(ui.get('#scene-grid').hidden).toBe(true);
    const controls = actions(ui.get('#context-list'));
    controls.find((button) => button.dataset['action'] === 'accept')!.click();
    await settle();
    controls.find((button) => button.dataset['action'] === 'reject')!.click();
    await settle();
    expect(ui.calls.map((call) => call.body['action'])).toEqual([
      'accept',
      'reject',
    ]);
    expect(ui.get('#music-playback').disabled).toBe(false);
    ui.documentListeners.get('keydown')?.({ key: 'Escape' });
    expect(ui.get('#context-panel').hidden).toBe(true);
    expect(ui.get('#context-details-button').focus).toHaveBeenCalled();
  });
  it('keeps artwork errors harmless and retries only for new metadata, never an external URL', () => {
    const image = ui.get('#music-artwork-image');
    expect(image.attributes.get('src')).toBe('/fixture-cover.svg');
    image.listeners.get('load')?.();
    expect(image.hidden).toBe(false);
    image.listeners.get('error')?.();
    expect(image.hidden).toBe(true);
    expect(ui.get('#music-artwork').dataset['state']).toBe('unavailable');
    ui.render();
    expect(ui.get('#music-artwork').dataset['state']).toBe('unavailable');
    const data = ui.payload();
    data.artwork['music.room'].url = '/new-cover.svg';
    ui.render(data);
    expect(ui.get('#music-artwork').dataset['state']).toBe('loading');
    for (const url of [
      'https://example.invalid/art.jpg',
      '//example.invalid/art.jpg',
      '/\\example.invalid/art.jpg',
      '/\nexample.invalid',
    ]) {
      data.artwork['music.room'].url = url;
      ui.render(data);
      expect(image.hidden).toBe(true);
      expect(ui.get('#music-artwork').dataset['state']).toBe('missing');
    }
    expect(ui.get('#music-preset-dj').disabled).toBe(false);
  });
  it('disables new actions on stream loss and stale polling, recovers without replaying actions', async () => {
    const data = ui.payload();
    data.role = 'desk';
    ui.render(data);
    await loseLugn(ui);
    expect(ui.get('#connection-notice').dataset['state']).toBe('offline');
    expect(
      actions(ui.get('#context-actions')).every((button) => button.disabled),
    ).toBe(true);
    expect(ui.get('#music-volume-observed-label').textContent).toBe('Senast');
    expect(ui.get('#context-description').textContent).toContain(
      'Senast rapporterat',
    );
    await vi.advanceTimersByTimeAsync(1000);
    ui.setOffline(false);
    ui.streams.at(-1)!.emit({ ...data, deliveryRevision: 2 });
    await settle();
    expect(ui.get('#connection-notice').dataset['state']).toBe('connected');
    expect(
      actions(ui.get('#context-actions')).every((button) => !button.disabled),
    ).toBe(true);
    expect(ui.calls).toEqual([]);
  });
  it('rides out a short interruption without calling the connection lost', async () => {
    const data = ui.payload();
    const notice = () => ui.get('#connection-notice').dataset['state'];
    ui.render(data);
    ui.setOffline(true);
    ui.streams[0]!.onerror?.();
    await settle();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(notice()).toBe('connected');
    expect(
      actions(ui.get('#context-actions')).every((button) => !button.disabled),
    ).toBe(true);
    ui.setOffline(false);
    ui.streams.at(-1)!.emit({ ...data, deliveryRevision: 2 });
    await settle();
    expect(ui.reports).toEqual([
      expect.objectContaining({
        cause: 'error',
        shown: false,
        readError: 'Error',
      }),
    ]);
  });
  it('shows a lost connection once nothing fresh has arrived for a while, and reports it', async () => {
    const data = ui.payload();
    const notice = () => ui.get('#connection-notice').dataset['state'];
    ui.render(data);
    ui.setOffline(true);
    ui.streams[0]!.onerror?.();
    await vi.advanceTimersByTimeAsync(18_000);
    expect(notice()).toBe('connected');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(notice()).toBe('offline');
    ui.setOffline(false);
    ui.streams.at(-1)!.emit({ ...data, deliveryRevision: 2 });
    await settle();
    expect(notice()).toBe('connected');
    expect(ui.reports).toHaveLength(1);
    expect(ui.reports[0]).toMatchObject({ cause: 'error', shown: true });
    expect(ui.reports[0]!['lostMs']).toBeGreaterThanOrEqual(22_000);
    // The next message has nothing left to report.
    ui.streams.at(-1)!.emit({ ...data, deliveryRevision: 3 });
    await settle();
    expect(ui.reports).toHaveLength(1);
  });
  it.each([
    ['an unknown Hub path', { status: 404 }],
    ['a failing Lugn', { status: 500 }],
    ['an unreadable body', { body: '{"state":' }],
  ])('shows %s at once, however fresh the page is', async (_name, answer) => {
    ui.render(ui.payload());
    ui.answerState(answer);
    ui.streams[0]!.onerror?.();
    await settle();
    expect(ui.get('#connection-notice').dataset['state']).toBe('offline');
    expect(
      actions(ui.get('#context-actions')).every((button) => button.disabled),
    ).toBe(true);
  });
  it('shows an unusable stream message at once when the read fails too', async () => {
    const data = ui.payload();
    const notice = () => ui.get('#connection-notice').dataset['state'];
    ui.render(data);
    ui.setOffline(true);
    ui.streams[0]!.onmessage?.({ data: '{"state":' });
    await settle();
    expect(notice()).toBe('offline');
    // A good message clears it: the next plain break is ridden out again.
    await vi.advanceTimersByTimeAsync(1_000);
    ui.streams.at(-1)!.emit({ ...data, deliveryRevision: 2 });
    await settle();
    expect(notice()).toBe('connected');
    ui.streams.at(-1)!.onerror?.();
    await settle();
    expect(notice()).toBe('connected');
  });
  it('reports why a read failed without quoting what Lugn answered', async () => {
    const data = ui.payload();
    ui.render(data);
    ui.answerState({ body: 'secret-answer' });
    ui.streams[0]!.onerror?.();
    await settle();
    ui.answerState(undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    ui.streams.at(-1)!.emit({ ...data, deliveryRevision: 2 });
    await settle();
    expect(ui.reports).toHaveLength(1);
    expect(ui.reports[0]!['readError']).toBe('SyntaxError');
    expect(JSON.stringify(ui.reports)).not.toContain('secret');
  });
  it('gives a woken page the same twenty seconds before the notice', async () => {
    const notice = () => ui.get('#connection-notice').dataset['state'];
    const document = runInContext('document', ui.context) as {
      visibilityState: string;
    };
    ui.render(ui.payload());
    document.visibilityState = 'hidden';
    ui.documentListeners.get('visibilitychange')?.();
    await vi.advanceTimersByTimeAsync(120_000);
    ui.setOffline(true);
    document.visibilityState = 'visible';
    ui.documentListeners.get('visibilitychange')?.();
    await settle();
    expect(notice()).toBe('connected');
    await vi.advanceTimersByTimeAsync(24_000);
    expect(notice()).toBe('offline');
  });
  it('does not call the page stale for the time it spent hidden', async () => {
    const data = ui.payload();
    const document = runInContext('document', ui.context) as {
      visibilityState: string;
    };
    ui.render(data);
    document.visibilityState = 'hidden';
    ui.documentListeners.get('visibilitychange')?.();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ui.get('#connection-notice').dataset['state']).toBe('connected');
    document.visibilityState = 'visible';
    ui.documentListeners.get('visibilitychange')?.();
    // The clock ticks before the first answer is back.
    runInContext('setClock()', ui.context);
    expect(ui.get('#connection-notice').dataset['state']).toBe('connected');
  });
  it('does not redraw for a stream message that only moves its counters', async () => {
    const data = ui.payload();
    const draws = () =>
      runInContext('globalThis.__draws', ui.context) as number;
    runInContext(
      'globalThis.__draws = 0; { const drawn = render; render = (payload) => { globalThis.__draws += 1; drawn(payload); }; }',
      ui.context,
    );
    const stream = ui.streams[0]!;
    stream.emit({ ...data, deliveryRevision: 5, generatedAt: 1000 });
    expect(draws()).toBe(1);
    stream.emit({ ...data, deliveryRevision: 6, generatedAt: 6000 });
    expect(draws()).toBe(1);
    // A moved state revision alone draws nothing either.
    const moved = structuredClone(data);
    moved.state.revision += 1;
    stream.emit({ ...moved, deliveryRevision: 6, generatedAt: 6000 });
    expect(draws()).toBe(1);
    // The clock reference moved even though nothing was drawn.
    expect(runInContext('latestPayload.generatedAt', ui.context)).toBe(6000);
    // An older delivery is still refused, and a real change still draws.
    stream.emit({ ...data, deliveryRevision: 4, generatedAt: 7000 });
    expect(draws()).toBe(1);
    expect(runInContext('latestPayload.generatedAt', ui.context)).toBe(6000);
    // After the stream drops, the next identical message is drawn in full.
    ui.streams[0]!.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    ui.streams
      .at(-1)!
      .emit({ ...data, deliveryRevision: 9, generatedAt: 7500 });
    expect(draws()).toBe(2);
    const changed = structuredClone(data);
    changed.state.music.devices['music.room'].observed.title = 'Another';
    ui.streams.at(-1)!.emit({
      ...changed,
      deliveryRevision: 10,
      generatedAt: 8000,
    });
    expect(draws()).toBe(3);
    // A poll resets the comparison, so the next identical message draws.
    ui.render(changed);
    expect(draws()).toBe(4);
    ui.streams.at(-1)!.emit({
      ...changed,
      deliveryRevision: 11,
      generatedAt: 9000,
    });
    expect(draws()).toBe(5);
  });
  it('shares a seek over the half rings in the order the arc travels', () => {
    const timings = (from: number, to: number) =>
      JSON.parse(
        JSON.stringify(runInContext(`ringTimings(${from}, ${to})`, ui.context)),
      ) as Record<string, number>;
    const near = (value: number, expected: number) =>
      expect(value).toBeCloseTo(expected, 5);
    // Forward over the halfway point: the first half finishes, then the second.
    const forward = timings(0.25, 0.75);
    near(forward['firstTime']!, 0.5);
    near(forward['firstDelay']!, 0);
    near(forward['secondTime']!, 0.5);
    near(forward['secondDelay']!, 0.5);
    // Backward: the second half unwinds first.
    const backward = timings(0.8, 0.2);
    near(backward['secondTime']!, 0.5);
    near(backward['secondDelay']!, 0);
    near(backward['firstTime']!, 0.5);
    near(backward['firstDelay']!, 0.5);
    // Within one half the moving half takes the whole second.
    const inside = timings(0.1, 0.3);
    near(inside['firstTime']!, 1);
    near(inside['firstDelay']!, 0);
    const late = timings(0.6, 0.9);
    near(late['secondTime']!, 1);
    near(late['secondDelay']!, 0);
    // No movement at all never delays anything.
    const still = timings(0.4, 0.4);
    near(still['firstDelay']!, 0);
    near(still['secondDelay']!, 0);
  });
  it('keeps the state revision of a skipped heartbeat, so a slower read cannot go back', async () => {
    const data = ui.payload();
    const at = (revision: number) => {
      const next = structuredClone(data);
      next.state.revision = revision;
      return next;
    };
    const stream = ui.streams[0]!;
    stream.emit({ ...at(10), deliveryRevision: 1, generatedAt: 1000 }, '10');
    // A heartbeat with a newer state revision and nothing else new.
    stream.emit({ ...at(12), deliveryRevision: 2, generatedAt: 6000 }, '12');
    expect(runInContext('latestPayload.state.revision', ui.context)).toBe(12);
    // A compact heartbeat from the server advances revision and clock too.
    stream.emit(
      {
        heartbeat: true,
        state: { revision: 13 },
        deliveryRevision: 3,
        generatedAt: 9000,
      },
      '13',
    );
    expect(runInContext('latestPayload.state.revision', ui.context)).toBe(13);
    // A read that started before it and finishes after it is refused.
    expect(
      runInContext(
        `acceptPayload(${JSON.stringify({ ...at(11), deliveryRevision: 1, generatedAt: 5000 })})`,
        ui.context,
      ),
    ).toBe(false);
    expect(runInContext('latestPayload.generatedAt', ui.context)).toBe(9000);
  });
  it('sets the cover colors on the music column, never on the root, and fades the background between two layers', () => {
    const themed = dashboard('', true);
    const set = (value: string) =>
      runInContext(
        `artTheme = { accent: '${value}', deep: '${value}d', panel: '${value}p', glow: '${value}g', glowSoft: '${value}s' }; root.dataset.artColor = 'true'; root.dataset.musicPlaying = 'true'; syncArtTheme();`,
        themed.context,
      );
    const layers = () => themed.layers();
    // Two layers, the first showing.
    expect(layers().map((layer) => layer.className)).toEqual([
      'theme-bg on',
      'theme-bg',
    ]);
    // The first sync sets the colors without a fade.
    set('#111');
    expect(themed.themeValues('.music-section').get('--art-accent')).toBe(
      '#111',
    );
    expect(layers()[0]!.className).toContain('themed');
    expect(layers()[1]!.className).toBe('theme-bg');
    // A later change: colors on the music column (never the root) and the idle
    // layer fades in over the showing one.
    set('#222');
    expect(themed.themeValues('.music-section').get('--art-accent')).toBe(
      '#222',
    );
    expect(themed.themeValues('#app-root').size).toBe(0);
    expect(layers()[0]!.className).toBe('theme-bg on themed');
    expect(layers()[1]!.className).toContain('fading');
    expect(layers()[1]!.className).toContain('on');
    expect(layers()[1]!.className).toContain('themed');
    // A change during the fade waits; the colors do not move yet.
    set('#333');
    expect(themed.themeValues('.music-section').get('--art-accent')).toBe(
      '#222',
    );
    // The fade ends, the old layer goes dark, and the waiting change starts.
    const fading = runInContext('themeLayers[1]', themed.context) as {
      listeners: Map<string, (event: unknown) => void>;
    };
    fading.listeners.get('transitionend')?.({
      target: fading,
      propertyName: 'opacity',
    });
    expect(themed.themeValues('.music-section').get('--art-accent')).toBe(
      '#333',
    );
    expect(layers()[0]!.className).toContain('fading');
    themed.dispose();
  });
  it('swaps the theme background without a fade while the dashboard is off screen', () => {
    const themed = dashboard('', true);
    const set = (value: string) =>
      runInContext(
        `artTheme = { accent: '${value}', deep: '${value}d', panel: '${value}p', glow: '${value}g', glowSoft: '${value}s' }; root.dataset.artColor = 'true'; root.dataset.musicPlaying = 'true'; syncArtTheme();`,
        themed.context,
      );
    set('#111');
    (themed.get('#app-root') as unknown as { closest: unknown }).closest =
      () => ({ dataset: { state: 'near' } });
    set('#222');
    const layers = themed.layers();
    expect(layers[0]!.className).toBe('theme-bg themed');
    expect(layers[1]!.className).toBe('theme-bg themed on');
    // Nothing waits for a transition: the next change applies at once.
    set('#333');
    expect(themed.themeValues('.music-section').get('--art-accent')).toBe(
      '#333',
    );
    expect(themed.layers()[0]!.className).toBe('theme-bg themed on');
    themed.dispose();
  });
  it('keeps a state message while the pager moves and draws it right after', () => {
    vi.useFakeTimers();
    try {
      const page = dashboard();
      const draws = () =>
        runInContext('globalThis.__draws', page.context) as number;
      runInContext(
        'globalThis.__draws = 0; { const drawn = renderMusic; renderMusic = (payload) => { globalThis.__draws += 1; return drawn(payload); }; }',
        page.context,
      );
      const stream = page.streams[0]!;
      const data = page.payload();
      stream.emit({ ...data, deliveryRevision: 1 }, '1');
      const drawn = draws();
      expect(drawn).toBeGreaterThan(0);
      // A swipe is on: the next change is kept, not drawn.
      page.pager.classList.add('paging');
      const changed = structuredClone(data);
      changed.state.revision += 1;
      changed.state.music.devices['music.room'].observed.title = 'Moving';
      stream.emit({ ...changed, deliveryRevision: 2 }, '2');
      expect(draws()).toBe(drawn);
      // The page already holds the newest state for everything that reads it.
      expect(runInContext('latestPayload.state.revision', page.context)).toBe(
        changed.state.revision,
      );
      // The pager settles: it is drawn, once.
      page.pager.classList.remove('paging');
      page.windowListeners.get('lugn:pages-settled')?.();
      const afterSettle = draws();
      expect(afterSettle).toBeGreaterThan(drawn);
      page.windowListeners.get('lugn:pages-settled')?.();
      expect(draws()).toBe(afterSettle);
      // A pager that never reports its end cannot freeze the page.
      page.pager.classList.add('paging');
      const later = structuredClone(changed);
      later.state.revision += 1;
      stream.emit({ ...later, deliveryRevision: 3 }, '3');
      expect(draws()).toBe(afterSettle);
      vi.advanceTimersByTime(1600);
      expect(draws()).toBeGreaterThan(afterSettle);
      page.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('writes no text or visibility again on a clock tick that changes nothing', () => {
    ui.render();
    const name = runInContext(
      "sceneButtons.get('scene.everyday_light').querySelector('.scene-name')",
      ui.context,
    ) as Element;
    const status = runInContext(
      "sceneButtons.get('scene.everyday_light').querySelector('.scene-status')",
      ui.context,
    ) as Element;
    const written: string[] = [];
    const watch = (element: Element, property: string, label: string) => {
      const record = element as unknown as Record<string, unknown>;
      let value = record[property];
      Object.defineProperty(record, property, {
        get: () => value,
        set: (next: unknown) => {
          written.push(`${label}.${property}`);
          value = next;
        },
      });
    };
    watch(name, 'textContent', 'scene name');
    watch(status, 'hidden', 'scene status');
    for (const id of [
      '#scene-pagination',
      '#context-strip',
      '#music-authority-state',
      '#music-command-state',
      '#print-activity',
      '#activity-swap',
      '#camera-pagination',
      '#camera-panel',
      '#camera-choices',
    ])
      watch(ui.get(id), 'hidden', id);
    runInContext('setClock()', ui.context);
    expect(written).toEqual([]);
    // A change is still written.
    const changed = structuredClone(ui.payload());
    changed.scenes.find(
      (scene: { id: string }) => scene.id === 'scene.everyday_light',
    ).name = 'Dagsljus';
    ui.render(changed);
    expect(written).toContain('scene name.textContent');
    expect(name.textContent).toBe('Dagsljus');
  });
  it('loads the on-device profile only for a Hub opened with #probe', () => {
    expect(ui.scripts).toEqual([]);
    const probed = dashboard('#probe');
    expect(probed.scripts.map((script) => script.src)).toEqual([
      './hub-probe.js',
    ]);
    expect(dashboard('#other').scripts).toEqual([]);
    probed.dispose();
  });
  it('draws only the controls of a command while it is pending', async () => {
    const release = ui.holdPost();
    const count = (name: string) =>
      runInContext(`globalThis.__${name}`, ui.context) as number;
    runInContext(
      "for (const name of ['renderScenes', 'renderMusic', 'renderContext']) { globalThis['__' + name] = 0; const original = globalThis[name]; globalThis[name] = (...args) => { globalThis['__' + name] += 1; return original(...args); }; }",
      ui.context,
    );
    ui.get('#scene-off').click();
    await settle();
    expect(count('renderScenes')).toBeGreaterThan(0);
    expect(count('renderMusic')).toBe(0);
    expect(count('renderContext')).toBe(0);
    release();
    await settle();
  });
  it('retains manual all-off, Optical, volume and presence requests with no client-supplied provenance', async () => {
    ui.get('#scene-off').click();
    await settle();
    ui.get('#music-preset-optical').click();
    await settle();
    ui.get('#music-volume-up').click();
    await settle();
    ui.get('#presence-count-one').click();
    await settle();
    expect(ui.calls.map((call) => call.body)).toEqual([
      { sceneId: 'scene.all_off' },
      { target: 'music.room', presetId: 4 },
      { target: 'music.room', request: { property: 'volume', value: 0.28 } },
      {},
    ]);
    expect(ui.get('#music-volume-value').textContent).toBe('23%');
  });
  it('preserves full authority and command explanations in Details when main status lines are compact', () => {
    const data = ui.payload();
    data.musicVolumePolicies['music.room'].mode = 'manual';
    data.state.music.commands = [
      {
        id: 'failure',
        target: 'music.room',
        issuedAt: data.generatedAt,
        status: 'failed',
        requested: { property: 'volume', value: 0.3 },
      },
    ];
    ui.render(data);
    expect(ui.get('#music-command-detail').textContent).toContain(
      'misslyckades',
    );
    expect(ui.get('#music-authority-detail').textContent).toContain(
      'Manuellt läge',
    );
    ui.get('#music-details-button').click();
    expect(ui.get('#music-details').hidden).toBe(false);
    expect(ui.get('#music-volume-up').disabled).toBe(false);
  });
  it('keeps the unverified preset acknowledgement off the compact music view', () => {
    const data = ui.payload();
    data.state.music.commands = [
      {
        id: 'preset-report',
        target: 'music.room',
        issuedAt: data.generatedAt,
        status: 'unconfirmed',
        requested: { property: 'preset', value: 1 },
        recovery: { stage: 'stopped', stopReason: 'non_retryable' },
      },
    ];
    ui.render(data);
    expect(ui.get('#music-command-state').textContent).toContain(
      'vald preset kan inte verifieras',
    );
    expect(ui.get('#music-command-state').dataset['notice']).toBe('false');
  });
  it('keeps the action DOM stable during pending requests so keyboard focus is retained', async () => {
    const button = actions(ui.get('#context-actions'))[0]!;
    const release = ui.holdPost();
    button.click();
    await settle();
    expect(actions(ui.get('#context-actions'))[0]).toBe(button);
    expect(button.disabled).toBe(true);
    release();
    await settle();
    expect(actions(ui.get('#context-actions'))[0]).toBe(button);
    expect(button.disabled).toBe(false);
  });
  it('pages a larger configured scene set and keeps every scene reachable without primary scrolling', () => {
    const data = ui.payload();
    data.scenes.push(
      ...Array.from({ length: 7 }, (_, index) => ({
        id: `scene.custom${index}`,
        name: `Eget ljus ${index}`,
      })),
    );
    ui.render(data);
    expect(ui.get('#scene-pagination').hidden).toBe(false);
    expect(ui.get('#scene-grid').children).toHaveLength(6);
    expect(ui.get('#scene-page-label').textContent).toBe('1 / 2');
    ui.get('#scene-next').click();
    expect(ui.get('#scene-grid').children).toHaveLength(5);
    expect(ui.get('#scene-page-label').textContent).toBe('2 / 2');
    ui.get('#scene-previous').click();
    expect(ui.get('#scene-grid').children[0]!.dataset['scene']).toBe(
      'scene.soft_light',
    );
  });
  it('shows failed requests and re-enables retry without claiming a routine is running', async () => {
    ui.failPost(409);
    actions(ui.get('#context-actions'))[0]!.click();
    await settle();
    expect(ui.get('#toast').textContent).toContain('Försök igen');
    expect(ui.get('#context-description').textContent).not.toContain('Pågår');
    expect(actions(ui.get('#context-actions'))[0]!.disabled).toBe(false);
  });
});

describe('Hub lighting pictograms', () => {
  it('uses distinct built-in icons with learnable name captions and keeps unknown presets readable', () => {
    const data = ui.payload();
    data.scenes.push(
      { id: 'scene.music', name: 'Musik' },
      { id: 'scene.dynamic', name: 'Dynamisk' },
      { id: 'scene.custom_evening', name: 'Min sena kväll' },
    );
    delete data.routines;
    delete data.intelligence;
    ui.render(data);
    const expected = {
      'scene.all_off': 'power',
      'scene.soft_light': 'moon',
      'scene.everyday_light': 'sun',
      'scene.focus_light': 'desk-lamp',
      'scene.movie_light': 'film',
      'scene.music': 'music',
      'scene.dynamic': 'sparkles',
    };
    for (const button of ui.get('#scene-grid').children) {
      const scene = data.scenes.find(
        (item: { id: string }) => item.id === button.dataset['scene'],
      );
      expect(button.getAttribute('aria-label')).toContain(scene.name);
      expect(button.getAttribute('title')).toContain(scene.name);
      expect(button.querySelector('.scene-name')?.textContent).toBe(scene.name);
      const symbol = button.querySelector('.scene-icon');
      if (button.dataset['scene'] === 'scene.custom_evening') {
        expect(button.dataset['icon']).toBe('false');
        expect(symbol).toBeUndefined();
        expect(button.querySelector('.scene-name')?.textContent).toBe(
          'Min sena kväll',
        );
      } else {
        expect(button.dataset['icon']).toBe('true');
        expect(symbol?.dataset['symbol']).toBe(
          expected[button.dataset['scene'] as keyof typeof expected],
        );
        expect(symbol?.getAttribute('aria-hidden')).toBe('true');
        expect(symbol?.innerHTML).toContain('<svg viewBox="0 0 24 24"');
      }
    }
    expect(new Set(Object.values(expected)).size).toBe(7);
    expect(ui.calls).toEqual([]);
  });

  it('keeps icon button and focus stable when a preset is renamed without inserting the name in SVG', () => {
    const button = ui
      .get('#scene-grid')
      .children.find((item) => item.dataset['scene'] === 'scene.soft_light')!;
    const symbol = button.querySelector('.scene-icon')!;
    const data = ui.payload();
    data.scenes.find(
      (item: { id: string }) => item.id === 'scene.soft_light',
    ).name = '<script>kväll</script>';
    ui.render(data);
    expect(ui.get('#scene-grid').children).toContain(button);
    expect(button.querySelector('.scene-icon')).toBe(symbol);
    expect(button.getAttribute('aria-label')).toContain(
      '<script>kväll</script>',
    );
    expect(symbol.innerHTML).not.toContain('script');
  });

  it('accepts taps on the SVG wrapper, reflects pending state, and never claims a request is confirmed', async () => {
    const button = ui
      .get('#scene-grid')
      .children.find(
        (item) => item.dataset['scene'] === 'scene.everyday_light',
      )!;
    const release = ui.holdPost();
    button.querySelector('.scene-icon')!.click();
    await settle();
    expect(ui.calls).toEqual([
      {
        url: '/k/mock-only/display-api/scene',
        body: { sceneId: 'scene.everyday_light' },
      },
    ]);
    expect(button.dataset['state']).toBe('pending');
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-label')).toContain('Skickar');
    expect(button.disabled).toBe(true);
    button.querySelector('.scene-icon')!.click();
    await settle();
    expect(ui.calls).toHaveLength(1);
    release();
    await settle();
    expect(button.dataset['state']).toBe('idle');
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('distinguishes selected intent, device confirmation, waiting and offline states accessibly', async () => {
    const data = ui.payload();
    const button = ui
      .get('#scene-grid')
      .children.find((item) => item.dataset['scene'] === 'scene.soft_light')!;
    expect(button.dataset['state']).toBe('selected');
    data.state.lighting.sceneRevision = 2;
    data.state.commands = [{ revision: 2, status: 'pending' }];
    ui.render(data);
    expect(button.dataset['state']).toBe('awaiting');
    expect(button.getAttribute('aria-label')).toContain('väntar på lampor');
    data.state.commands = [];
    data.state.lighting.devices = {
      lamp: {
        availability: 'available',
        effectiveDesired: { power: true },
        observed: { power: true },
      },
    };
    ui.render(data);
    expect(button.dataset['state']).toBe('confirmed');
    expect(button.getAttribute('aria-label')).toContain('Bekräftat');
    await loseLugn(ui);
    expect(button.dataset['state']).toBe('offline');
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-label')).toContain('Frånkopplad');
    expect(button.getAttribute('aria-label')).not.toContain('Bekräftat');
  });

  it('applies a command response snapshot directly without a second GET /display-api/state', async () => {
    const button = ui
      .get('#scene-grid')
      .children.find(
        (item) => item.dataset['scene'] === 'scene.everyday_light',
      )!;
    const next = ui.payload();
    next.state.revision += 1;
    next.deliveryRevision += 1;
    next.state.lighting.currentScene = 'scene.everyday_light';
    next.state.lighting.sceneRevision = 4;
    next.state.commands = [{ revision: 4, status: 'pending' }];
    ui.setPostResponse({ sceneRevision: 4, snapshot: next });
    const getsBefore = ui.stateGets();
    button.click();
    await settle();
    expect(ui.stateGets()).toBe(getsBefore);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.dataset['state']).toBe('awaiting');
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-label')).toContain('väntar på lampor');
    expect(button.getAttribute('aria-label')).not.toContain('Bekräftat');
  });
});

function withBedtime() {
  const data = ui.payload();
  data.routines.generation = '22222222-2222-4222-8222-222222222222';
  data.routines.bedtime = {
    nightRoutineId: 'night',
    morningRoutineId: 'morning',
    nightAvailable: true,
    morningAvailable: true,
    musicAvailable: true,
    plan: null,
    ready: null,
    skippedTargets: [],
  };
  ui.render(data);
  return data;
}
function submitBedtime() {
  ui.get('#bedtime-form').listeners.get('submit')?.({
    preventDefault: vi.fn(),
  });
}
function selectMode(mode: 'auto' | 'button' | 'none') {
  for (const value of ['auto', 'button', 'none'])
    ui.get(`#bedtime-mode-${value}`).checked = mode === value;
  ui.get(`#bedtime-mode-${mode}`).listeners.get('change')?.();
}

describe('Hub bedtime and morning flow (simulated DOM and network)', () => {
  it('opens the running routine directly when its shortcut is obscured by music or camera', () => {
    const data = withBedtime();
    data.routines.runs = [
      { routineId: 'night', status: 'running', stepIndex: 0 },
    ];
    data.state.music.devices['music.room'].observed.playback = 'playing';
    ui.render(data);
    ui.get('#context-details-button').click();
    const visible = ui
      .get('#context-list')
      .children.filter((item) => !item.hidden);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.querySelector('.context-item-title')?.textContent).toBe(
      'Kvällsrutin',
    );
    expect(
      actions(visible[0]!).some(
        (button) => button.dataset['action'] === 'cancel' && !button.disabled,
      ),
    ).toBe(true);
  });

  it('shows the owned one-off morning state instead of disabled generic templates', () => {
    const data = withBedtime();
    const [templateNight, templateMorning] = data.routines.definitions;
    const morning = {
      ...templateMorning,
      id: 'bedtime-morning',
      enabled: true,
      schedule: null,
      bedtime: {
        owner: 'bedtime',
        role: 'morning',
        plan: {
          at: data.generatedAt + 8 * 3600000,
          time: '07:45',
          mode: 'button',
          music: true,
        },
      },
    };
    const savedPlan = structuredClone(morning.bedtime.plan);
    const night = {
      ...templateNight,
      id: 'bedtime-night',
      enabled: true,
      schedule: null,
      bedtime: { owner: 'bedtime', role: 'night', plan: null },
    };
    data.routines.definitions = [
      { ...templateNight, id: 'good-night', enabled: false, schedule: null },
      {
        ...templateMorning,
        id: 'good-morning',
        enabled: false,
        schedule: null,
      },
      night,
      morning,
    ];
    data.routines.bedtime.nightRoutineId = 'bedtime-night';
    data.routines.bedtime.morningRoutineId = 'bedtime-morning';
    data.routines.definitions.push({
      id: 'stretch',
      name: 'Stretch',
      kind: 'custom',
      enabled: true,
      schedule: null,
      steps: [{ type: 'scene', sceneId: 'scene.soft_light' }],
    });
    data.routines.bedtime.plan = { ...savedPlan };
    ui.render(data);
    ui.get('#context-details-button').click();

    const summaries = () =>
      ui.get('#context-list').children.map((item) => ({
        title: item.children[0]?.textContent,
        description: item.children[1]?.textContent,
      }));
    expect(summaries()).toContainEqual({
      title: 'Morgonplan',
      description: expect.stringContaining('Planerad'),
    });
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('07:45 · Knapp + musik');
    expect(
      summaries().filter((item) => item.title === 'God morgon'),
    ).toHaveLength(0);
    expect(
      summaries().filter((item) => item.title === 'God natt'),
    ).toHaveLength(0);
    expect(summaries().some((item) => item.title === 'Stretch')).toBe(true);

    data.routines.bedtime.plan = {
      ...data.routines.bedtime.plan,
      mode: 'auto',
      music: false,
    };
    ui.render(data);
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('07:45 · Ljus');
    data.routines.bedtime.plan = { ...morning.bedtime.plan };

    const readyAt = data.generatedAt + 10 * 3600000;
    data.routines.bedtime.plan = null;
    data.routines.bedtime.ready = { until: readyAt, music: true };
    morning.bedtime.plan.at = data.generatedAt - 30 * 60000;
    ui.render(data);
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('Redo · knapp');
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('07:45 + musik');
    expect(
      actions(ui.get('#context-list')).some(
        (button) => button.dataset['action'] === 'snooze',
      ),
    ).toBe(true);

    data.routines.bedtime.ready = null;
    data.routines.next = [
      { routineId: 'bedtime-morning', at: data.generatedAt + 20 * 60000 },
    ];
    ui.render(data);
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('Uppskjuten till');

    data.routines.next = [];
    morning.bedtime.plan = null;
    ui.render(data);
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('Ingen morgon planerad');

    data.routines.runs = [
      {
        routineId: 'bedtime-morning',
        status: 'failed',
        stepIndex: 1,
        reason: 'bedtime_lights_unavailable',
        warnings: ['light.hall skipped'],
      },
    ];
    ui.render(data);
    const historyDescription = summaries().find(
      (item) => item.title === 'Morgonplan',
    )?.description;
    expect(historyDescription).toContain('Ingen morgon planerad');
    expect(historyDescription).toContain('Senast misslyckades');
    expect(historyDescription).toContain('bedtime_lights_unavailable');
    expect(historyDescription).toContain('light.hall skipped');

    morning.bedtime.plan = { ...savedPlan };
    data.routines.bedtime.plan = {
      ...savedPlan,
      at: data.generatedAt + 8 * 3600000,
    };
    ui.render(data);
    const plannedDescription =
      summaries().find((item) => item.title === 'Morgonplan')?.description ??
      '';
    expect(plannedDescription.indexOf('Planerad')).toBeLessThan(
      plannedDescription.indexOf('Senast misslyckades'),
    );

    data.routines.runs = [
      { routineId: 'bedtime-morning', status: 'running', stepIndex: 0 },
    ];
    ui.render(data);
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('Pågår');
    runInContext("setConnection('offline', 'test offline')", ui.context);
    expect(
      summaries().find((item) => item.title === 'Morgonplan')?.description,
    ).toContain('Frånkopplad');
    runInContext("setConnection('connected', 'test connected')", ui.context);
    data.routines.runs = [
      { routineId: 'bedtime-night', status: 'running', stepIndex: 1 },
    ];
    ui.render(data);
    expect(summaries().some((item) => item.title === 'Kvällsrutin')).toBe(true);
  });

  it('opens one purposeful popup with silent defaults and cancels without writes', () => {
    withBedtime();
    expect(ui.calls).toEqual([]);
    expect(ui.get('#bedtime-night').hidden).toBe(false);
    expect(ui.get('#context-strip').hidden).toBe(true);
    ui.get('#bedtime-night').click();
    expect(ui.get('#bedtime-dialog').hidden).toBe(false);
    expect(ui.get('#bedtime-heading').textContent).toBe('När vill du vakna?');
    expect(ui.get('#bedtime-time').value).toBe('07:30');
    expect(ui.get('#bedtime-mode-auto').checked).toBe(true);
    expect(ui.get('#bedtime-music').checked).toBe(false);
    expect(ui.get('#bedtime-summary').textContent).toContain(
      '07:30 börjar ljuset',
    );
    expect(ui.get('#bedtime-summary').textContent).toContain(
      '20 minuter till 40 %. Ingen musik.',
    );
    ui.get('#bedtime-cancel').click();
    expect(ui.get('#bedtime-dialog').hidden).toBe(true);
    expect(ui.get('#bedtime-night').focus).toHaveBeenCalled();
    ui.get('#bedtime-night').click();
    ui.documentListeners.get('keydown')?.({ key: 'Escape' });
    expect(ui.get('#bedtime-dialog').hidden).toBe(true);
    expect(ui.calls).toEqual([]);
  });

  it('retains the mounted form, input focus, draft time and music selection across SSE updates', async () => {
    const data = withBedtime();
    ui.get('#bedtime-night').click();
    const time = ui.get('#bedtime-time');
    const form = ui.get('#bedtime-form');
    time.value = '08:15';
    time.listeners.get('input')?.();
    selectMode('button');
    ui.get('#bedtime-music').checked = true;
    ui.get('#bedtime-music').listeners.get('change')?.();
    runInContext('document.activeElement = refs.bedtimeTime', ui.context);
    ui.streams[0]!.emit({ ...data, deliveryRevision: 2 });
    await settle();
    expect(ui.get('#bedtime-time')).toBe(time);
    expect(ui.get('#bedtime-form')).toBe(form);
    expect(runInContext('document.activeElement', ui.context)).toBe(time);
    expect(time.value).toBe('08:15');
    expect(ui.get('#bedtime-mode-button').checked).toBe(true);
    expect(ui.get('#bedtime-music').checked).toBe(true);
    expect(ui.get('#bedtime-summary').textContent).toContain(
      '08:15 visas God morgon i en timme',
    );
    expect(ui.calls).toEqual([]);
  });

  it('guards duplicate submissions and confirms only after the server acknowledges the saved plan', async () => {
    const data = withBedtime();
    ui.get('#bedtime-night').click();
    ui.get('#bedtime-time-0700').click();
    const release = ui.holdPost();
    submitBedtime();
    submitBedtime();
    await settle();
    expect(ui.calls).toEqual([
      {
        url: '/k/mock-only/display-api/bedtime',
        body: {
          action: 'start',
          wakeTime: '07:00',
          mode: 'auto',
          music: false,
          expectedGeneration: data.routines.generation,
          requestId: expect.stringMatching(
            /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
          ),
        },
      },
    ]);
    expect(ui.get('#bedtime-confirm').disabled).toBe(true);
    expect(ui.get('#bedtime-dialog').hidden).toBe(false);
    expect(ui.get('#toast').textContent).not.toContain('sparat');
    expect(ui.get('#bedtime-plan').hidden).toBe(true);
    ui.get('#bedtime-cancel').click();
    ui.documentListeners.get('keydown')?.({ key: 'Escape' });
    expect(ui.get('#bedtime-dialog').hidden).toBe(false);
    data.routines.bedtime.plan = {
      at: data.generatedAt + 36000000,
      time: '07:00',
      mode: 'auto',
      music: false,
    };
    release();
    await settle();
    expect(ui.get('#bedtime-dialog').hidden).toBe(true);
    expect(ui.get('#bedtime-plan').hidden).toBe(false);
    expect(ui.get('#bedtime-edit').textContent).toBe('07:00 · Ljus');
    expect(ui.get('#toast').textContent).toContain('sparat');
    expect(ui.calls).toHaveLength(1);
  });

  it('keeps validation errors and user choices in the popup, then sends music only after explicit selection', async () => {
    withBedtime();
    ui.get('#bedtime-night').click();
    ui.get('#bedtime-time').value = '';
    ui.get('#bedtime-time').listeners.get('input')?.();
    submitBedtime();
    expect(ui.calls).toHaveLength(0);
    expect(ui.get('#bedtime-confirm').disabled).toBe(true);
    ui.get('#bedtime-time-0800').click();
    ui.get('#bedtime-music').checked = true;
    ui.get('#bedtime-music').listeners.get('change')?.();
    ui.failPost(422);
    submitBedtime();
    await settle();
    expect(ui.get('#bedtime-dialog').hidden).toBe(false);
    expect(ui.get('#bedtime-error').hidden).toBe(false);
    expect(ui.get('#bedtime-error').textContent).toContain(
      'Kontrollera väcktiden',
    );
    expect(ui.get('#bedtime-time').value).toBe('08:00');
    expect(ui.get('#bedtime-music').checked).toBe(true);
    expect(ui.get('#bedtime-confirm').disabled).toBe(false);
    expect(ui.get('#toast').textContent).not.toContain('sparat');
    ui.failPost(200);
    submitBedtime();
    await settle();
    expect(ui.calls.at(-1)?.body).toMatchObject({
      action: 'start',
      wakeTime: '08:00',
      music: true,
    });
  });

  it('supports no morning without transmitting an invalid unused time or music', async () => {
    withBedtime();
    ui.get('#bedtime-night').click();
    ui.get('#bedtime-time').value = '';
    ui.get('#bedtime-music').checked = true;
    selectMode('none');
    expect(ui.get('#bedtime-time').disabled).toBe(true);
    expect(ui.get('#bedtime-music').disabled).toBe(true);
    expect(ui.get('#bedtime-confirm').disabled).toBe(false);
    submitBedtime();
    await settle();
    expect(ui.calls[0]?.body).toMatchObject({
      action: 'start',
      mode: 'none',
      wakeTime: '07:30',
      music: false,
    });
  });

  it('edits or clears the compact plan without starting the night, and preserves the opened generation on conflict', async () => {
    const data = withBedtime();
    data.routines.bedtime.plan = {
      at: data.generatedAt + 36000000,
      time: '08:00',
      mode: 'button',
      music: true,
    };
    ui.render(data);
    ui.get('#bedtime-edit').click();
    expect(ui.get('#bedtime-time').value).toBe('08:00');
    expect(ui.get('#bedtime-mode-button').checked).toBe(true);
    expect(ui.get('#bedtime-music').checked).toBe(true);
    const oldGeneration = data.routines.generation;
    data.routines.generation = '33333333-3333-4333-8333-333333333333';
    ui.render(data);
    ui.failPost(409);
    submitBedtime();
    await settle();
    expect(ui.calls[0]?.body).toMatchObject({
      action: 'plan',
      expectedGeneration: oldGeneration,
    });
    expect(ui.get('#bedtime-error').textContent).toContain(
      'Planen har ändrats',
    );
    expect(ui.get('#bedtime-time').value).toBe('08:00');
    ui.get('#bedtime-close').click();
    ui.failPost(200);
    ui.get('#bedtime-clear').click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({
      action: 'clear',
      expectedGeneration: data.routines.generation,
      requestId: expect.any(String),
    });
  });

  it.each(['05:30', '07:30'])(
    'honors the exact ready window at %s and saved music opt-in without extending it through normal morning hours',
    async (time) => {
      const data = withBedtime();
      data.generatedAt = Date.parse(`2026-10-23T${time}:00+02:00`);
      const at = data.generatedAt - 30 * 60000;
      data.routines.definitions.find(
        (definition: { id: string }) => definition.id === 'morning',
      ).bedtime = {
        owner: 'bedtime',
        role: 'morning',
        plan: { at, time: '07:00', mode: 'button', music: true },
      };
      data.routines.bedtime.ready = { until: at + 3600000, music: true };
      ui.render(data);
      expect(ui.get('#bedtime-morning').hidden).toBe(false);
      ui.get('#bedtime-edit').click();
      expect(ui.get('#bedtime-time').value).toBe('07:00');
      expect(ui.get('#bedtime-music').checked).toBe(true);
      ui.get('#bedtime-close').click();
      ui.get('#bedtime-morning').click();
      await settle();
      expect(ui.calls.at(-1)?.body).toMatchObject({
        action: 'morning',
        music: true,
        expectedGeneration: data.routines.generation,
      });
      data.generatedAt = at + 3600000;
      data.routines.bedtime.ready = null;
      ui.render(data);
      expect(ui.get('#bedtime-morning').hidden).toBe(true);
      ui.get('#context-details-button').click();
      expect(
        actions(ui.get('#context-list')).some(
          (button) => button.textContent === 'God morgon' && !button.disabled,
        ),
      ).toBe(true);
    },
  );

  it('bounds a missing bedtime ACK without retrying or discarding the form', async () => {
    withBedtime();
    ui.get('#bedtime-night').click();
    ui.get('#bedtime-time-0800').click();
    const release = ui.holdPost();
    submitBedtime();
    await vi.advanceTimersByTimeAsync(8001);
    await settle();
    expect(ui.calls).toHaveLength(1);
    expect(ui.get('#bedtime-dialog').hidden).toBe(false);
    expect(ui.get('#bedtime-time').value).toBe('08:00');
    expect(ui.get('#bedtime-error').textContent).toContain('Kvittens saknas');
    expect(ui.get('#bedtime-confirm').disabled).toBe(false);
    expect(ui.get('#toast').textContent).not.toContain('sparat');
    release();
    await settle();
    expect(ui.calls).toHaveLength(1);
  });

  it('lets a selected music option be removed when the player goes offline', () => {
    const data = withBedtime();
    ui.get('#bedtime-night').click();
    ui.get('#bedtime-music').checked = true;
    data.routines.bedtime.musicAvailable = false;
    ui.render(data);
    expect(ui.get('#bedtime-music').checked).toBe(true);
    expect(ui.get('#bedtime-music').disabled).toBe(false);
    expect(ui.get('#bedtime-confirm').disabled).toBe(true);
    expect(ui.get('#bedtime-summary').textContent).toContain('Avmarkera musik');
    ui.get('#bedtime-music').checked = false;
    ui.get('#bedtime-music').listeners.get('change')?.();
    expect(ui.get('#bedtime-confirm').disabled).toBe(false);
    expect(ui.calls).toEqual([]);
  });

  it('offers normal manual mornings silently even without an enabled morning definition', async () => {
    const data = withBedtime();
    data.generatedAt = Date.parse('2026-10-23T06:30:00+02:00');
    data.routines.definitions = [];
    ui.render(data);
    expect(ui.get('#bedtime-morning').hidden).toBe(false);
    ui.get('#bedtime-morning').click();
    await settle();
    expect(ui.calls.at(-1)?.body).toMatchObject({
      action: 'morning',
      music: false,
    });
    data.generatedAt = Date.parse('2026-10-23T11:00:00+02:00');
    ui.render(data);
    expect(ui.get('#bedtime-morning').hidden).toBe(true);
  });

  it('keeps all manual routine actions available outside the dock hours and leaves light presets reachable', () => {
    const data = withBedtime();
    data.generatedAt = Date.parse('2026-10-23T14:00:00+02:00');
    ui.render(data);
    expect(ui.get('#bedtime-night').hidden).toBe(true);
    expect(ui.get('#bedtime-morning').hidden).toBe(true);
    expect(ui.get('#scene-grid').hidden).toBe(false);
    ui.get('#context-details-button').click();
    const controls = actions(ui.get('#context-list'));
    expect(
      controls
        .filter((button) => button.dataset['bedtimeAction'])
        .map((button) => button.textContent),
    ).toEqual(['Godnatt', 'God morgon', 'Planera morgonen']);
    controls.find((button) => button.textContent === 'Godnatt')!.click();
    expect(ui.get('#bedtime-dialog').hidden).toBe(false);
    expect(ui.calls).toEqual([]);
  });

  it('disables unavailable/offline actions while preserving the draft and permits safe cancel and snooze for a reported run', async () => {
    const data = withBedtime();
    ui.get('#bedtime-night').click();
    ui.get('#bedtime-time').value = '09:15';
    await loseLugn(ui);
    expect(ui.get('#bedtime-confirm').disabled).toBe(true);
    expect(ui.get('#bedtime-night').disabled).toBe(true);
    expect(ui.get('#scene-off').disabled).toBe(true);
    submitBedtime();
    expect(ui.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    ui.setOffline(false);
    ui.streams.at(-1)!.emit({ ...data, deliveryRevision: 2 });
    await settle();
    expect(ui.get('#bedtime-time').value).toBe('09:15');
    expect(ui.get('#bedtime-confirm').disabled).toBe(false);
    ui.get('#bedtime-close').click();
    data.routines.runs = [
      { routineId: 'morning', status: 'running', stepIndex: 0 },
    ];
    ui.render(data);
    expect(ui.get('#bedtime-night').disabled).toBe(true);
    actions(ui.get('#context-actions'))
      .find((button) => button.dataset['action'] === 'snooze')!
      .click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({
      id: 'morning',
      action: 'snooze',
      minutes: 10,
      requestId: expect.any(String),
    });
    actions(ui.get('#context-actions'))
      .find((button) => button.dataset['action'] === 'cancel')!
      .click();
    await settle();
    expect(ui.calls.at(-1)?.body).toMatchObject({
      id: 'morning',
      action: 'cancel',
      requestId: expect.any(String),
    });
    data.routines.bedtime.nightAvailable = false;
    data.routines.bedtime.morningAvailable = false;
    data.routines.bedtime.musicAvailable = false;
    data.routines.bedtime.skippedTargets = ['lighting.one'];
    data.routines.runs = [];
    ui.render(data);
    expect(ui.get('#bedtime-night').disabled).toBe(true);
    expect(ui.get('#bedtime-morning').disabled).toBe(true);
    expect(ui.get('#bedtime-status').textContent).toContain(
      '1 lampa saknar status',
    );
  });

  it('keeps Desk suggestions discreet and actionable alongside the unchanged preset controls', async () => {
    const data = withBedtime();
    data.role = 'desk';
    ui.render(data);
    expect(ui.get('#bedtime-dock').hidden).toBe(true);
    expect(ui.get('#scene-grid').hidden).toBe(false);
    expect(ui.get('#scene-grid').children).toHaveLength(4);
    expect(ui.get('#scene-off').hidden).toBe(false);
    actions(ui.get('#context-actions'))[0]!.click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({ id: 'focus', action: 'accept' });
    expect(ui.calls.every((call) => !call.url.includes('settings'))).toBe(true);
  });
});

describe('Opus Hub presentation with real display handlers', () => {
  it('marks only the actual Spotify source for the Spotify icon', () => {
    const data = ui.payload();
    const player = data.state.music.devices['music.room'];
    player.observed.source = 'Spotify';
    ui.render(data);
    expect(ui.get('#music-source').dataset['spotify']).toBe('true');
    player.observed.source = 'Optical In';
    ui.render(data);
    expect(ui.get('#music-source').dataset['spotify']).toBe('false');
  });

  it('lets cover art reach the Bed overlay and keeps routine volume text off screen', () => {
    const css = readFileSync(
      new URL('../src/ui/display.css', import.meta.url),
      'utf8',
    );
    expect(css).not.toMatch(/data-role='bed'\]::after/);
    expect(css).toMatch(
      /\.screen \.music-section \.volume-policy-head \{\s*display: none;/,
    );
  });

  it('sizes the light grid for its real scene count and only reserves a pagination row when paged', () => {
    const data = ui.payload();
    const grid = ui.get('#scene-grid');
    ui.render(data);
    expect(grid.dataset['paged']).toBe('false');
    expect(grid.dataset['count']).toBe(String(grid.children.length));
    data.scenes.push(
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `scene.extra${index}`,
        name: `Extra ${index}`,
      })),
    );
    ui.render(data);
    expect(grid.dataset['paged']).toBe('true');
    expect(grid.dataset['count']).toBe('6');
    expect(ui.get('#scene-pagination').hidden).toBe(false);
  });

  it('expands lighting when the sleeve is gone and waits for a held touch', async () => {
    const data = ui.payload();
    const root = ui.get('#app-root');
    const grid = ui.get('#scene-grid');
    root.append(grid);
    expect(root.dataset['lightingExpanded']).toBe('false');
    ui.documentListeners.get('pointerdown')?.({
      target: grid.children[0]!,
      pointerId: 9,
    });
    data.state.music.devices['music.room'].observed.playback = 'paused';
    ui.render(data);
    expect(root.dataset['lightingExpanded']).toBe('false');
    ui.documentListeners.get('pointerup')?.({
      target: grid.children[0]!,
      pointerId: 9,
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(root.dataset['lightingExpanded']).toBe('true');
    ui.get('#music-menu').click();
    expect(root.dataset['lightingExpanded']).toBe('false');
  });

  it('shows the sleeve only for trusted playing, keeping source choices and a permanent restart entry', async () => {
    const data = ui.payload();
    const player = data.state.music.devices['music.room'];
    const root = ui.get('#app-root');
    expect(root.dataset['musicVisible']).toBe('true');
    expect(ui.get('#music-playback').dataset['icon']).toBe('pause');
    player.observed.playback = 'paused';
    ui.render();
    expect(root.dataset['musicVisible']).toBe('true');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(root.dataset['musicVisible']).toBe('false');
    expect(ui.get('#music-playback').hidden).toBe(true);
    ui.get('#music-menu').click();
    expect(root.dataset['musicVisible']).toBe('true');
    expect(ui.get('#music-playback').dataset['icon']).toBe('play');
    expect(ui.get('#music-playback-label').textContent).toBe('Spela');
    ui.get('#music-playback').click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({
      target: 'music.room',
      request: { property: 'playback', value: 'playing' },
    });
    ui.get('#music-menu').click();
    for (const playback of ['off', 'idle', 'unknown']) {
      player.observed.playback = playback;
      ui.render();
      expect(root.dataset['musicVisible']).toBe('false');
      expect(
        ui.get('#music-presets').children.map((item) => item.disabled),
      ).toEqual([false, false]);
    }
    player.observed.playback = 'playing';
    data.musicObservationConnected = false;
    ui.render();
    expect(root.dataset['musicVisible']).toBe('false');
    expect(ui.get('#music-menu').textContent).toContain('okänd');
  });

  it.each(['Spotify', 'Optical In'])(
    'keeps the %s panel for two minutes after pause',
    async (source) => {
      const data = ui.payload();
      const player = data.state.music.devices['music.room'];
      player.observed.source = source;
      player.observed.playback = 'playing';
      player.observed.title = 'Last song';
      ui.render(data);
      player.observed.playback = 'paused';
      player.observed.title = null;
      ui.render(data);
      expect(ui.get('#music-title').textContent).toBe('Last song');
      await vi.advanceTimersByTimeAsync(119_999);
      ui.render(data);
      expect(ui.get('#app-root').dataset['musicVisible']).toBe('true');
      await vi.advanceTimersByTimeAsync(1);
      expect(ui.get('#app-root').dataset['musicVisible']).toBe('false');
    },
  );

  it('marks a retained title as last played when the player cleared it on pause', async () => {
    const data = ui.payload();
    const player = data.state.music.devices['music.room'];
    player.observed.source = 'Spotify';
    player.observed.playback = 'playing';
    player.observed.title = 'Song';
    ui.render(data);
    player.observed.playback = 'paused';
    player.observed.title = null;
    ui.render(data);
    expect(ui.get('#music-title').textContent).toBe('Song');
    await vi.advanceTimersByTimeAsync(30_050);
    expect(ui.get('#music-title').textContent).toBe('Senast spelat: Song');
  });

  it('shows just the title for half a minute after pause, then as last played', async () => {
    const data = ui.payload();
    const player = data.state.music.devices['music.room'];
    player.observed.source = 'Spotify';
    player.observed.playback = 'playing';
    player.observed.title = 'Song';
    ui.render(data);
    player.observed.playback = 'paused';
    ui.render(data);
    expect(ui.get('#music-title').textContent).toBe('Song');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ui.get('#music-title').textContent).toBe('Song');
    // Redrawn by itself at half a minute, without a new state.
    await vi.advanceTimersByTimeAsync(51);
    expect(ui.get('#music-title').textContent).toBe('Senast spelat: Song');
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('true');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('false');
  });

  it('clears retained artwork immediately if the source changes during the pause', () => {
    const data = ui.payload();
    const player = data.state.music.devices['music.room'];
    const image = ui.get('#music-artwork-image');
    player.observed.source = 'Spotify';
    player.observed.playback = 'playing';
    ui.render(data);
    image.listeners.get('load')?.();
    player.observed.playback = 'paused';
    data.artwork['music.room'] = { status: 'unavailable', url: null };
    ui.render(data);
    expect(image.hidden).toBe(false);
    player.observed.source = 'Bluetooth';
    ui.render(data);
    expect(image.hidden).toBe(true);
  });

  it('keeps the cover when the music menu is pinned open and clears it when closed', async () => {
    const data = ui.payload();
    const player = data.state.music.devices['music.room'];
    const image = ui.get('#music-artwork-image');
    player.observed.source = 'Spotify';
    player.observed.playback = 'playing';
    ui.render(data);
    image.listeners.get('load')?.();
    ui.get('#music-menu').click();
    player.observed.playback = 'paused';
    data.artwork['music.room'] = { status: 'unavailable', url: null };
    ui.render(data);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('true');
    expect(image.hidden).toBe(false);
    ui.get('#music-menu').click();
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('false');
    expect(image.hidden).toBe(true);
  });

  it.each(['Spotify', 'Optical In'])(
    'keeps the loaded %s cover while the paused panel is visible',
    async (source) => {
      const data = ui.payload();
      const player = data.state.music.devices['music.room'];
      const image = ui.get('#music-artwork-image');
      player.observed.source = source;
      player.observed.playback = 'playing';
      ui.render(data);
      image.listeners.get('load')?.();
      expect(image.hidden).toBe(false);
      player.observed.playback = 'paused';
      data.artwork['music.room'] = { status: 'unavailable', url: null };
      ui.render(data);
      expect(image.hidden).toBe(false);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(image.hidden).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(image.hidden).toBe(true);
    },
  );

  it('does not treat Optical metadata as playback and shows real playing without a made-up title', () => {
    const data = ui.payload();
    const player = data.state.music.devices['music.room'];
    player.observed.source = 'Optical In';
    player.observed.title = null;
    player.observed.artist = null;
    player.observed.playback = 'off';
    ui.render();
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('false');
    player.observed.playback = 'playing';
    ui.render();
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('true');
    expect(ui.get('#music-title').textContent).toBe('Musik spelas');
    expect(ui.get('#music-source').textContent).toBe('Optical In');
  });

  it('retains all-off when music explanations or paged routines replace lighting', () => {
    ui.get('#music-details-button').click();
    expect(ui.get('#scene-off').hidden).toBe(false);
    expect(ui.get('#scene-section').hidden).toBe(false);
    expect(ui.get('#scene-grid').hidden).toBe(true);
    ui.get('#context-details-button').click();
    expect(ui.get('#music-details').hidden).toBe(true);
    expect(ui.get('#context-panel').hidden).toBe(false);
    expect(ui.get('#scene-off').hidden).toBe(false);
    const items = ui.get('#context-list').children;
    const visited = new Set<Element>();
    for (let page = 0; page < items.length; page++) {
      const visible = items.filter((item) => !item.hidden);
      expect(visible).toHaveLength(1);
      visited.add(visible[0]!);
      ui.get('#context-next').click();
    }
    expect(visited.size).toBe(items.length);
    expect(ui.get('#context-next').disabled).toBe(true);
  });

  it('makes the observed count the only correction action and keeps unknown presence visible', async () => {
    expect(ui.get('#room-presence').textContent).toBe('2 personer');
    expect(ui.get('#presence-count-value').textContent).toBe('2');
    ui.get('#presence-count-one').click();
    ui.get('#presence-count-one').click();
    await settle();
    expect(
      ui.calls.filter((call) => call.url.endsWith('presence-count-one')),
    ).toHaveLength(1);
    expect(ui.get('#room-presence').textContent).toBe('2 personer');
    expect(ui.get('#presence-count-label').textContent).toContain(
      'väntar på sensor',
    );
    const data = ui.payload();
    data.presenceCountCorrectionAvailable = false;
    data.state.presence = { state: 'unknown', personCount: null };
    ui.render();
    expect(ui.get('#room-presence').textContent).toBe('Närvaro okänd');
    expect(ui.get('#presence-count-value').textContent).toBe('?');
    expect(ui.get('#presence-count-one').hidden).toBe(false);
    expect(ui.get('#presence-count-one').disabled).toBe(true);
    expect(ui.get('#presence-count-label').textContent).toBe('');
  });

  it('keeps the playback action fixed from pointer-down through a changing observation', async () => {
    const button = ui.get('#music-playback');
    ui.get('#app-root').append(button);
    ui.documentListeners.get('pointerdown')?.({ target: button, pointerId: 1 });
    ui.payload().state.music.devices['music.room'].observed.playback = 'paused';
    ui.render();
    expect(ui.get('#music-playback-label').textContent).toBe('Pausa');
    ui.documentListeners.get('pointerup')?.({ target: button, pointerId: 1 });
    button.click();
    await settle();
    expect(ui.calls.at(-1)?.body).toEqual({
      target: 'music.room',
      request: { property: 'playback', value: 'paused' },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('true');
    await vi.advanceTimersByTimeAsync(119_999);
    expect(ui.get('#app-root').dataset['musicVisible']).toBe('false');
  });

  it('defers a scene reorder until pointer cancellation and sends no action for cancellation', async () => {
    const grid = ui.get('#scene-grid');
    ui.get('#app-root').append(grid);
    const original = [...grid.children];
    ui.documentListeners.get('pointerdown')?.({
      target: grid.children[0]!,
      pointerId: 2,
    });
    ui.payload().scenes.push({ id: 'scene.extra', name: 'Annat ljus' });
    ui.render();
    expect(grid.children).toEqual(original);
    ui.documentListeners.get('pointercancel')?.({ target: grid, pointerId: 2 });
    await vi.advanceTimersByTimeAsync(1);
    expect(grid.children).toHaveLength(original.length + 1);
    expect(ui.calls).toEqual([]);
  });
});

it('keeps a keyboard playback gesture bound to its original action and clears it after keyup', async () => {
  const button = ui.get('#music-playback');
  ui.documentListeners.get('keydown')?.({ target: button, key: ' ' });
  ui.payload().state.music.devices['music.room'].observed.playback = 'paused';
  ui.render();
  button.click();
  await settle();
  expect(ui.calls.at(-1)?.body).toEqual({
    target: 'music.room',
    request: { property: 'playback', value: 'paused' },
  });
  ui.documentListeners.get('keyup')?.({ target: button, key: ' ' });
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.get('#app-root').dataset['musicVisible']).toBe('true');
  await vi.advanceTimersByTimeAsync(119_999);
  expect(ui.get('#app-root').dataset['musicVisible']).toBe('false');
});

it('updates routine facts and enables a separate Cancel while Start retains keyboard focus', async () => {
  ui.get('#context-details-button').click();
  const item = ui.get('#context-list').children[0]!;
  const buttons = actions(item);
  const start = buttons.find((button) => button.dataset['action'] === 'start')!;
  const cancel = buttons.find(
    (button) => button.dataset['action'] === 'cancel',
  )!;
  expect(cancel.disabled).toBe(true);
  runInContext(
    "document.activeElement = document.querySelector('#context-list').children[0].children[2].children[0]",
    ui.context,
  );
  const data = ui.payload();
  data.routines.runs.push({
    id: 'new-run',
    routineId: data.routines.definitions[0].id,
    status: 'running',
    stepIndex: 0,
    startedAt: data.generatedAt,
    updatedAt: data.generatedAt,
    reason: null,
  });
  ui.render();
  expect(
    actions(item).find((button) => button.dataset['action'] === 'start'),
  ).toBe(start);
  expect(start.textContent).toBe('Starta');
  expect(start.disabled).toBe(true);
  expect(item.querySelector('.context-item-copy')?.textContent).toContain(
    'Pågår',
  );
  expect(cancel.disabled).toBe(false);
  cancel.click();
  await settle();
  expect(ui.calls.at(-1)?.body).toMatchObject({
    id: data.routines.definitions[0].id,
    action: 'cancel',
  });
});
