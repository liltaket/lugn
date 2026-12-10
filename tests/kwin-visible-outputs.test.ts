import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { ComputerBrowser } from '../src/core/computer.js';
import {
  browserContext,
  DynamicViewingConfigSchema,
  isTiledCinema,
} from '../src/core/dynamic-context.js';

const SCRIPT = readFileSync(
  new URL('../agents/linux/kwin/observe.js', import.meta.url),
  'utf8',
);
const config = DynamicViewingConfigSchema.parse({});
const NOW = 1_000_000_000;

type Frame = { x: number; y: number; width: number; height: number };
const signal = () => ({
  connect: () => undefined,
  disconnect: () => undefined,
});
const outputAt = (x: number): { geometry: Frame } => ({
  geometry: { x, y: 0, width: 1920, height: 1080 },
});
const windowOf = (
  name: string,
  frameGeometry: Frame,
  output: { geometry: Frame },
) => ({
  desktopFileName: name,
  resourceClass: name,
  fullScreen: false,
  normalWindow: true,
  minimized: false,
  desktops: [],
  activities: [],
  frameGeometry,
  output,
  minimizedChanged: signal(),
  frameGeometryChanged: signal(),
  fullScreenChanged: signal(),
  desktopsChanged: signal(),
  desktopFileNameChanged: signal(),
  windowClassChanged: signal(),
});

type Reported = {
  app_id: string;
  active: boolean;
  share_pct: number;
  output?: number;
};

/** Runs the real KWin script over `stack` (bottom first) and returns what it sends. */
function observe(stack: ReturnType<typeof windowOf>[]): Reported[] {
  const calls: unknown[][] = [];
  runInNewContext(`var LUGN_VISIBLE_WINDOWS = true;\n${SCRIPT}`, {
    workspace: {
      activeWindow: stack.at(-1),
      currentDesktop: { id: 'one' },
      windowList: () => stack,
      stackingOrder: stack,
      windowActivated: signal(),
      windowAdded: signal(),
      windowRemoved: signal(),
      stackingOrderChanged: signal(),
      currentDesktopChanged: signal(),
      screensChanged: signal(),
    },
    callDBus: (...args: unknown[]) => calls.push(args.slice(3)),
  });
  const sent = calls.filter((call) => call[0] === 'ObserveWindows');
  return JSON.parse(String(sent.at(-1)?.[1])) as Reported[];
}

const half = (x: number, side: 0 | 1): Frame => ({
  x: x + side * 960,
  y: 0,
  width: 960,
  height: 1080,
});

const feed = (): ComputerBrowser => ({
  name: 'zen',
  updatedAt: NOW - 1000,
  focused: true,
  windows: [
    {
      focused: true,
      focusedAt: NOW - 60_000,
      state: 'normal',
      tab: {
        category: 'video',
        site: 'youtube',
        page: 'watch',
        pageAt: NOW - 60_000,
        activatedAt: NOW - 60_000,
        audible: true,
        visible: true,
        media: {
          state: 'playing',
          stateAt: NOW - 20_000,
          changedAt: NOW - 300_000,
          fullscreen: false,
          ad: false,
          live: false,
          interactionAt: null,
        },
      },
    },
  ],
  background: [],
});

/** What the agent publishes and Lugn reads for a list the script sent. */
const readings = (list: Reported[]) =>
  list.map((app) => ({
    id: app.app_id,
    resourceClass: app.app_id,
    fullscreen: false,
    active: app.active,
    sharePercent: app.share_pct,
    ...(app.output === undefined ? {} : { output: app.output }),
  }));
const cinemaOf = (list: Reported[]) => {
  const context = browserContext(
    {
      browser: feed(),
      visibleApplications: readings(list),
      activeApplication: { id: 'zen', resourceClass: 'zen' },
    },
    NOW,
    null,
  );
  return { context, tiled: isTiledCinema(context.coverage, config) };
};

describe('visible windows on two monitors', () => {
  const left = outputAt(0);
  const right = outputAt(1920);
  const stack = (zenOutput = right) => [
    windowOf('steam_app_620', half(0, 0), left),
    windowOf('code', half(0, 1), left),
    windowOf('konsole', half(1920, 0), right),
    windowOf('zen', half(zenOutput === right ? 1920 : 0, 1), zenOutput),
  ];

  it('is not a tiled cinema when a game fills half of one monitor and a video half of the other', () => {
    const list = observe(stack());
    expect(list.map((app) => [app.app_id, app.share_pct])).toEqual([
      ['zen', 50],
      ['konsole', 50],
      ['code', 50],
      ['steam_app_620', 50],
    ]);
    const { context, tiled } = cinemaOf(list);
    expect(context.coverage).toMatchObject({ windows: 1, percent: 50 });
    expect(tiled).toBe(false);
  });

  it('numbers the outputs so windows on one screen share a number', () => {
    const outputs = new Map(
      observe(stack()).map((app) => [app.app_id, app.output]),
    );
    const of = (id: string) => outputs.get(id);
    expect(of('zen')).toBe(of('konsole'));
    expect(of('steam_app_620')).toBe(of('code'));
    expect(of('zen')).not.toBe(of('steam_app_620'));
    expect(of('zen')).toBeTypeOf('number');
  });

  it('still counts a game and a video that fill one monitor together', () => {
    const list = observe([
      windowOf('steam_app_620', half(0, 0), left),
      windowOf('code', half(1920, 0), right),
      windowOf('zen', half(0, 1), left),
    ]);
    const { context, tiled } = cinemaOf(list);
    expect(context.coverage).toMatchObject({ windows: 2, percent: 100 });
    expect(tiled).toBe(true);
  });

  it('leaves a single monitor unchanged', () => {
    const list = observe([
      windowOf('steam_app_620', half(0, 0), left),
      windowOf('zen', half(0, 1), left),
    ]);
    expect(new Set(list.map((app) => app.output))).toEqual(new Set([0]));
    const { context, tiled } = cinemaOf(list);
    expect(context.coverage).toMatchObject({ windows: 2, percent: 100 });
    expect(tiled).toBe(true);
  });
});
