import { afterEach, describe, expect, it } from 'vitest';
import {
  SimulatedLightingAdapter,
  type LightingCommand,
} from '../src/adapters/simulated-lighting.js';
import {
  DynamicLightingController,
  type GameCoverSource,
  type PaletteSource,
} from '../src/application/dynamic-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import type { Rgb } from '../src/core/artwork-palette.js';
import { isHumanActor } from '../src/core/automation-holds.js';
import { FakeClock } from '../src/core/clock.js';
import {
  unknownComputerReadings,
  type ComputerObservation,
  type ComputerReadings,
} from '../src/core/computer.js';
import {
  DynamicLightingConfigSchema,
  dayCurveDepth,
  planDynamicLighting,
  sameDynamicValues,
  type ComputerActivityClass,
  type DynamicComputerInput,
} from '../src/core/dynamic-lighting.js';
import type { LightingScene, LightingValues } from '../src/core/schemas.js';

/**
 * Randomised room simulations of Musik and Dynamisk against the real room
 * engine. Each run is a seeded sequence of realistic events (computer and
 * browser context, music, presence, scenes, hand adjustments, a Govee app
 * effect) interleaved with time. Invariants are checked on every command the
 * controller sends, and at the end the room must converge exactly on the plan
 * and then go quiet.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

const SEC = 1000;
const MIN = 60 * SEC;

const targets = [
  'lighting.ceiling',
  'lighting.desk',
  'lighting.front',
  'lighting.strip',
  'lighting.bar',
  'lighting.candles',
  'lighting.monitor',
];
const roles = {
  'lighting.ceiling': 'main',
  'lighting.desk': 'desk',
  'lighting.front': 'front',
  'lighting.strip': 'accent',
  'lighting.bar': 'accent',
  'lighting.candles': 'decor',
  'lighting.monitor': 'backlight',
} as const;
const scene = (id: string, dynamic?: 'music' | 'adaptive'): LightingScene => ({
  id,
  name: id,
  lighting: Object.fromEntries(
    targets.map((target) => [
      target,
      { power: true, brightness: 40, colorTemperature: 2700 },
    ]),
  ),
  ...(dynamic ? { dynamic } : {}),
});

/** Small deterministic PRNG (mulberry32), so a failing seed replays exactly. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)]!,
  };
}

class FakePalette implements PaletteSource {
  playing = false;
  palette: readonly Rgb[] = [];
  private readonly listeners = new Set<() => void>();
  current() {
    return { playing: this.playing, palette: this.palette };
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  set(playing: boolean, palette: readonly Rgb[] = []) {
    this.playing = playing;
    this.palette = palette;
    for (const listener of this.listeners) listener();
  }
}

class FakeGameCovers implements GameCoverSource {
  covers = new Map<string, readonly Rgb[]>([['620', [[255, 120, 0]]]]);
  current(appId: string) {
    return this.covers.get(appId) ?? [];
  }
  subscribe() {
    return () => undefined;
  }
}

const zen = { id: 'zen', resourceClass: 'zen' };
const konsole = { id: 'org.kde.konsole', resourceClass: 'konsole' };
const portal = { id: 'steam_app_620', resourceClass: 'steam_app_620' };

/** What the desktop agent says, as a function of the desktop's clock. */
type View = {
  name: string;
  online: boolean;
  activity: ComputerActivityClass;
  readings: (now: number) => Partial<ComputerReadings>;
};

function browserTab(
  now: number,
  over: {
    focused?: boolean;
    fullscreen?: boolean;
    category?: 'video' | 'mail' | 'assistant';
    page?: 'watch' | 'home' | 'results' | null;
    media?: 'playing' | 'paused' | 'ended' | 'loading' | null;
    stateAt?: number;
    pageAt?: number;
    activatedAt?: number;
  },
): ComputerReadings['browser'] {
  const category = over.category ?? 'video';
  const focused = over.focused ?? true;
  return {
    name: 'zen',
    updatedAt: now,
    focused,
    windows: [
      {
        focused,
        focusedAt: now - 30 * MIN,
        state: over.fullscreen ? 'fullscreen' : 'normal',
        tab: {
          category,
          site: category === 'video' ? 'youtube' : null,
          page: over.page === undefined ? 'watch' : over.page,
          pageAt: over.pageAt ?? now - 30 * MIN,
          activatedAt: over.activatedAt ?? now - 30 * MIN,
          audible: over.media === 'playing',
          visible: true,
          media: over.media
            ? {
                state: over.media,
                stateAt: over.stateAt ?? now - 30 * MIN,
                changedAt: now - 30 * MIN,
                fullscreen: over.fullscreen ?? false,
                ad: false,
                live: false,
                interactionAt: null,
              }
            : null,
        },
      },
    ],
    background: [],
  };
}

/** Realistic desktop situations; `at` is when the view began (pause, switch). */
function views(at: number): View[] {
  return [
    {
      name: 'working',
      online: true,
      activity: 'desktop',
      readings: () => ({ activeApplication: konsole, idle: false }),
    },
    {
      name: 'idle',
      online: true,
      activity: 'idle',
      readings: () => ({ activeApplication: konsole, idle: true }),
    },
    {
      name: 'locked',
      online: true,
      activity: 'idle',
      readings: () => ({ locked: true, idle: true }),
    },
    {
      name: 'film playing',
      online: true,
      activity: 'desktop',
      readings: (now) => ({
        activeApplication: zen,
        fullscreen: true,
        browser: browserTab(now, { fullscreen: true, media: 'playing' }),
      }),
    },
    {
      name: 'film paused',
      online: true,
      activity: 'desktop',
      readings: (now) => ({
        activeApplication: zen,
        fullscreen: true,
        browser: browserTab(now, {
          fullscreen: true,
          media: 'paused',
          stateAt: at,
        }),
      }),
    },
    {
      name: 'video in a window',
      online: true,
      activity: 'video',
      readings: (now) => ({
        activeApplication: zen,
        browser: browserTab(now, { media: 'playing' }),
      }),
    },
    {
      name: 'youtube home',
      online: true,
      activity: 'desktop',
      readings: (now) => ({
        activeApplication: zen,
        browser: browserTab(now, { page: 'home', media: null, pageAt: at }),
      }),
    },
    {
      name: 'mail over a paused video',
      online: true,
      activity: 'desktop',
      readings: (now) => ({
        activeApplication: zen,
        browser: browserTab(now, {
          category: 'mail',
          page: null,
          media: null,
          activatedAt: at,
        }),
      }),
    },
    {
      name: 'terminal in front of a paused video',
      online: true,
      activity: 'desktop',
      readings: (now) => ({
        activeApplication: konsole,
        browser: browserTab(now, {
          focused: false,
          media: 'paused',
          stateAt: at,
        }),
      }),
    },
    {
      name: 'full-screen game',
      online: true,
      activity: 'gaming',
      readings: () => ({ activeApplication: portal, fullscreen: true }),
    },
    {
      name: 'game in a window',
      online: true,
      activity: 'gaming',
      readings: () => ({ activeApplication: portal }),
    },
    {
      name: 'offline',
      online: false,
      activity: 'unknown',
      readings: () => ({}),
    },
  ];
}

type Violation = { at: number; step: string; message: string };

/** Lamps that answer after their own delay, as Home Assistant calls do. */
class SlowLamps extends SimulatedLightingAdapter {
  constructor(
    clock: FakeClock,
    private readonly latency: Record<string, number>,
  ) {
    super(clock);
  }
  override dispatch(command: LightingCommand): Promise<void> {
    this.feedbackDelayMs = this.latency[command.target] ?? 0;
    return super.dispatch(command);
  }
}

async function room(seed: number) {
  const random = rng(seed);
  // Every third run is an evening with the time-of-day curve moving.
  const evening = seed % 3 === 0;
  const clock = new FakeClock(
    Date.parse(evening ? '2026-11-22T19:00:00Z' : '2026-11-22T11:00:00Z'),
  );
  // Every other run has lamps that answer within 0-1.5 s, like real ones.
  const slow = seed % 2 === 0;
  const adapter = new SlowLamps(
    clock,
    Object.fromEntries(
      targets.map((target) => [target, slow ? random.int(1500) : 0]),
    ),
  );
  /** Starts an engine call without waiting for lamps that answer late. */
  const fire = async (call: () => Promise<unknown>) => {
    void call().catch(() => undefined);
    await flush();
  };
  const engine = new LugnEngine(clock, {
    deviceIds: targets,
    adapter,
    scenes: [
      scene('scene.plain'),
      scene('scene.music', 'music'),
      scene('scene.adaptive', 'adaptive'),
    ],
  });
  cleanups.push(() => engine.dispose());
  await fire(() => engine.handleHomePresence('home'));
  await fire(() =>
    engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    }),
  );
  const palette = new FakePalette();
  const config = DynamicLightingConfigSchema.parse({
    targets: roles,
    gameColors: {},
    dayCurve: { enabled: evening },
  });
  const violations: Violation[] = [];
  let step = 'setup';
  const lastSent = new Map<string, { at: number; revision: number }>();
  const dynamicCalls: Array<{ at: number; target: string }> = [];

  // Every command from the controller is checked against the room as it is.
  const setLighting = engine.setLighting.bind(engine);
  engine.setLighting = async (target, values, provenance, ...rest) => {
    if (provenance.actor.id === 'lugn.dynamic') {
      const state = engine.state;
      const now = clock.monotonicNow();
      const fail = (message: string) =>
        violations.push({ at: now, step, message: `${target}: ${message}` });
      const sceneId = state.lighting.currentScene;
      if (!sceneId || !engine.scenes.get(sceneId)?.dynamic)
        fail(`sent under the non-dynamic scene ${sceneId}`);
      if (state.presence.state !== 'occupied')
        fail(`sent while presence is ${state.presence.state}`);
      if (state.presence.home.state === 'away') fail('sent while away');
      const device = state.lighting.devices[target]!;
      if (device.externalControl) fail('sent under external control');
      if (
        Object.values(device.ownership).some(
          (owner) => owner?.kind === 'override' && isHumanActor(owner.actor),
        )
      )
        fail('sent over a hand adjustment');
      const last = lastSent.get(target);
      if (
        last &&
        last.revision === state.lighting.sceneRevision &&
        now - last.at < config.glide.stepMs
      )
        fail(`sent ${now - last.at} ms after the previous command`);
      lastSent.set(target, { at: now, revision: state.lighting.sceneRevision });
      dynamicCalls.push({ at: now, target });
    }
    return setLighting(target, values, provenance, ...rest);
  };

  const controller = new DynamicLightingController({
    clock,
    engine,
    palette,
    gameCover: new FakeGameCovers(),
    config,
    idleBlockers: () => ({ blockers: null, ignored: [] }),
  });
  cleanups.push(() => controller.dispose());

  let sequence = 0;
  let view: View = views(clock.now())[0]!;
  const send = () => {
    const now = clock.now();
    const observation: ComputerObservation = {
      deviceId: 'desktop',
      availability: view.online ? 'online' : 'offline',
      freshness: view.online ? 'fresh' : 'stale',
      reason: view.online ? 'live' : 'offline',
      observedAt: now,
      receivedAt: now,
      sessionId: 's',
      sequence: sequence++,
      lastEvent: null,
      observed: {
        ...unknownComputerReadings(),
        networkOnline: view.online,
        locked: view.online ? false : null,
        idle: view.online ? false : null,
        fullscreen: view.online ? false : null,
        ...view.readings(now),
      },
      activity: {
        classification: view.activity,
        source: 'desktop-agent',
        basis: null,
      },
    };
    engine.acceptComputerObservation(observation);
  };
  let sinceSent = 0;
  /** Time passes; the agent repeats its state every 15 s as it does live. */
  const advance = async (ms: number) => {
    for (let left = ms; left > 0;) {
      const chunk = Math.min(left, 15 * SEC - sinceSent, 500);
      clock.advanceBy(chunk);
      await flush();
      left -= chunk;
      sinceSent += chunk;
      if (sinceSent >= 15 * SEC) {
        sinceSent = 0;
        send();
        await flush();
      }
    }
  };
  const show = (name: string) => {
    view = views(clock.now()).find((candidate) => candidate.name === name)!;
    sinceSent = 0;
    send();
  };

  const user = { type: 'user' as const, id: 'bruno' };
  const colours: Rgb[] = [
    [255, 0, 0],
    [0, 90, 255],
    [40, 255, 80],
    [255, 0, 200],
  ];

  const actions: Array<[number, () => Promise<void> | void, string]> = [
    [30, () => show(random.pick(views(0)).name), 'computer'],
    [
      8,
      () =>
        random.next() < 0.6
          ? palette.set(true, [random.pick(colours)])
          : palette.set(false),
      'music',
    ],
    [
      6,
      () =>
        fire(() =>
          engine.handlePresence({
            type: 'presence.changed',
            presence: random.pick([
              'occupied',
              'occupied',
              'confirmed_empty',
              'unknown',
            ] as const),
            personCount: 1,
          }),
        ),
      'presence',
    ],
    [
      2,
      () =>
        fire(() =>
          engine.handleHomePresence(random.next() < 0.7 ? 'home' : 'away'),
        ),
      'home',
    ],
    [
      5,
      async () => {
        const target = random.pick(targets);
        const brightness = 10 + random.int(80);
        await fire(() =>
          engine.setLighting(
            target,
            { power: true, brightness },
            { actor: user },
          ),
        );
      },
      'hand',
    ],
    [
      5,
      async () => {
        const sceneId = random.pick([
          'scene.adaptive',
          'scene.adaptive',
          'scene.adaptive',
          'scene.music',
          'scene.plain',
        ]);
        await fire(() => engine.activateScene(sceneId, user));
      },
      'scene',
    ],
    [
      2,
      async () => {
        const device = engine.state.lighting.devices['lighting.strip']!;
        await fire(() =>
          device.externalControl
            ? engine.endExternalLightingControl('lighting.strip', user)
            : engine.beginExternalLightingControl(
                'lighting.strip',
                user,
                'govee-app',
              ),
        );
      },
      'external',
    ],
    [
      40,
      () =>
        advance(
          random.pick([100, 300, 700, 2 * SEC, 5 * SEC, 30 * SEC, 3 * MIN]),
        ),
      'time',
    ],
  ];
  const total = actions.reduce((sum, [weight]) => sum + weight, 0);

  return {
    fire,
    clock,
    engine,
    controller,
    config,
    palette,
    violations,
    dynamicCalls,
    advance,
    show,
    user,
    async randomStep(index: number) {
      let roll = random.int(total);
      for (const [weight, act, name] of actions) {
        if (roll < weight) {
          step = `${index}:${name}`;
          await act();
          await flush();
          return;
        }
        roll -= weight;
      }
    },
    setStep(name: string) {
      step = name;
    },
  };
}

type Room = Awaited<ReturnType<typeof room>>;

/** The look the controller should have reached with nothing changing. */
function expectConverged(r: Room): string[] {
  const state = r.engine.state;
  const sceneId = state.lighting.currentScene!;
  const kind = r.engine.scenes.get(sceneId)!.dynamic!;
  const computer = (
    r.controller as unknown as {
      computerInput(state: unknown): DynamicComputerInput | null;
    }
  ).computerInput(state);
  const planAt = (at: number) =>
    planDynamicLighting(
      kind,
      {
        roomOccupied: true,
        computer,
        palette:
          kind === 'adaptive' && computer?.steamAppId === '620'
            ? [[255, 120, 0]]
            : r.palette.palette,
        musicPlaying: r.palette.playing,
        ...(kind === 'adaptive' && computer?.steamAppId === '620'
          ? { gameCover: true }
          : {}),
        dayDepth: dayCurveDepth(at, r.config.dayCurve),
      },
      r.config,
    );
  const plan = planAt(r.clock.now());
  // The curve is looked at every five minutes, so the look may be that one.
  const earlier = planAt(r.clock.now() - 5 * MIN);
  const problems: string[] = [];
  for (const [target, goal] of Object.entries(plan.targets)) {
    const device = state.lighting.devices[target]!;
    const human = Object.values(device.ownership).some(
      (owner) => owner?.kind === 'override' && isHumanActor(owner.actor),
    );
    if (human || device.externalControl) continue;
    if (goal === 'release') {
      const ours = Object.values(device.ownership).some(
        (owner) =>
          owner?.kind === 'override' && owner.actor.id === 'lugn.dynamic',
      );
      if (ours) problems.push(`${target} still carries a dynamic value`);
      continue;
    }
    const desired: LightingValues = device.effectiveDesired;
    // The day curve's small steps are not sent until they show (2 % or 100 K).
    if (r.config.dayCurve.enabled && goal.power !== false) {
      const before = earlier.targets[target];
      if (
        !sameDynamicValues(desired, goal) &&
        !(before && before !== 'release' && sameDynamicValues(desired, before))
      )
        problems.push(
          `${target} is ${JSON.stringify(desired)}, plan ${JSON.stringify(goal)} (${plan.situation}/${plan.reason})`,
        );
      continue;
    }
    for (const [key, value] of Object.entries(goal) as Array<
      [keyof LightingValues, unknown]
    >) {
      if (key === 'power' && value === false) {
        if (desired.power !== false)
          problems.push(
            `${target} should be off, is ${JSON.stringify(desired)}`,
          );
        break;
      }
      if (JSON.stringify(desired[key]) !== JSON.stringify(value))
        problems.push(
          `${target}.${key} is ${JSON.stringify(desired[key])}, plan ${JSON.stringify(value)} (${plan.situation}/${plan.reason})`,
        );
    }
  }
  return problems;
}

async function runScenario(seed: number, steps: number) {
  const r = await room(seed);
  await r.fire(() => r.engine.activateScene('scene.adaptive', r.user));
  await r.advance(5 * SEC);
  for (let i = 0; i < steps; i++) await r.randomStep(i);

  // Settle: someone is home and in the room, the mode is selected, and nothing changes.
  r.setStep('settle');
  await r.fire(() => r.engine.handleHomePresence('home'));
  await r.fire(() =>
    r.engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    }),
  );
  const sceneId = r.engine.state.lighting.currentScene;
  if (!sceneId || !r.engine.scenes.get(sceneId)?.dynamic)
    await r.fire(() => r.engine.activateScene('scene.adaptive', r.user));
  await r.advance(70 * MIN);
  const problems = expectConverged(r);
  r.setStep('quiet');
  const before = r.dynamicCalls.length;
  await r.advance(10 * MIN);
  const after = r.dynamicCalls.length;
  return { r, problems, quietCalls: after - before };
}

describe('dynamic lighting randomised room scenarios', () => {
  const seeds = Array.from(
    { length: Number(process.env['LUGN_FUZZ_SEEDS'] ?? 12) },
    (_, i) => Number(process.env['LUGN_FUZZ_BASE'] ?? 1) + i,
  );
  it.each(seeds)(
    'seed %i keeps every invariant and converges',
    async (seed) => {
      const { r, problems, quietCalls } = await runScenario(seed, 160);
      expect(r.violations).toEqual([]);
      expect(problems).toEqual([]);
      // A steady room sends nothing; in the evening only the slow curve moves.
      if (seed % 3 === 0) expect(quietCalls).toBeLessThanOrEqual(40);
      else expect(quietCalls).toBe(0);
    },
    60_000,
  );
});
