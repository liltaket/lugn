import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(
  new URL('../src/ui/duo-peek.js', import.meta.url),
  'utf8',
);

type Rect = { left: number; top: number; width: number; height: number };

class Node {
  dataset: Record<string, string> = {};
  rect: Rect | null = null;
  parentElement: Node | null = null;
  siblings: Node[] = [];
  style: Record<string, string> & {
    setProperty?: (name: string, value: string) => void;
    removeProperty?: (name: string) => void;
  } = Object.assign(Object.create(null) as Record<string, string>, {
    setProperty: (name: string, value: string) => {
      this.style[name] = value;
    },
    removeProperty: (name: string) => {
      delete this.style[name];
    },
  });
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
  after(node: Node) {
    this.siblings.push(node);
  }
  before(node: Node) {
    this.siblings.push(node);
  }
  getBoundingClientRect() {
    const rect = this.rect ?? { left: 0, top: 0, width: 0, height: 0 };
    return {
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
    };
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
  const pager = new Node();
  pager.rect = { left: 0, top: 0, width: 1024, height: 600 };
  root.parentElement = pager;
  /** Hem's elements, by selector. */
  const hem = new Map<string, Node>();
  const place = (selector: string, rect: Rect) => {
    const node = new Node();
    node.rect = rect;
    hem.set(`#app-root ${selector}`, node);
  };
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
      querySelector: (selector: string) => hem.get(selector) ?? null,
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
    place,
    meta: () => {
      const node = root.querySelector('.dp-title').siblings[0]!;
      return {
        hidden: node.hidden,
        text: node.children
          .map((child) => child.textContent)
          .filter(Boolean)
          .join(' · '),
      };
    },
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

  it('takes the place of the cover on Hem, down to the title', () => {
    const t = setup();
    t.place('#music-artwork-image', {
      left: 632,
      top: 20,
      width: 372,
      height: 372,
    });
    t.place('#music-now-playing', {
      left: 652,
      top: 379,
      width: 332,
      height: 53,
    });
    t.place('#scene-grid', { left: 20, top: 222, width: 592, height: 282 });
    t.payload(nudge(1));
    expect(t.root.dataset['dock']).toBe('card');
    expect(t.root.style).toMatchObject({
      left: '632px',
      top: '20px',
      width: '372px',
      height: '351px',
      // Clear of the Bed Hub's overlay in the top right corner.
      '--dp-clear': '44px',
    });
  });

  it('takes the place of the clock without a large cover, the corner elsewhere', () => {
    const t = setup();
    t.place('#music-artwork-image', {
      left: 646,
      top: 316,
      width: 72,
      height: 72,
    });
    t.place('#scene-grid', { left: 20, top: 222, width: 592, height: 282 });
    t.payload(nudge(1));
    expect(t.root.style).toMatchObject({
      left: '20px',
      top: '14px',
      width: '592px',
      height: '198px',
      '--dp-clear': '0px',
    });
    // Another page: Hem is off screen, so the corner.
    const other = setup();
    other.place('#scene-grid', {
      left: 1044,
      top: 222,
      width: 592,
      height: 282,
    });
    other.payload(nudge(1));
    expect(other.root.dataset['dock']).toBeUndefined();
    expect(other.root.style['top']).toBeFalsy();
  });

  it('shows the streak, and from stage 3 the time left until midnight', () => {
    const t = setup();
    t.payload({
      duolingo: {
        streak: 312,
        nudge: nudge(1, {
          stage: 5,
          streakEndsAt: 1_000_000 + 23 * 60_000 + 31_000,
        }).duolingo.nudge,
      },
    });
    expect(t.meta()).toEqual({
      hidden: false,
      text: '312 dagar · 23 min 31 s kvar',
    });
    t.advance(1020);
    expect(t.meta().text).toBe('312 dagar · 23 min 30 s kvar');
    const calm = setup();
    calm.payload({
      duolingo: {
        streak: 1,
        nudge: nudge(1, { stage: 1, streakEndsAt: 1_000_000 + 4 * 3_600_000 })
          .duolingo.nudge,
      },
    });
    expect(calm.meta()).toEqual({ hidden: false, text: '1 dag' });
    const angry = setup();
    angry.payload({
      duolingo: {
        nudge: nudge(1, { stage: 4, streakEndsAt: 1_000_000 + 65 * 60_000 })
          .duolingo.nudge,
      },
    });
    expect(angry.meta()).toEqual({ hidden: false, text: '1 h 5 min kvar' });
  });
});
