import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { MusicRequestSchema } from '../src/core/schemas.js';

// The greeting page's music tile: what it shows as playing and what it sends.

const script = readFileSync(
  new URL('../src/ui/greeting-page.js', import.meta.url),
  'utf8',
);

class Node {
  className = '';
  textContent = '';
  disabled = false;
  hidden = false;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: Node[] = [];
  style = { getPropertyValue: () => '', setProperty: () => undefined };
  action?: () => void;
  private clicks: Array<() => void> = [];
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  append(...children: Node[]): void {
    this.children.push(...children);
  }
  replaceChildren(...children: Node[]): void {
    this.children = children;
  }
  replaceWith(): void {}
  addEventListener(type: string, listener: () => void): void {
    if (type === 'click') this.clicks.push(listener);
  }
  click(): void {
    for (const listener of this.clicks) listener();
  }
  find(match: (node: Node) => boolean): Node | undefined {
    if (match(this)) return this;
    for (const child of this.children) {
      const found = child.find(match);
      if (found) return found;
    }
    return undefined;
  }
}

function tile({
  receiver = 'playing',
  computer,
  held = false,
  scenes = [],
  kind,
  weather,
}: {
  receiver?: string;
  computer?: { active: boolean; playback: string };
  held?: boolean;
  scenes?: Array<{ id: string; name: string }>;
  kind?: 'godmorgon' | 'godnatt' | 'hem' | 'natt';
  weather?: { condition: string; temperature: number };
}) {
  vi.useFakeTimers();
  const root = new Node();
  const sent: Array<[string, { request: unknown }]> = [];
  const context = createContext({
    document: {
      querySelector: () => root,
      createElement: () => new Node(),
      createElementNS: () => new Node(),
    },
    window: globalThis,
    Date,
    Intl,
    musicTarget: 'music.room',
    latestPayload: {
      scenes,
      ...(weather ? { weather } : {}),
      state: {
        music: {
          devices: {
            'music.room': {
              availability: 'available',
              observed: { playback: receiver },
            },
          },
          ...(computer ? { computerPlayback: { 'music.room': computer } } : {}),
        },
      },
      musicPlaybackPolicies: {
        'music.room': { manualPause: held ? { createdAt: 1 } : null },
      },
    },
    runCommand: (key: string, body: { request: unknown }) => {
      sent.push([key, body]);
    },
  });
  runInContext(script, context);
  if (kind) runInContext(`lugnGreeting.setScene({ kind: '${kind}' })`, context);
  const named = (label: string) =>
    root.find(
      (node) =>
        node.className === 'gp-tile' &&
        node.children.some((child) => child.textContent === label),
    );
  const weatherPanel = () =>
    root.find((node) => node.className === 'gp-weather');
  const labels = () =>
    root
      .find((node) => node.className === 'gp-tiles')!
      .children.map((tileNode) => tileNode.children[1]!.textContent);
  return { named, sent, root, weatherPanel, labels };
}

afterEach(() => vi.useRealTimers());

const ROOM_SCENES = [
  'scene.all_off',
  'scene.soft_light',
  'scene.movie_light',
  'scene.everyday_light',
  'scene.focus_light',
  'scene.music',
  'scene.dynamic',
].map((id) => ({ id, name: id }));

it.each(['godmorgon', 'hem'] as const)(
  'offers Fokus, Filmkväll and Dynamisk on %s',
  (kind) => {
    const page = tile({ scenes: ROOM_SCENES, kind });
    expect(page.labels()).toEqual([
      'Fokus',
      'Filmkväll',
      'Dynamisk',
      'Pausa musik',
    ]);
    expect(page.named('Mysljus')).toBeUndefined();
    expect(page.named('Vardagsljus')).toBeUndefined();
  },
);

it('runs the scene a tile names', () => {
  const page = tile({ scenes: ROOM_SCENES, kind: 'hem' });
  page.named('Dynamisk')!.click();
  page.named('Filmkväll')!.click();
  page.named('Fokus')!.click();
  expect(page.sent.map(([key]) => key)).toEqual([
    'scene:scene.dynamic',
    'scene:scene.movie_light',
    'scene:scene.focus_light',
  ]);
});

it('leaves out a scene the room does not have', () => {
  const page = tile({
    scenes: ROOM_SCENES.filter((scene) => scene.id !== 'scene.dynamic'),
    kind: 'hem',
  });
  expect(page.named('Dynamisk')).toBeUndefined();
  expect(page.named('Fokus')).toBeDefined();
});

it('keeps Godnatt to switching off, Mysljus and the music', () => {
  const page = tile({ scenes: ROOM_SCENES, kind: 'godnatt' });
  expect(page.labels()).toEqual(['Släck allt', 'Mysljus', 'Pausa musik']);
});

it('shows the weather on Godmorgon but not on Välkommen hem', () => {
  const weather = { condition: 'sunny', temperature: 4 };
  const morning = tile({ scenes: ROOM_SCENES, kind: 'godmorgon', weather });
  expect(morning.weatherPanel()!.hidden).toBe(false);
  expect(morning.root.dataset['weather']).toBe('true');
  const home = tile({ scenes: ROOM_SCENES, kind: 'hem', weather });
  expect(home.weatherPanel()!.hidden).toBe(true);
  expect(home.root.dataset['weather']).toBe('false');
});

it('sends a scene tile press to the server like Hem does', () => {
  const page = tile({ scenes: ROOM_SCENES, kind: 'godmorgon' });
  page.named('Filmkväll')!.click();
  expect(page.sent).toEqual([
    ['scene:scene.movie_light', { sceneId: 'scene.movie_light' }],
  ]);
});

it('sends a Pause the server accepts', () => {
  const page = tile({});
  page.named('Pausa musik')!.click();
  expect(page.sent).toHaveLength(1);
  expect(MusicRequestSchema.parse(page.sent[0]![1].request)).toEqual({
    property: 'playback',
    value: 'paused',
  });
});

it('shows playing computer media although the receiver Pause is still held', () => {
  const page = tile({
    computer: { active: true, playback: 'playing' },
    held: true,
  });
  expect(page.named('Pausa musik')).toBeDefined();
});

it('offers no Pause while the computer media is paused', () => {
  const page = tile({ computer: { active: true, playback: 'paused' } });
  expect(page.named('Pausa musik')).toBeUndefined();
});

it('keeps the held Pause of the receiver itself', () => {
  const page = tile({
    computer: { active: false, playback: 'unknown' },
    held: true,
  });
  expect(page.named('Pausa musik')).toBeUndefined();
});
