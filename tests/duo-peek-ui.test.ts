import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(
  new URL('../src/ui/duo-peek.js', import.meta.url),
  'utf8',
);

class Node {
  dataset: Record<string, string> = {};
  hidden = false;
  type = '';
  className = '';
  textContent = '';
  attributes = new Map<string, string>();
  classes = new Set<string>();
  children: Node[] = [];
  parts = new Map<string, Node>();
  listeners = new Map<string, Array<() => void>>();
  classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
  };
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  append(...nodes: Node[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Node[]) {
    this.children = nodes;
  }
  addEventListener(type: string, fn: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  click() {
    for (const fn of this.listeners.get('click') ?? []) fn();
  }
  querySelector(selector: string) {
    let found = this.parts.get(selector);
    if (!found) this.parts.set(selector, (found = new Node()));
    return found;
  }
}

function setup() {
  let now = 1_000_000;
  let timerId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const frames: Array<() => void> = [];
  const listeners: Array<() => void> = [];
  const posts: Array<[string, unknown]> = [];
  const toasts: Array<[string, string]> = [];
  const answer: { duolingo: Record<string, unknown> } = {
    duolingo: { status: 'pending' },
  };
  const root = new Node();
  root.hidden = true;
  const context = createContext({
    BASE_PATH: '/hub/bed/',
    window: {
      setTimeout: (fn: () => void, ms: number) => {
        timers.set(++timerId, { at: now + ms, fn });
        return timerId;
      },
      clearTimeout: (id: number) => timers.delete(id),
      requestAnimationFrame: (fn: () => void) => frames.push(fn),
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'lugn:payload') listeners.push(fn);
      },
    },
    document: {
      getElementById: (id: string) => (id === 'duo-peek' ? root : null),
      createElement: () => new Node(),
      createElementNS: () => new Node(),
    },
    estimatedServerNow: () => now,
    postJson: async (url: string, body: unknown) => {
      posts.push([url, body]);
      return answer;
    },
    showToast: (message: string, state: string) =>
      toasts.push([message, state]),
  });
  (context as Record<string, unknown>)['globalThis'] = context;
  runInContext(script, context);
  const flushFrames = () => {
    while (frames.length) frames.shift()!();
  };
  return {
    root,
    posts,
    toasts,
    answer,
    title: () => root.querySelector('.dp-title').textContent,
    line: () => root.querySelector('.dp-line').textContent,
    buttons: () => root.querySelector('.dp-actions').children,
    payload(value: unknown) {
      (context as Record<string, unknown>)['latestPayload'] = value;
      for (const fn of listeners) fn();
      flushFrames();
    },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers])
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      flushFrames();
    },
    settle: async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      flushFrames();
    },
  };
}

const nudge = (id: number, extra: object = {}) => ({
  duolingo: {
    nudge: {
      id,
      stage: 4,
      title: 'Duo är arg',
      message: 'Lamporna lyder mig nu.',
      startedAt: 1_000_000,
      until: 1_020_000,
      test: false,
      ...extra,
    },
  },
});

describe('duo-peek.js', () => {
  it('peeks in with his words over the page, then slips away', () => {
    const t = setup();
    t.payload({ duolingo: { nudge: null } });
    expect(t.root.hidden).toBe(true);
    t.payload(nudge(1));
    expect(t.root.hidden).toBe(false);
    expect(t.root.classes.has('dp-in')).toBe(true);
    expect(t.root.dataset['stage']).toBe('4');
    expect(t.title()).toBe('Duo är arg');
    expect(t.line()).toBe('Lamporna lyder mig nu.');
    expect(t.buttons().map((button) => button.textContent)).toEqual([
      'Klart!',
      'Inte ikväll',
    ]);
    // His time is up even if no payload says so.
    t.advance(20_100);
    expect(t.root.classes.has('dp-in')).toBe(false);
    t.advance(700);
    expect(t.root.hidden).toBe(true);
    // The same nudge does not come back; the next one does.
    t.payload(nudge(1, { until: 1_100_000 }));
    expect(t.root.hidden).toBe(true);
    t.payload(nudge(2, { until: 1_100_000, stage: 5 }));
    expect(t.root.hidden).toBe(false);
    expect(t.root.dataset['stage']).toBe('5');
  });

  it('leaves as soon as the nudge is gone', () => {
    const t = setup();
    t.payload(nudge(1));
    t.payload({ duolingo: { nudge: null } });
    expect(t.root.classes.has('dp-in')).toBe(false);
  });

  it('answers Lugn: "Klart!" asks, "Inte ikväll" sends him away', async () => {
    const t = setup();
    t.payload(nudge(1));
    t.buttons()[0]!.click();
    await t.settle();
    expect(t.posts).toEqual([
      ['/hub/bed/display-api/duolingo', { action: 'check' }],
    ]);
    expect(t.toasts).toEqual([['Duo ser ingen lektion idag än.', 'pending']]);
    expect(t.root.classes.has('dp-in')).toBe(true);
    t.buttons()[1]!.click();
    await t.settle();
    expect(t.posts.at(-1)).toEqual([
      '/hub/bed/display-api/duolingo',
      { action: 'dismiss' },
    ]);
    expect(t.root.classes.has('dp-in')).toBe(false);
  });

  it('offers only "Stäng" during a test', async () => {
    const t = setup();
    t.payload(nudge(3, { test: true }));
    expect(t.buttons().map((button) => button.textContent)).toEqual(['Stäng']);
    t.buttons()[0]!.click();
    await t.settle();
    expect(t.posts).toEqual([
      ['/hub/bed/display-api/duolingo', { action: 'stop' }],
    ]);
  });
});
