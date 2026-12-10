import { describe, expect, it, vi } from 'vitest';
import { LightingDeliveryUnknownError } from '../src/adapters/simulated-lighting.js';
import { SimulatedSwitchAdapter } from '../src/adapters/simulated-switch.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import {
  LugnEngine,
  type EngineOptions,
} from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import { applyStateUpdate } from '../src/core/event-stream.js';
import type { LightingValues } from '../src/core/schemas.js';
import { flush } from './support/async.js';
import {
  NOON,
  disposeEnginesAfterEach,
  prelightEvent,
  presenceChanged,
  simulatedRoom,
  testUser as user,
} from './support/lighting.js';

const engines = disposeEnginesAfterEach();
const dashboard = { actor: user, source: 'dashboard' };
const haFeedback = {
  actor: { type: 'home_assistant' as const },
  source: 'home_assistant.state_changed',
};

function setup(
  options: Omit<EngineOptions, 'adapter'> = {},
  at: number | string = NOON,
) {
  const room = simulatedRoom(options, at);
  engines.push(room.engine);
  return room;
}

const device = (engine: LugnEngine, id = 'lighting.desk') =>
  engine.state.lighting.devices[id];
const hasDiagnostic = (engine: LugnEngine, kind: string) =>
  engine.state.diagnostics.some((entry) => entry.kind === kind);

/** The room goes dark the way it does in production: Lugn's own off on empty. */
async function leaveRoom(engine: LugnEngine): Promise<void> {
  await engine.handlePresence(presenceChanged('occupied'));
  await engine.handlePresence(presenceChanged('confirmed_empty'));
  await flush(12);
}

/** Cozy with the desk at 24 %. */
const cozyDesk = {
  id: 'scene.cozy',
  name: 'Cozy',
  lighting: { 'lighting.desk': { power: true, brightness: 24 } },
};

/** Cozy was selected, then the room went dark on exit. */
async function cozyAfterExit(prelight: NonNullable<EngineOptions['prelight']>) {
  const room = setup({ scenes: [cozyDesk], prelight });
  await room.engine.activateScene('scene.cozy', user);
  await leaveRoom(room.engine);
  room.adapter.dispatched.length = 0;
  return room;
}

const warmDesk = { power: true, brightness: 42, colorTemperature: 3000 };

/** One desk lamp whose default Entry scene is also what prelight shows. */
function entryRoom(
  desk: LightingValues,
  options: Omit<EngineOptions, 'adapter'> = {},
) {
  const scene = {
    id: 'scene.entry',
    name: 'Entry',
    lighting: { 'lighting.desk': desk },
  };
  return {
    scene,
    ...setup({
      deviceIds: ['lighting.desk'],
      scenes: [scene],
      defaultSceneId: scene.id,
      prelight: { targets: {}, maxDurationMs: 1_000 },
      ...options,
    }),
  };
}

/** Lugn confirms the room empty; later checks ignore what that sent. */
async function confirmEmpty({
  adapter,
  engine,
}: Pick<ReturnType<typeof setup>, 'adapter' | 'engine'>) {
  await engine.handlePresence(presenceChanged('confirmed_empty', 0));
  adapter.dispatched.length = 0;
}

/** Cozy is selected while every lamp is unreachable. */
async function unreachableCozy(options: Omit<EngineOptions, 'adapter'> = {}) {
  const room = setup({
    ...options,
    retryDelayMs: 250,
    convergenceTimeoutMs: 1_000,
  });
  room.adapter.setAvailable(false);
  await room.engine.activateScene('scene.cozy', user);
  return room;
}

/** Retries run out at the convergence timeout and the desk degrades. */
async function degrade(clock: FakeClock, engine: LugnEngine) {
  for (let elapsed = 0; elapsed < 1_000; elapsed += 250) {
    clock.advanceBy(250);
    await flush(12);
  }
  expect(device(engine)?.availability).toBe('degraded');
}

type RetryMode = 'scene' | 'confirmed_empty_off';

/** The engine's private retry scheduler, driven directly by deadline tests. */
const retryInternals = (engine: LugnEngine) =>
  engine as unknown as {
    fastPathMonotonicOrigins: Map<string, number>;
    scheduleRetry(
      revision: number,
      delayMs: number,
      eventId?: string,
      mode?: RetryMode,
    ): void;
    terminateFastPathEvent(eventId: string): void;
    runScheduledLightingRetry(
      revision: number,
      mode: RetryMode,
      eventId?: string,
    ): Promise<void>;
  };

describe('Lugn deterministic lighting slice', () => {
  it('publishes prelight without traversing unchanged music state', async () => {
    const { engine } = setup({ defaultSceneId: 'scene.cozy' });
    const music = engine.state.music;
    const readMusic = vi.fn(() => music);
    Object.defineProperty(engine.state, 'music', {
      configurable: true,
      get: readMusic,
    });
    try {
      await engine.handlePrelight(prelightEvent(true));
      expect(readMusic).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(engine.state, 'music', {
        configurable: true,
        writable: true,
        value: music,
      });
      engine.dispose();
    }
  });

  it('rejects invalid initial state and invalid changed lighting before publication', () => {
    const subscribe = vi.fn(() => () => {});
    expect(
      () =>
        new LugnEngine(new FakeClock(-1), {
          adapter: { dispatch: async () => {}, subscribe },
        }),
    ).toThrow();
    expect(subscribe).not.toHaveBeenCalled();
    const { adapter, engine } = setup();
    const published = vi.fn();
    const unsubscribe = engine.stream.subscribe(published);
    expect(() =>
      adapter.externalChange('lighting.desk', { brightness: 101 }),
    ).toThrow();
    expect(published).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('isolates published diagnostic details from later engine and subscriber mutations', async () => {
    const { engine } = setup({ defaultSceneId: 'scene.cozy' });
    const before = engine.state.revision;
    const details = { nested: { values: [1, 2] }, bytes: new Uint8Array([3]) };
    engine.state.diagnostics.push({
      id: 10_000,
      at: engine.state.updatedAt,
      kind: 'test.details',
      message: 'Mutable diagnostic payload',
      details,
    });
    const unsubscribe = engine.stream.subscribe((update) => {
      const diagnostic = update.patch.diagnostics?.find(
        ({ kind }) => kind === 'test.details',
      );
      if (diagnostic)
        (diagnostic.details['nested'] as typeof details.nested).values[0] = 99;
    });
    await engine.handlePrelight(prelightEvent(true));
    expect(details.nested.values).toEqual([1, 2]);
    details.nested.values[0] = 42;
    details.bytes[0] = 43;

    const delivery = engine.stream.resume(before, engine.state);
    expect(delivery.kind).toBe('updates');
    if (delivery.kind !== 'updates') throw new Error('Expected replay');
    const saved = delivery.updates
      .flatMap(({ patch }) => patch.diagnostics ?? [])
      .find(({ kind }) => kind === 'test.details');
    expect(saved?.details['nested']).toEqual({ values: [1, 2] });
    expect(saved?.details['bytes']).toEqual(new Uint8Array([3]));
    unsubscribe();
  });

  it('allows explicit user light-on while confirmed empty without treating it as occupancy', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: { 'lighting.desk': { power: true, brightness: 24 } },
        },
      ],
    });
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    const before = adapter.dispatched.length;

    await engine.setLighting(
      'lighting.desk',
      { power: true },
      {
        actor: user,
        source: 'dashboard',
        reason: 'Manual dashboard on',
      },
    );

    expect(adapter.dispatched.slice(before)).toEqual([
      expect.objectContaining({
        target: 'lighting.desk',
        values: { power: true },
      }),
    ]);
    expect(engine.state.presence.state).toBe('confirmed_empty');
  });

  it('does not carry a scene-off brightness zero into a manual power-on', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.lit',
          name: 'Lit',
          lighting: {
            'lighting.desk': {
              power: true,
              brightness: 35,
              colorTemperature: 3000,
            },
          },
        },
        {
          id: 'scene.off',
          name: 'Off',
          lighting: {
            'lighting.desk': {
              power: false,
              brightness: 0,
              colorTemperature: 2200,
            },
          },
        },
      ],
    });
    await engine.activateScene('scene.lit', user);
    await engine.activateScene('scene.off', user);
    expect(device(engine)?.effectiveDesired).toMatchObject({
      power: false,
      brightness: 0,
      colorTemperature: 2200,
    });
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: false,
      brightness: 35,
    });

    const beforeManualOn = adapter.dispatched.length;
    await engine.setLighting('lighting.desk', { power: true }, dashboard);

    expect(adapter.dispatched.slice(beforeManualOn)).toEqual([
      expect.objectContaining({
        target: 'lighting.desk',
        values: { power: true, colorTemperature: 2200 },
      }),
    ]);
    expect(device(engine)?.effectiveDesired).toEqual({
      power: true,
      colorTemperature: 2200,
    });
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);

    await engine.setLighting('lighting.desk', { brightness: 42 }, dashboard);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
    });

    await engine.activateScene('scene.off', user);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(device(engine)?.effectiveDesired).toMatchObject({
      power: false,
      brightness: 0,
      colorTemperature: 2200,
    });
  });

  it('blocks empty-room brightness and color changes except for manually enabled lights', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.ceiling', 'lighting.desk'],
      scenes: [
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: {
            'lighting.ceiling': {
              power: true,
              brightness: 40,
              colorTemperature: 2700,
            },
            'lighting.desk': {
              power: true,
              brightness: 30,
              colorTemperature: 2700,
            },
          },
        },
      ],
    });
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    await engine.handlePresence(presenceChanged('unknown'));
    const beforeBlockedChanges = adapter.dispatched.length;

    await engine.setLighting('lighting.desk', { brightness: 60 }, dashboard);
    await engine.setLighting(
      'lighting.desk',
      { colorTemperature: 3500 },
      dashboard,
    );
    expect(adapter.dispatched).toHaveLength(beforeBlockedChanges);

    await engine.setLighting('lighting.desk', { power: true }, dashboard);
    const afterManualOn = adapter.dispatched.length;
    await engine.setLighting('lighting.desk', { brightness: 65 }, dashboard);
    await engine.setLighting(
      'lighting.desk',
      { colorTemperature: 3500 },
      dashboard,
    );

    expect(adapter.dispatched.slice(afterManualOn)).toEqual([
      expect.objectContaining({
        target: 'lighting.desk',
        values: { brightness: 65, colorTemperature: 3500 },
      }),
      expect.objectContaining({
        target: 'lighting.desk',
        values: { colorTemperature: 3500 },
      }),
    ]);
    expect(
      adapter.dispatched
        .slice(afterManualOn)
        .some((command) => command.target === 'lighting.ceiling'),
    ).toBe(false);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 65,
      colorTemperature: 3500,
    });
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
  });

  it('keeps scene and confirmed-empty-off retries scheduled together', async () => {
    const { clock, adapter, engine } = setup({
      deviceIds: ['lighting.ceiling', 'lighting.desk'],
      retryDelayMs: 100,
      scenes: [
        {
          id: 'scene.off',
          name: 'Off',
          lighting: {
            'lighting.ceiling': { power: false },
            'lighting.desk': { power: false },
          },
        },
      ],
    });
    await engine.activateScene('scene.off', user);
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));

    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.setLighting('lighting.desk', { power: true }, dashboard);
    adapter.ignoreNextForTargets.add('lighting.ceiling');
    adapter.externalChange('lighting.ceiling', { power: true });
    await flush(12);

    clock.advanceBy(100);
    await flush(12);

    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
  });

  it('keeps the earliest retry deadline and runs each retry mode at its own due time', async () => {
    for (const firstMode of ['scene', 'confirmed_empty_off'] as const) {
      const { clock, engine } = setup();
      const internals = retryInternals(engine);
      const runs: Array<{ at: number; mode: string }> = [];
      internals.runScheduledLightingRetry = async (_revision, mode) => {
        runs.push({ at: clock.now(), mode });
      };
      const secondMode =
        firstMode === 'scene' ? 'confirmed_empty_off' : 'scene';
      internals.scheduleRetry(1, 100, undefined, firstMode);
      clock.advanceBy(50);
      internals.scheduleRetry(1, 2_000, undefined, secondMode);
      clock.advanceBy(49);
      await flush(12);
      expect(runs).toEqual([]);

      clock.advanceBy(1);
      await flush(12);
      expect(runs).toEqual([{ at: clock.now(), mode: firstMode }]);

      clock.advanceBy(1_949);
      await flush(12);
      expect(runs).toHaveLength(1);
      clock.advanceBy(1);
      await flush(12);
      expect(runs).toEqual([
        { at: clock.now() - 1_950, mode: firstMode },
        { at: clock.now(), mode: secondMode },
      ]);
      engine.dispose();
      expect(clock.pendingTimers()).toBe(0);
    }
  });

  it('keeps no force-off bookkeeping for superseded scene revisions', async () => {
    const scene = (id: string, power: boolean) => ({
      id,
      name: id,
      lighting: { 'lighting.desk': { power } },
    });
    const { engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [scene('scene.all_off', false), scene('scene.read', true)],
      defaultSceneId: 'scene.read',
    });
    const internals = engine as unknown as {
      forceOffTargetsByRevision: Map<number, Set<string>>;
    };
    for (let visit = 0; visit < 20; visit += 1) {
      // The request is withdrawn before the forced off is sent, so this
      // revision never settles its own entry.
      let checks = 0;
      await expect(
        engine.activateScene(
          'scene.all_off',
          user,
          'dashboard',
          undefined,
          () => ++checks < 4,
        ),
      ).resolves.toBeTypeOf('number');
      await engine.activateScene('scene.read', user);
      await flush(12);
    }
    expect(internals.forceOffTargetsByRevision.size).toBe(0);
  });

  // A later same-mode deadline never moves the retry; an earlier one rearms it.
  it.each([
    [100, 2_000, 100],
    [2_000, 100, 150],
  ])(
    'runs a same-mode retry scheduled at %i ms, then %i ms 50 ms later, at %i ms',
    async (firstDelayMs, secondDelayMs, dueAtMs) => {
      const { clock, engine } = setup();
      const internals = retryInternals(engine);
      const runs: number[] = [];
      internals.runScheduledLightingRetry = async () => {
        runs.push(clock.now());
      };
      internals.scheduleRetry(1, firstDelayMs);
      clock.advanceBy(50);
      internals.scheduleRetry(1, secondDelayMs);
      clock.advanceBy(dueAtMs - 51);
      await flush(12);
      expect(runs).toEqual([]);
      clock.advanceBy(1);
      await flush(12);
      expect(runs).toEqual([clock.now()]);
      engine.dispose();
      expect(clock.pendingTimers()).toBe(0);
    },
  );

  it('keeps retry fast-path correlation scoped to each mode', async () => {
    const { clock, engine } = setup();
    const internals = retryInternals(engine);
    internals.fastPathMonotonicOrigins.set('scene-event', clock.monotonicNow());
    internals.fastPathMonotonicOrigins.set('empty-event', clock.monotonicNow());
    const runs: Array<{ mode: string; eventId?: string }> = [];
    internals.runScheduledLightingRetry = async (_revision, mode, eventId) => {
      runs.push({ mode, ...(eventId === undefined ? {} : { eventId }) });
    };
    internals.scheduleRetry(1, 100, 'scene-event', 'scene');
    internals.scheduleRetry(1, 100, 'empty-event', 'confirmed_empty_off');
    internals.terminateFastPathEvent('scene-event');
    clock.advanceBy(100);
    await flush(12);
    expect(runs).toEqual([
      { mode: 'scene' },
      { mode: 'confirmed_empty_off', eventId: 'empty-event' },
    ]);
    engine.dispose();
    expect(clock.pendingTimers()).toBe(0);
  });

  it('retries an explicit empty-room light-on after the device recovers', async () => {
    const { adapter, engine } = setup({ deviceIds: ['lighting.desk'] });
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    adapter.setAvailable(false);

    await engine.setLighting('lighting.desk', { power: true }, dashboard);
    expect(device(engine)?.availability).toBe('unavailable');

    adapter.setAvailable(true);
    adapter.externalChange('lighting.desk', { power: false });
    await flush(12);

    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
    expect(engine.state.presence.state).toBe('confirmed_empty');
  });

  it('clears the empty-room manual-on exception when a new scene replaces it', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.all_off',
          name: 'All off',
          lighting: { 'lighting.desk': { power: false } },
        },
      ],
    });
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    await engine.setLighting('lighting.desk', { power: true }, dashboard);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);

    await engine.activateScene('scene.all_off', user);

    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
  });

  it('uses the selected scene as the prelight target and leaves excluded lights off', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.ceiling', 'lighting.desk'],
      scenes: [
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: {
            'lighting.ceiling': { power: false },
            'lighting.desk': {
              power: true,
              brightness: 24,
              colorTemperature: 2400,
            },
          },
        },
      ],
      prelight: {
        targets: { 'lighting.ceiling': { power: true, brightness: 35 } },
      },
    });

    await engine.activateScene('scene.cozy', user);
    // Seed the physical baseline as off without emitting a user override after
    // the scene has taken ownership.
    adapter.observed.set('lighting.ceiling', { power: false });
    adapter.observed.set('lighting.desk', { power: false });
    device(engine, 'lighting.ceiling')!.observed.power = false;
    device(engine)!.observed.power = false;
    adapter.dispatched.length = 0;

    await engine.handlePrelight(prelightEvent(true));

    expect(adapter.dispatched).toEqual([
      expect.objectContaining({
        target: 'lighting.desk',
        values: { power: true, brightness: 24, colorTemperature: 2400 },
      }),
    ]);
    await engine.handlePresence(presenceChanged('occupied'));
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
    expect(
      adapter.dispatched.some(
        (command) =>
          command.target === 'lighting.ceiling' &&
          command.values.power === true,
      ),
    ).toBe(false);
  });

  it.each([0, 500])(
    'starts every scene prelight request before publishing with %i ms feedback delay',
    async (feedbackDelayMs) => {
      const targets = Array.from(
        { length: 7 },
        (_, i) => `lighting.entry_${i}`,
      );
      const lighting = Object.fromEntries(
        targets.map((target) => [
          target,
          { power: true, brightness: 42, colorTemperature: 2700 },
        ]),
      );
      const { clock, adapter, engine } = setup({
        deviceIds: [...targets, 'lighting.ceiling'],
        scenes: [
          {
            id: 'scene.entry',
            name: 'Entry',
            lighting: { ...lighting, 'lighting.ceiling': { power: false } },
          },
        ],
        defaultSceneId: 'scene.entry',
        prelight: {
          targets: { 'lighting.ceiling': { power: true, brightness: 100 } },
        },
      });
      adapter.feedbackDelayMs = feedbackDelayMs;
      let replayed = structuredClone(engine.state);
      const dispatchCountsAtPublication: number[] = [];
      const unsubscribe = engine.stream.subscribe((update) => {
        dispatchCountsAtPublication.push(adapter.dispatched.length);
        replayed = applyStateUpdate(replayed, update);
      });

      const work = engine.handlePrelight(prelightEvent(true, 'stl27l'));

      expect(adapter.dispatched.map(({ target }) => target)).toEqual(targets);
      expect(dispatchCountsAtPublication.length).toBeGreaterThan(0);
      expect(dispatchCountsAtPublication.every((count) => count === 7)).toBe(
        true,
      );
      expect(replayed).toEqual(engine.state);
      expect(engine.state.presence.state).toBe('unknown');
      expect(engine.state.presence.personCount).toBeNull();
      clock.advanceBy(feedbackDelayMs);
      await work;
      expect(replayed).toEqual(engine.state);
      expect(engine.state.commands).toHaveLength(7);
      expect(adapter.dispatched.every(({ values }) => values.power)).toBe(true);
      unsubscribe();
    },
  );

  it('dispatches every entry and confirmed-empty command before publishing the event', async () => {
    const targets = ['lighting.a', 'lighting.b', 'lighting.c', 'lighting.d'];
    const { clock, adapter, engine } = setup({
      deviceIds: targets,
      scenes: [
        {
          id: 'scene.entry',
          name: 'Entry',
          lighting: Object.fromEntries(
            targets.map((target) => [target, { power: true, brightness: 40 }]),
          ),
        },
      ],
      defaultSceneId: 'scene.entry',
    });
    adapter.feedbackDelayMs = 50;
    let replayed = structuredClone(engine.state);
    const dispatchCountsAtPublication: number[] = [];
    const unsubscribe = engine.stream.subscribe((update) => {
      dispatchCountsAtPublication.push(adapter.dispatched.length);
      replayed = applyStateUpdate(replayed, update);
    });

    const entry = engine.handlePresence(presenceChanged('occupied'));
    expect(adapter.dispatched.map(({ target }) => target)).toEqual(targets);
    expect(dispatchCountsAtPublication.length).toBeGreaterThan(0);
    expect(dispatchCountsAtPublication.every((count) => count === 4)).toBe(
      true,
    );
    clock.advanceBy(50);
    await entry;

    adapter.dispatched.length = 0;
    dispatchCountsAtPublication.length = 0;
    const exit = engine.handlePresence(presenceChanged('confirmed_empty'));
    expect(adapter.dispatched.map(({ target }) => target)).toEqual(targets);
    expect(
      adapter.dispatched.every(({ values }) => values.power === false),
    ).toBe(true);
    expect(dispatchCountsAtPublication.length).toBeGreaterThan(0);
    expect(dispatchCountsAtPublication.every((count) => count === 4)).toBe(
      true,
    );
    clock.advanceBy(50);
    await exit;
    expect(replayed).toEqual(engine.state);
    unsubscribe();
  });

  it('finishes prelight initialization before a subscriber confirms occupancy', async () => {
    const scene = {
      id: 'scene.entry',
      name: 'Entry',
      lighting: {
        'lighting.desk': { power: true as const, brightness: 42 },
        'lighting.ceiling': { power: false },
      },
    };
    const { clock, adapter, engine } = setup({
      deviceIds: Object.keys(scene.lighting),
      scenes: [scene],
      defaultSceneId: scene.id,
      prelight: { targets: {}, maxDurationMs: 1_000 },
    });
    adapter.feedbackDelayMs = 100;
    const timers = vi.spyOn(clock, 'setTimeout');
    const cancellations = vi.spyOn(clock, 'clearTimeout');
    let handoff: Promise<void> | undefined;
    let confirmed = false;
    const unsubscribe = engine.stream.subscribe((update) => {
      if (
        !confirmed &&
        update.patch.diagnostics?.some(
          ({ kind }) => kind === 'presence.prelight',
        )
      ) {
        confirmed = true;
        handoff = engine.handlePresence(presenceChanged('occupied', 1));
      }
    });

    const work = engine.handlePrelight(prelightEvent(true));
    expect(confirmed).toBe(true);
    clock.advanceBy(100);
    await work;
    await handoff;
    await flush(12);

    expect(engine.state.presence.state).toBe('occupied');
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
    });
    const deadlineIndex = timers.mock.calls.findIndex(
      ([, delayMs]) => delayMs === 1_000,
    );
    expect(deadlineIndex).toBeGreaterThanOrEqual(0);
    expect(cancellations).toHaveBeenCalledWith(
      timers.mock.results[deadlineIndex]!.value,
    );
    const afterHandoff = structuredClone(adapter.dispatched);
    clock.advanceBy(1_000);
    await flush(12);
    expect(adapter.dispatched).toEqual(afterHandoff);
    unsubscribe();
  });

  it('does not dispatch corrective off for stale feedback while restored intent awaits occupancy', () => {
    const scene = {
      id: 'scene.everyday',
      name: 'Everyday',
      lighting: { 'lighting.ceiling': { power: true as const } },
    };
    const { clock, adapter, engine } = setup({
      deviceIds: ['lighting.ceiling'],
      scenes: [scene],
      restoredLightingIntent: {
        currentScene: scene.id,
        sceneRevision: 1,
        continuityExpiresAt: null,
        devices: {
          'lighting.ceiling': {
            baselineDesired: { power: true },
            effectiveDesired: { power: true },
            ownership: { power: { kind: 'scene', revision: 1 } },
          },
        },
      },
    });

    const internals = engine as unknown as {
      handleObservation(observation: {
        target: string;
        values: { power: boolean };
        commandId: string;
        observedAt: number;
      }): void;
    };
    internals.handleObservation({
      target: 'lighting.ceiling',
      values: { power: true },
      commandId: 'stale-command-from-before-restart',
      observedAt: clock.now(),
    });

    expect(engine.state.presence.state).toBe('unknown');
    expect(adapter.dispatched).toEqual([]);
  });

  it('selects a configured default scene at startup but applies it only after confirmed occupancy', async () => {
    const scene = {
      id: 'scene.everyday',
      name: 'Everyday',
      lighting: { 'lighting.ceiling': { power: true as const } },
    };
    const { adapter, engine } = setup({
      deviceIds: ['lighting.ceiling'],
      scenes: [scene],
      defaultSceneId: scene.id,
    });

    expect(engine.state.lighting.currentScene).toBe(scene.id);
    expect(device(engine, 'lighting.ceiling')?.effectiveDesired).toEqual({});
    expect(adapter.dispatched).toEqual([]);

    adapter.externalChange('lighting.ceiling', { power: false });
    await engine.handlePresence(presenceChanged('unknown'));
    expect(adapter.dispatched).toEqual([]);
    await engine.handlePresence(presenceChanged('occupied'));
    expect(adapter.dispatched).toHaveLength(1);
    expect(adapter.dispatched[0]).toMatchObject({
      target: 'lighting.ceiling',
      values: { power: true },
    });
    expect(engine.state.lighting.currentScene).toBe(scene.id);
  });

  it('uses Vardagsljus instead of the legacy static target when no scene is selected', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.ceiling', 'lighting.desk'],
      scenes: [
        {
          id: 'scene.everyday_light',
          name: 'Vardagsljus',
          lighting: {
            'lighting.ceiling': { power: false },
            'lighting.desk': { power: true, brightness: 55 },
          },
        },
      ],
      prelight: {
        targets: { 'lighting.ceiling': { power: true, brightness: 35 } },
      },
    });

    await engine.handlePrelight(prelightEvent(true));

    expect(adapter.dispatched).toEqual([
      expect.objectContaining({
        target: 'lighting.desk',
        values: { power: true, brightness: 55 },
      }),
    ]);
  });

  it('restores a physically off light after an unconfirmed prelight timeout', async () => {
    const { clock, adapter, engine } = await cozyAfterExit({
      targets: { 'lighting.desk': { power: true, brightness: 35 } },
      maxDurationMs: 1_000,
    });
    adapter.ignoreNextForTargets.add('lighting.desk');

    await engine.handlePrelight(prelightEvent(true));
    await engine.handlePrelight(prelightEvent(false));
    clock.advanceBy(1_000);
    await flush(12);

    expect(adapter.dispatched.at(-1)).toMatchObject({
      target: 'lighting.desk',
      values: { power: false },
    });
  });

  it('holds prelight while the preview stays active and bounds the hold', async () => {
    const { clock, adapter, engine } = await cozyAfterExit({
      targets: { 'lighting.desk': { power: true } },
      maxDurationMs: 1_000,
      maxHoldMs: 4_000,
    });
    await engine.handlePrelight(prelightEvent(true));
    const prelightDispatches = adapter.dispatched.length;
    expect(prelightDispatches).toBeGreaterThan(0);

    clock.advanceBy(3_999);
    await flush(12);
    // A slow approach must not switch off just before its confirmed entry.
    expect(adapter.dispatched).toHaveLength(prelightDispatches);
    expect(hasDiagnostic(engine, 'presence.prelight_extended')).toBe(true);

    clock.advanceBy(1);
    await flush(12);
    expect(adapter.dispatched.at(-1)).toMatchObject({
      target: 'lighting.desk',
      values: { power: false },
    });
  });

  it('restores shortly after an extended preview ends without entry', async () => {
    const { clock, adapter, engine } = await cozyAfterExit({
      targets: { 'lighting.desk': { power: true } },
      maxDurationMs: 1_000,
      maxHoldMs: 10_000,
    });
    await engine.handlePrelight(prelightEvent(true));
    const prelightDispatches = adapter.dispatched.length;
    clock.advanceBy(3_000);
    await flush(12);
    await engine.handlePrelight(prelightEvent(false));

    clock.advanceBy(1_999);
    await flush(12);
    expect(adapter.dispatched).toHaveLength(prelightDispatches);
    clock.advanceBy(1);
    await flush(12);
    expect(adapter.dispatched.at(-1)).toMatchObject({
      target: 'lighting.desk',
      values: { power: false },
    });
  });

  it('hands an extended prelight to confirmed occupancy without switching off', async () => {
    const { clock, adapter, engine } = setup({
      scenes: [cozyDesk],
      prelight: {
        targets: { 'lighting.desk': { power: true } },
        maxDurationMs: 1_000,
      },
    });
    await engine.activateScene('scene.cozy', user);
    adapter.externalChange('lighting.desk', { power: false });
    adapter.ignoreNextForTargets.add('lighting.desk');
    adapter.dispatched.length = 0;
    await engine.handlePrelight(prelightEvent(true));
    clock.advanceBy(6_000);
    await flush(12);
    await engine.handlePresence(presenceChanged('occupied', 1));
    clock.advanceBy(20_000);
    await flush(12);

    expect(
      engine.state.commands.some(
        ({ reason }) =>
          reason ===
          'Prelight ended before confirmed entry; restoring prior observed intent',
      ),
    ).toBe(false);
  });

  it('lights an approach that started while the previous prelight was restoring', async () => {
    const { clock, adapter, engine } = await cozyAfterExit({
      targets: { 'lighting.desk': { power: true } },
      maxDurationMs: 1_000,
    });
    await engine.handlePrelight(prelightEvent(true));
    await engine.handlePrelight(prelightEvent(false));
    adapter.feedbackDelayMs = 500;
    clock.advanceBy(1_000);
    await flush(12);
    expect(adapter.dispatched.at(-1)).toMatchObject({
      target: 'lighting.desk',
      values: { power: false },
    });

    await engine.handlePrelight(prelightEvent(true));
    expect(
      engine.state.diagnostics.some(
        ({ details }) => details['reason'] === 'prelight_restore_pending',
      ),
    ).toBe(true);
    adapter.feedbackDelayMs = 0;
    clock.advanceBy(500);
    await flush(12);

    const prelightCommands = engine.state.commands.filter(
      ({ reason }) => reason === 'Possible entry: temporary prelight',
    );
    expect(prelightCommands).toHaveLength(2);
    expect(prelightCommands[1]).toMatchObject({
      target: 'lighting.desk',
      issuedAt: clock.now(),
    });
  });

  it('keeps prelit lamps on when an older empty-room off retry fires', async () => {
    const { clock, adapter, engine } = setup({
      prelight: {
        targets: { 'lighting.desk': { power: true } },
        maxDurationMs: 5_000,
      },
    });
    const dispatch = adapter.dispatch.bind(adapter);
    adapter.dispatch = async (command) => {
      if (command.target !== 'lighting.ceiling') return dispatch(command);
      adapter.dispatched.push(structuredClone(command));
      throw new LightingDeliveryUnknownError('No reply from the lamp');
    };
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    await engine.handlePrelight(prelightEvent(true));
    const prelit = engine.state.commands
      .filter(({ reason }) => reason === 'Possible entry: temporary prelight')
      .map(({ target }) => target);
    expect(prelit).toContain('lighting.desk');

    clock.advanceBy(2_000);
    await flush(12);

    expect(
      engine.state.commands.filter(
        ({ reason, target }) =>
          reason ===
            'Confirmed empty: retry physical off after uncertain delivery' &&
          prelit.includes(target),
      ),
    ).toEqual([]);
  });

  it('still retries the physical off of a lamp that has become unavailable', async () => {
    const { clock, adapter, engine } = setup();
    const dispatch = adapter.dispatch.bind(adapter);
    adapter.dispatch = async (command) => {
      if (command.target !== 'lighting.ceiling') return dispatch(command);
      adapter.dispatched.push(structuredClone(command));
      throw new LightingDeliveryUnknownError('No reply from the lamp');
    };
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    engine.state.lighting.devices['lighting.ceiling']!.availability =
      'unavailable';
    const before = adapter.dispatched.filter(
      ({ target }) => target === 'lighting.ceiling',
    ).length;

    clock.advanceBy(2_000);
    await flush(12);

    expect(
      engine.state.commands.filter(
        ({ reason, target }) =>
          reason ===
            'Confirmed empty: retry physical off after uncertain delivery' &&
          target === 'lighting.ceiling',
      ),
    ).not.toEqual([]);
    expect(
      adapter.dispatched.filter(({ target }) => target === 'lighting.ceiling')
        .length,
    ).toBeGreaterThan(before);
  });

  it('rejects a prelight hold shorter than its maximum duration', () => {
    expect(() =>
      setup({
        prelight: { targets: {}, maxDurationMs: 5_000, maxHoldMs: 4_000 },
      }),
    ).toThrow('prelight.maxHoldMs');
  });

  it('terminalizes unresolved prelight commands at their feedback deadline and clears timers on dispose', async () => {
    const { clock, adapter, engine } = setup({
      convergenceTimeoutMs: 3_000,
      prelight: {
        targets: { 'lighting.desk': { power: true } },
        maxDurationMs: 1_000,
      },
    });
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.handlePrelight(prelightEvent(true));
    const command = engine.state.commands[0]!;
    expect(command.status).toBe('pending');
    clock.advanceBy(2_999);
    await flush(12);
    expect(command.status).toBe('pending');
    clock.advanceBy(1);
    await flush(12);
    expect(command.status).toBe('cancelled');
    expect(command.diagnosticReason).toBe(
      'No matching lighting feedback before command timeout',
    );
    expect(
      engine.state.diagnostics.some(
        (entry) =>
          entry.kind === 'command.unconfirmed' &&
          entry.details['commandId'] === command.id,
      ),
    ).toBe(true);
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.handlePrelight(prelightEvent(true));
    expect(clock.pendingTimers()).toBeGreaterThan(0);
    engine.dispose();
    expect(clock.pendingTimers()).toBe(0);
  });

  it('bounds terminal lighting history and keeps retired explicit feedback from changing current intent', async () => {
    const { adapter, engine } = setup({ stateHistoryLimit: 2 });
    await engine.activateScene('scene.cozy', user);
    const retired = adapter.dispatched.find(
      (command) => command.target === 'lighting.desk',
    )!;
    for (let index = 0; index < 140; index += 1)
      await engine.activateScene(
        index % 2 === 0 ? 'scene.cozy' : 'scene.movie',
        user,
      );
    expect(engine.state.commands).toHaveLength(256);
    expect(
      engine.state.commands.some((command) => command.id === retired.id),
    ).toBe(false);
    const before = structuredClone(device(engine)!);
    await adapter.dispatch(retired);
    await flush(12);
    const after = device(engine)!;
    expect(after.effectiveDesired).toEqual(before.effectiveDesired);
    expect(after.ownership).toEqual(before.ownership);
    expect(after.observed.power).toBe(false);
    expect(hasDiagnostic(engine, 'command.stale_feedback')).toBe(true);
    await adapter.dispatch({
      id: 'external-unknown',
      target: 'lighting.desk',
      values: { brightness: 7 },
    });
    await flush(12);
    expect(after.effectiveDesired.brightness).toBe(7);
    expect(after.ownership.brightness?.kind).toBe('override');
  });

  it('keeps diagnostics and timings bounded and publishes replayable eviction updates', async () => {
    const { engine } = setup({ stateHistoryLimit: 2 });
    let rebuilt = structuredClone(engine.state);
    const unsubscribe = engine.stream.subscribe((update) => {
      rebuilt = applyStateUpdate(rebuilt, update);
    });
    for (let index = 0; index < 300; index += 1)
      await engine.handlePresence(presenceChanged('occupied'));
    expect(engine.state.timings).toHaveLength(256);
    expect(engine.state.timings[0]?.eventId).toBe('presence-45');
    expect(engine.state.timings.at(-1)?.eventId).toBe('presence-300');
    expect(engine.state.diagnostics).toHaveLength(256);
    expect(engine.state.diagnostics[0]!.id).toBeGreaterThan(0);
    expect(rebuilt).toEqual(engine.state);
    unsubscribe();
  });

  it('bounds switch terminal history and retains older pending feedback attribution', async () => {
    const clock = new FakeClock(1_000);
    const switchAdapter = new SimulatedSwitchAdapter(clock);
    const engine = new LugnEngine(clock, {
      switchAdapter,
      switchDeviceIds: ['switch.fan', 'switch.socket'],
      stateHistoryLimit: 2,
    });
    engines.push(engine);
    switchAdapter.feedbackEnabled = false;
    const pending = await engine.setSwitch('switch.fan', true, { actor: user });
    switchAdapter.feedbackEnabled = true;
    for (let index = 0; index < 300; index += 1)
      await engine.setSwitch('switch.socket', index % 2 === 0, { actor: user });
    expect(engine.state.switches.commands).toHaveLength(257);
    expect(
      engine.state.switches.commands.find(
        (command) => command.id === pending.id,
      )?.status,
    ).toBe('pending');
    switchAdapter.observe('switch.fan', true);
    expect(engine.state.switches.commands).toHaveLength(256);
    expect(
      engine.state.switches.devices['switch.fan']!.observedProvenance?.actor,
    ).toEqual(user);
    expect(engine.state.switches.devices['switch.fan']!.latestCommandId).toBe(
      pending.id,
    );
  });

  it('converges Cozy and sends no duplicate commands at steady state', async () => {
    const { adapter, engine } = setup();
    await engine.activateScene('scene.cozy', user);
    expect(device(engine)?.observed).toEqual({
      power: true,
      brightness: 30,
      colorTemperature: 2400,
    });
    expect(
      engine.state.commands.every((command) => command.status === 'confirmed'),
    ).toBe(true);
    expect(engine.state.commands[0]?.actor).toEqual(user);
    expect(engine.state.commands[0]?.source).toBe('capability');
    const sent = adapter.dispatched.length;
    await engine.reconcileScene();
    await engine.reconcileScene();
    expect(adapter.dispatched).toHaveLength(sent);
  });

  it('measures fast-path decision, dispatch, feedback, and convergence with the local receive origin', async () => {
    const { clock, adapter, engine } = setup({
      prelight: { targets: { 'lighting.desk': { power: true } } },
    });
    adapter.feedbackDelayMs = 125;
    clock.advanceBy(20);

    const work = engine.handleEvent({
      ...prelightEvent(true, 'stl27l'),
      localReceivedMonotonicAt: 0,
    });
    await flush(12);

    const timing = engine.state.timings.at(-1);
    expect(timing?.eventReceivedAt).toBe(clock.now());
    expect(timing).not.toHaveProperty('localReceivedMonotonicAt');
    expect(timing?.eventToDecisionMs).toBe(20);
    expect(timing?.commandDispatchedAt).toBeDefined();
    expect(timing?.eventToFirstDispatchMs).toBe(20);
    expect(timing?.feedbackObservedAt).toBeUndefined();

    clock.advanceBy(124);
    await flush(12);
    expect(engine.state.timings.at(-1)?.eventToFirstFeedbackMs).toBeUndefined();

    clock.advanceBy(1);
    await flush(12);
    await work;
    await flush(12);

    const completed = engine.state.timings.at(-1);
    expect(adapter.dispatched).toHaveLength(1);
    expect(completed?.eventToFirstFeedbackMs).toBe(145);
    expect(completed?.eventToFullConvergenceMs).toBe(145);
  });

  it('attributes command-less feedback to the matching fast-path command', async () => {
    const { clock, adapter, engine } = setup({
      prelight: { targets: { 'lighting.desk': { power: true } } },
    });
    adapter.feedbackDelayMs = 125;
    clock.advanceBy(20);
    const work = engine.handleEvent({
      ...prelightEvent(true, 'stl27l'),
      localReceivedMonotonicAt: 0,
    });
    await flush(12);

    clock.advanceBy(70);
    adapter.externalChange('lighting.desk', { power: true }, haFeedback);
    await flush(12);

    expect(engine.state.timings.at(-1)?.eventToFirstFeedbackMs).toBe(90);
    expect(engine.state.timings.at(-1)?.eventToFullConvergenceMs).toBe(90);
    clock.advanceBy(55);
    await flush(12);
    await work;
    expect(engine.state.timings.at(-1)?.eventToFirstFeedbackMs).toBe(90);
  });

  it('waits for every configured prelight target before reporting convergence', async () => {
    const { clock, adapter, engine } = setup({
      convergenceTimeoutMs: 3_000,
      prelight: {
        targets: {
          'lighting.ceiling': { power: true },
          'lighting.desk': { power: true },
        },
      },
    });
    adapter.feedbackDelayMs = 1_000;
    const work = engine.handleEvent({
      ...prelightEvent(true, 'stl27l'),
      localReceivedMonotonicAt: clock.monotonicNow(),
    });
    await flush(12);
    expect(adapter.dispatched).toHaveLength(2);

    clock.advanceBy(100);
    adapter.externalChange('lighting.desk', { power: true }, haFeedback);
    await flush(12);
    const timing = engine.state.timings.at(-1);
    expect(timing?.feedbackObservedAt).toBeDefined();
    expect(timing?.fullConvergenceAt).toBeUndefined();
    expect(timing?.eventToFullConvergenceMs).toBeUndefined();

    clock.advanceBy(100);
    adapter.externalChange('lighting.ceiling', { power: true }, haFeedback);
    await flush(12);
    expect(engine.state.timings.at(-1)?.eventToFullConvergenceMs).toBe(200);

    clock.advanceBy(800);
    await flush(12);
    await work;
  });

  it('completes confirmed-empty timing from later asynchronous feedback for all lights', async () => {
    const { clock, adapter, engine } = setup({ convergenceTimeoutMs: 2_000 });
    adapter.ignoreNextForTargets.add('lighting.ceiling');
    adapter.ignoreNextForTargets.add('lighting.desk');

    await engine.handlePresence(presenceChanged('confirmed_empty'));
    let timing = engine.state.timings.at(-1);
    expect(timing?.commandDispatchedAt).toBeDefined();
    expect(timing?.feedbackObservedAt).toBeUndefined();
    expect(timing?.fullConvergenceAt).toBeUndefined();

    adapter.externalChange('lighting.ceiling', { power: false }, haFeedback);
    await flush(12);
    expect(engine.state.timings.at(-1)?.fullConvergenceAt).toBeUndefined();

    clock.advanceBy(25);
    adapter.externalChange('lighting.desk', { power: false }, haFeedback);
    await flush(12);
    timing = engine.state.timings.at(-1);
    expect(timing?.feedbackObservedAt).toBeDefined();
    expect(timing?.fullConvergenceAt).toBe(clock.now());
    expect(timing?.eventToFullConvergenceMs).toBe(25);
  });

  it('carries an occupied event through its scheduled convergence retry', async () => {
    const { clock, adapter, engine } = setup({
      retryDelayMs: 100,
      convergenceTimeoutMs: 1_000,
    });
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      localReceivedMonotonicAt: clock.monotonicNow(),
    });
    const timing = engine.state.timings.at(-1);
    expect(timing?.commandDispatchedAt).toBeUndefined();

    clock.advanceBy(100);
    await flush(12);
    expect(
      adapter.dispatched.filter(
        (command) => command.target === 'lighting.desk',
      ),
    ).toHaveLength(2);
    expect(timing?.eventToFirstDispatchMs).toBe(100);
    expect(timing?.eventToFirstFeedbackMs).toBe(100);
    expect(timing?.eventToFullConvergenceMs).toBe(100);
  });

  it('still degrades and cancels an occupied command at the convergence deadline after timing expires', async () => {
    const { clock, adapter, engine } = setup({
      retryDelayMs: 1_000,
      convergenceTimeoutMs: 1_000,
    });
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('occupied'));
    const timing = engine.state.timings.at(-1);
    const command = engine.state.commands.find(
      (entry) => entry.target === 'lighting.desk' && entry.status === 'pending',
    );
    expect(command).toBeDefined();

    clock.advanceBy(1_000);
    await flush(12);

    expect(device(engine)?.availability).toBe('degraded');
    expect(
      engine.state.commands.find((entry) => entry.id === command?.id)?.status,
    ).toBe('cancelled');
    expect(timing?.fullConvergenceAt).toBeUndefined();
    expect(timing?.eventToFullConvergenceMs).toBeUndefined();
  });

  it('drops fast-path feedback correlation after its convergence timeout', async () => {
    const { clock, adapter, engine } = setup({
      convergenceTimeoutMs: 100,
      prelight: { targets: { 'lighting.desk': { power: true } } },
    });
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.handleEvent(prelightEvent(true, 'stl27l'));
    const timing = engine.state.timings.at(-1);
    expect(timing?.eventToFirstDispatchMs).toBe(0);

    clock.advanceBy(100);
    adapter.externalChange('lighting.desk', { power: true });
    await flush(12);
    expect(timing?.feedbackObservedAt).toBeUndefined();
    expect(timing?.fullConvergenceAt).toBeUndefined();
  });

  it('drops fast-path feedback correlation after an adapter dispatch failure', async () => {
    const { adapter, engine } = setup({
      prelight: { targets: { 'lighting.desk': { power: true } } },
    });
    adapter.setAvailable(false);
    await engine.handleEvent(prelightEvent(true, 'stl27l'));
    const timing = engine.state.timings.at(-1);
    expect(timing?.eventToFirstDispatchMs).toBe(0);
    expect(engine.state.commands.at(-1)?.status).toBe('failed');

    adapter.setAvailable(true);
    adapter.externalChange('lighting.desk', { power: true });
    expect(timing?.feedbackObservedAt).toBeUndefined();
    expect(timing?.fullConvergenceAt).toBeUndefined();
  });

  it('drops prelight correlation when occupied presence cancels the prelight', async () => {
    const { clock, adapter, engine } = setup({
      prelight: { targets: { 'lighting.desk': { power: true } } },
    });
    adapter.feedbackDelayMs = 100;
    const prelightWork = engine.handleEvent(prelightEvent(true, 'stl27l'));
    await flush(12);
    const prelightTiming = engine.state.timings.at(-1);

    await engine.handlePresence(presenceChanged('occupied'));
    clock.advanceBy(100);
    await flush(12);
    await prelightWork;

    expect(prelightTiming?.feedbackObservedAt).toBeUndefined();
    expect(prelightTiming?.fullConvergenceAt).toBeUndefined();
  });

  it('keeps prelight ON through preview-off handoff and confirmed occupancy', async () => {
    const room = entryRoom(warmDesk);
    const { clock, adapter, engine } = room;
    await confirmEmpty(room);

    await engine.handleEvent(prelightEvent(true, 'stl27l'));
    await engine.handleEvent(prelightEvent(false, 'stl27l'));
    clock.advanceBy(100);
    await flush(12);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
    });
    expect(adapter.dispatched.map(({ values }) => values)).toEqual([
      { power: true, brightness: 42, colorTemperature: 3000 },
    ]);

    await engine.handlePresence(presenceChanged('occupied', 1));

    expect(adapter.dispatched.map(({ values }) => values)).toEqual([
      { power: true, brightness: 42, colorTemperature: 3000 },
    ]);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
      colorTemperature: 3000,
    });
    expect(hasDiagnostic(engine, 'presence.prelight_feedback_honored')).toBe(
      true,
    );
  });

  it.each(['occupied', 'timeout'] as const)(
    'keeps repeated commandless prelight feedback ON until %s',
    async (ending) => {
      const target = 'lighting.wled_cct';
      const values = {
        power: true as const,
        brightness: 61,
        colorTemperature: 2700,
      };
      const scene = {
        id: 'scene.entry',
        name: 'Entry',
        lighting: { [target]: values, 'lighting.desk': { power: false } },
      };
      const { clock, adapter, engine } = setup({
        deviceIds: [target, 'lighting.desk'],
        scenes: [scene],
        defaultSceneId: scene.id,
        prelight: { targets: {}, maxDurationMs: 5_000 },
      });
      await engine.handlePresence(presenceChanged('confirmed_empty'));
      adapter.dispatched.length = 0;
      await engine.handlePrelight(prelightEvent(true));
      expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
      await engine.handlePrelight(prelightEvent(false));

      // WLED publishes a direct response, then HA events/polls without command IDs.
      for (let second = 0; second < 3; second += 1) {
        clock.advanceBy(1_000);
        adapter.externalChange(target, values, {
          actor: { type: 'home_assistant' },
          source: 'wled.state',
        });
        await flush(12);
      }
      expect(
        adapter.dispatched
          .filter((command) => command.target === target)
          .map(({ values }) => values),
      ).toEqual([values]);

      // The exemption belongs only to the lamps participating in this preview.
      adapter.externalChange('lighting.desk', { power: true });
      await flush(12);
      expect(adapter.dispatched.at(-1)).toMatchObject({
        target: 'lighting.desk',
        values: { power: false },
      });

      if (ending === 'occupied') {
        await engine.handlePresence(presenceChanged('occupied', 1));
        clock.advanceBy(3_000);
      } else {
        clock.advanceBy(2_000);
      }
      await flush(12);
      expect(adapter.observed.get(target)?.power).toBe(ending === 'occupied');
      expect(
        adapter.dispatched
          .filter((command) => command.target === target)
          .map(({ values }) => values),
      ).toEqual(ending === 'occupied' ? [values] : [values, { power: false }]);
      if (ending === 'timeout') {
        adapter.externalChange(target, values);
        await flush(12);
        expect(adapter.dispatched.at(-1)?.values).toEqual({ power: false });
        expect(adapter.observed.get(target)?.power).toBe(false);
      }
    },
  );

  it('uses the pending default scene during first-entry prelight handoff', async () => {
    const scene = {
      id: 'scene.custom_default',
      name: 'Custom default',
      lighting: { 'lighting.desk': { power: true as const, brightness: 32 } },
    };
    const { adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [scene],
      defaultSceneId: scene.id,
      prelight: { targets: {}, maxDurationMs: 1_000 },
    });
    const internals = engine as unknown as {
      defaultSceneOnOccupancy: typeof scene;
    };
    internals.defaultSceneOnOccupancy = scene;
    engine.state.lighting.currentScene = null;
    adapter.externalChange('lighting.desk', { power: false, brightness: 0 });
    await engine.handleEvent(prelightEvent(true));
    await engine.handlePresence(presenceChanged('occupied', 1));

    expect(adapter.dispatched.map(({ values }) => values)).toEqual([
      { power: true, brightness: 32 },
    ]);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 32,
    });
  });

  it('dispatches occupied intent before an in-flight timeout restore completes', async () => {
    const room = entryRoom({ power: true, brightness: 38 });
    const { clock, adapter, engine } = room;
    await confirmEmpty(room);
    await engine.handleEvent(prelightEvent(true));
    await engine.handleEvent(prelightEvent(false));
    adapter.feedbackDelayMs = 500;
    clock.advanceBy(1_000);
    await flush(12);
    expect(adapter.dispatched.at(-1)?.values).toEqual({ power: false });

    const empty = engine.handlePresence(presenceChanged('confirmed_empty', 0));
    const occupied = engine.handlePresence(presenceChanged('occupied', 1));
    expect(engine.state.presence.state).toBe('occupied');
    await flush(12);
    expect(adapter.dispatched.map(({ values }) => values)).toEqual([
      { power: true, brightness: 38 },
      { power: false },
      { power: true, brightness: 38 },
    ]);

    clock.advanceBy(500);
    await flush(12);
    clock.advanceBy(500);
    await flush(12);
    await occupied;
    await empty;

    expect(adapter.dispatched.map(({ values }) => values)).toEqual([
      { power: true, brightness: 38 },
      { power: false },
      { power: true, brightness: 38 },
    ]);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 38,
    });
  });

  it('runs confirmed entry directly through prelight without an intervening OFF', async () => {
    const room = entryRoom(warmDesk);
    const { adapter, engine } = room;
    await confirmEmpty(room);
    await engine.handleEvent(prelightEvent(true, 'stl27l'));
    await engine.handlePresence(presenceChanged('occupied', 1));

    expect(adapter.dispatched.map(({ values }) => values)).toEqual([
      { power: true, brightness: 42, colorTemperature: 3000 },
    ]);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
      colorTemperature: 3000,
    });
  });

  it('hands an accepted prelight command to occupancy without a duplicate ON', async () => {
    const room = entryRoom(warmDesk, {
      retryDelayMs: 100,
      convergenceTimeoutMs: 1_000,
    });
    const { clock, adapter, engine } = room;
    await confirmEmpty(room);
    adapter.ignoreNextForTargets.add('lighting.desk');

    await engine.handleEvent(prelightEvent(true, 'stl27l'));
    expect(engine.state.commands.at(-1)?.status).toBe('pending');
    clock.advanceBy(200);
    await flush(12);

    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(adapter.dispatched).toHaveLength(1);
    adapter.externalChange('lighting.desk', {
      power: true,
      brightness: 42,
      colorTemperature: 3000,
    });
    await flush(12);

    expect(adapter.dispatched).toHaveLength(1);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
      colorTemperature: 3000,
    });
    expect(
      engine.state.commands.some(
        ({ reason }) => reason === 'Confirmed empty: physical off',
      ),
    ).toBe(true);
    engine.dispose();
    expect(clock.pendingTimers()).toBe(0);
  });

  it('hands an identical pending prelight command to an explicitly selected scene', async () => {
    const room = entryRoom(warmDesk, {
      retryDelayMs: 100,
      convergenceTimeoutMs: 1_000,
    });
    const { clock, adapter, engine } = room;
    await confirmEmpty(room);
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.handleEvent(prelightEvent(true));
    clock.advanceBy(200);
    await flush(12);

    await engine.activateScene('scene.entry', user, 'dashboard');
    expect(adapter.dispatched).toHaveLength(1);
    expect(adapter.dispatched[0]?.values).toEqual({
      power: true,
      brightness: 42,
      colorTemperature: 3000,
    });
  });

  it('retries an accepted prelight after a short handoff grace without feedback', async () => {
    const room = entryRoom(
      { power: true, brightness: 42 },
      { retryDelayMs: 10_000, convergenceTimeoutMs: 60_000 },
    );
    const { clock, adapter, engine } = room;
    await confirmEmpty(room);
    adapter.ignoreNextForTargets.add('lighting.desk');

    await engine.handleEvent(prelightEvent(true, 'stl27l'));
    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(adapter.dispatched).toHaveLength(1);

    clock.advanceBy(999);
    await flush(12);
    expect(adapter.dispatched).toHaveLength(1);
    clock.advanceBy(1);
    await flush(12);
    expect(adapter.dispatched).toHaveLength(2);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
    });
  });

  it('cleans accepted prelight tracking when commandless feedback confirms its ledger command', async () => {
    const { adapter, engine } = entryRoom({ power: true, brightness: 42 });
    const internals = engine as unknown as {
      acceptedLightingCommandIds: Set<string>;
      inFlightLightingCommandIds: Set<string>;
    };
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.handleEvent(prelightEvent(true, 'stl27l'));
    const command = engine.state.commands.at(-1)!;
    expect(internals.acceptedLightingCommandIds.has(command.id)).toBe(true);

    adapter.externalChange('lighting.desk', {
      power: true,
      brightness: 42,
    });

    expect(
      engine.state.commands.find(({ id }) => id === command.id)?.status,
    ).toBe('confirmed');
    expect(internals.acceptedLightingCommandIds.has(command.id)).toBe(false);
    expect(internals.inFlightLightingCommandIds.has(command.id)).toBe(false);
  });

  it('retries an unknown prelight delivery after occupancy instead of waiting for command timeout', async () => {
    const { clock, adapter, engine } = entryRoom(
      { power: true },
      { retryDelayMs: 100, convergenceTimeoutMs: 1_000 },
    );
    const dispatch = adapter.dispatch.bind(adapter);
    let failFirstDelivery = true;
    adapter.dispatch = async (command) => {
      if (failFirstDelivery) {
        failFirstDelivery = false;
        throw new LightingDeliveryUnknownError('simulated unknown delivery');
      }
      await dispatch(command);
    };
    await confirmEmpty({ adapter, engine });
    await engine.handleEvent(prelightEvent(true));
    expect(hasDiagnostic(engine, 'command.delivery_unknown')).toBe(true);
    await engine.handlePresence(presenceChanged('occupied', 1));
    clock.advanceBy(100);
    await flush(12);

    expect(adapter.dispatched).toHaveLength(1);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
  });

  it('hands off while prelight feedback is still delayed in the adapter', async () => {
    const room = entryRoom(warmDesk, {
      retryDelayMs: 100,
      convergenceTimeoutMs: 1_000,
    });
    const { clock, adapter, engine } = room;
    await confirmEmpty(room);
    adapter.feedbackDelayMs = 500;

    const prelightWork = engine.handleEvent(prelightEvent(true, 'stl27l'));
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('pending');
    expect(adapter.dispatched).toHaveLength(1);

    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(adapter.dispatched).toHaveLength(1);
    clock.advanceBy(500);
    await flush(12);
    await prelightWork;

    expect(adapter.dispatched).toHaveLength(1);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 42,
      colorTemperature: 3000,
    });
    expect(device(engine)?.effectiveDesired).toMatchObject({
      power: true,
      brightness: 42,
      colorTemperature: 3000,
    });
    engine.dispose();
    expect(clock.pendingTimers()).toBe(0);
  });

  it('restores a false-positive prelight after bounded flutter without command churn', async () => {
    const { clock, adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.entry',
          name: 'Entry',
          lighting: { 'lighting.desk': { power: true, brightness: 40 } },
        },
      ],
      prelight: { targets: {}, maxDurationMs: 1_000 },
    });
    await engine.activateScene('scene.entry', user);
    adapter.observed.set('lighting.desk', { power: false, brightness: 0 });
    device(engine)!.observed = {
      power: false,
      brightness: 0,
    };
    adapter.dispatched.length = 0;
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    adapter.dispatched.length = 0;

    for (const active of [true, false, true, false] as const)
      await engine.handleEvent(prelightEvent(active, 'stl27l'));

    expect(
      adapter.dispatched.filter((command) => command.values.power === true),
    ).toHaveLength(1);
    expect(
      adapter.dispatched.filter((command) => command.values.power === false),
    ).toHaveLength(0);
    clock.advanceBy(1_000);
    await flush(12);

    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(
      adapter.dispatched.filter((command) => command.values.power === false),
    ).toHaveLength(1);
    engine.dispose();
    expect(clock.pendingTimers()).toBe(0);
  });

  it('reasserts a differing final scene after stale prelight feedback without an OFF gap', async () => {
    const prelightScene = {
      id: 'scene.prelight',
      name: 'Prelight',
      lighting: {
        'lighting.desk': {
          power: true as const,
          brightness: 80,
          colorTemperature: 3000,
        },
      },
    };
    const finalScene = {
      id: 'scene.final',
      name: 'Final',
      lighting: {
        'lighting.desk': {
          power: true as const,
          brightness: 35,
          colorTemperature: 3000,
        },
      },
    };
    const { adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [prelightScene, finalScene],
      convergenceTimeoutMs: 5_000,
      prelight: { targets: {}, maxDurationMs: 1_000 },
    });
    await engine.activateScene(prelightScene.id, user);
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    adapter.dispatched.length = 0;
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.handleEvent(prelightEvent(true, 'stl27l'));

    await engine.activateScene(finalScene.id, user);
    expect(adapter.dispatched.map(({ values }) => values)).toEqual([
      { power: true, brightness: 80, colorTemperature: 3000 },
      { power: true, brightness: 35, colorTemperature: 3000 },
    ]);
    expect(
      adapter.dispatched.some((command) => command.values.power === false),
    ).toBe(false);

    adapter.externalChange('lighting.desk', {
      power: true,
      brightness: 80,
      colorTemperature: 3000,
    });
    await flush(12);

    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 35,
      colorTemperature: 3000,
    });
    expect(
      adapter.dispatched.some((command) => command.values.power === false),
    ).toBe(false);
  });

  it('drops an unfinished presence correlation when a new scene supersedes it', async () => {
    const { clock, adapter, engine } = setup({
      retryDelayMs: 500,
      convergenceTimeoutMs: 2_000,
    });
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('occupied'));
    const presenceTiming = engine.state.timings.at(-1);
    expect(presenceTiming?.eventToFirstDispatchMs).toBeUndefined();

    await engine.activateScene('scene.movie', user);
    clock.advanceBy(500);
    await flush(12);
    expect(presenceTiming?.eventToFirstDispatchMs).toBeUndefined();
    expect(presenceTiming?.feedbackObservedAt).toBeUndefined();
    expect(presenceTiming?.fullConvergenceAt).toBeUndefined();
  });

  it('turns an external brightness change into a property override only', async () => {
    const { adapter, engine } = setup();
    await engine.activateScene('scene.cozy', user);
    adapter.externalChange(
      'lighting.desk',
      { brightness: 47 },
      {
        actor: { type: 'physical_remote', id: 'desk-remote' },
        source: 'remote',
      },
    );
    const desk = device(engine);
    expect(desk?.effectiveDesired.brightness).toBe(47);
    expect(desk?.ownership.brightness?.kind).toBe('override');
    if (desk?.ownership.brightness?.kind === 'override') {
      expect(desk.ownership.brightness.actor.type).toBe('physical_remote');
      expect(desk.ownership.brightness.source).toBe('remote');
    }
    expect(desk?.ownership.power?.kind).toBe('scene');
    expect(desk?.ownership.colorTemperature?.kind).toBe('scene');
    expect(desk?.observed.brightness).toBe(47);
    expect(hasDiagnostic(engine, 'lighting.override')).toBe(true);
  });

  it('clears old property overrides when a new scene takes control', async () => {
    const { adapter, engine } = setup();
    await engine.activateScene('scene.cozy', user);
    adapter.externalChange('lighting.desk', { brightness: 47 });
    await engine.activateScene('scene.movie', user);
    const desk = device(engine);
    expect(desk?.ownership.brightness?.kind).toBe('scene');
    expect(desk?.effectiveDesired.brightness).toBe(0);
    expect(desk?.observed.brightness).toBe(47);
    expect(desk?.observed.power).toBe(false);
    expect(engine.state.lighting.currentScene).toBe('scene.movie');
  });

  it('reapply clears an external override and restores the current baseline', async () => {
    const { adapter, engine } = setup();
    await engine.activateScene('scene.cozy', user);
    adapter.externalChange('lighting.desk', { brightness: 47 });
    await engine.reapplyScene(user);
    expect(device(engine)?.effectiveDesired.brightness).toBe(30);
    expect(device(engine)?.ownership.brightness?.kind).toBe('scene');
    expect(adapter.observed.get('lighting.desk')?.brightness).toBe(30);
  });

  it('retries ignored commands with backoff and cancels old work on a newer scene', async () => {
    const { clock, adapter, engine } = setup({
      retryDelayMs: 500,
      convergenceTimeoutMs: 5_000,
    });
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.activateScene('scene.cozy', user);
    const oldRevision = engine.state.lighting.sceneRevision;
    expect(device(engine)?.observed.brightness).toBeUndefined();
    expect(
      adapter.dispatched.filter(
        (command) => command.target === 'lighting.desk',
      ),
    ).toHaveLength(1);
    clock.advanceBy(500);
    await flush(12);
    expect(
      adapter.dispatched.filter(
        (command) => command.target === 'lighting.desk',
      ),
    ).toHaveLength(2);
    expect(device(engine)?.observed.brightness).toBe(30);
    const deskCommands = engine.state.commands.filter(
      (command) => command.target === 'lighting.desk',
    );
    expect(deskCommands[0]?.status).toBe('superseded');
    expect(deskCommands[1]?.status).toBe('confirmed');
    const oldCommandCount = engine.state.commands.filter(
      (command) => command.revision === oldRevision,
    ).length;
    await engine.activateScene('scene.movie', user);
    clock.advanceBy(1_000);
    await flush(12);
    expect(engine.state.lighting.sceneRevision).toBe(oldRevision + 1);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(
      engine.state.commands.filter(
        (command) => command.revision === oldRevision,
      ),
    ).toHaveLength(oldCommandCount);
  });

  it('cancels a scheduled retry when a newer scene is selected', async () => {
    const { clock, adapter, engine } = setup({ retryDelayMs: 2_000 });
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.activateScene('scene.cozy', user);
    const oldRevision = engine.state.lighting.sceneRevision;
    const oldCount = engine.state.commands.filter(
      (command) => command.revision === oldRevision,
    ).length;
    await engine.activateScene('scene.movie', user);
    clock.advanceBy(10_000);
    await flush(12);
    expect(
      engine.state.commands.filter(
        (command) => command.revision === oldRevision,
      ),
    ).toHaveLength(oldCount);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(
      engine.state.commands.some(
        (command) =>
          command.revision === oldRevision && command.status === 'pending',
      ),
    ).toBe(false);
  });

  it('marks an unavailable device degraded after timeout and allows recovery reconciliation', async () => {
    const { clock, adapter, engine } = await unreachableCozy();
    expect(device(engine)?.availability).toBe('unavailable');
    expect(device(engine)?.ownership.brightness?.kind).toBe('scene');
    expect(hasDiagnostic(engine, 'lighting.override')).toBe(false);
    await degrade(clock, engine);
    adapter.setAvailable(true);
    await engine.deviceBecameAvailable('lighting.desk');
    expect(device(engine)?.availability).toBe('available');
    expect(adapter.observed.get('lighting.desk')?.brightness).toBe(30);
  });

  it('starts a fresh bounded scene attempt when lighting feedback recovers a device', async () => {
    const { clock, adapter, engine } = await unreachableCozy();
    await degrade(clock, engine);

    const dispatchCount = adapter.dispatched.length;
    adapter.setAvailable(true);
    adapter.externalChange('lighting.desk', { power: false });
    await flush(12);

    expect(adapter.dispatched.length).toBeGreaterThan(dispatchCount);
    expect(adapter.dispatched.at(-1)).toMatchObject({
      target: 'lighting.desk',
      values: expect.objectContaining({ power: true }),
    });
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
    expect(device(engine)?.availability).toBe('available');
  });

  it('keeps another light degraded when only one light recovers', async () => {
    const { clock, adapter, engine } = await unreachableCozy({
      deviceIds: ['lighting.ceiling', 'lighting.desk'],
      scenes: [
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: {
            'lighting.ceiling': { power: true },
            'lighting.desk': { power: true },
          },
        },
      ],
    });
    await degrade(clock, engine);

    adapter.setAvailable(true);
    adapter.externalChange('lighting.ceiling', { power: false });
    await flush(12);

    expect(device(engine, 'lighting.ceiling')?.availability).toBe('available');
    expect(device(engine)?.availability).toBe('degraded');
  });

  it('retries a degraded light when a new scene revision is selected', async () => {
    const { clock, adapter, engine } = await unreachableCozy({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: { 'lighting.desk': { power: true, brightness: 30 } },
        },
        {
          id: 'scene.focus',
          name: 'Focus',
          lighting: { 'lighting.desk': { power: true, brightness: 80 } },
        },
      ],
    });
    await degrade(clock, engine);

    adapter.setAvailable(true);
    const before = adapter.dispatched.length;
    await engine.activateScene('scene.focus', user);

    expect(adapter.dispatched.length).toBeGreaterThan(before);
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 80,
    });
    expect(device(engine)?.availability).toBe('available');
  });

  it('restarts only the explicitly adjusted degraded light', async () => {
    const { clock, adapter, engine } = await unreachableCozy({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: { 'lighting.desk': { power: true, brightness: 30 } },
        },
      ],
    });
    await degrade(clock, engine);

    adapter.setAvailable(true);
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.setLighting('lighting.desk', { brightness: 50 }, dashboard);
    expect(device(engine)?.availability).toBe('available');
    clock.advanceBy(250);
    await flush(12);

    expect(adapter.observed.get('lighting.desk')?.brightness).toBe(50);
  });

  it('restores current intent when feedback from an older delayed scene arrives late', async () => {
    const { clock, adapter, engine } = setup();
    adapter.feedbackDelayMs = 1_000;
    const oldSceneWork = engine.activateScene(
      'scene.cozy',
      user,
      'web',
      'request-old',
    );
    const oldRevision = engine.state.lighting.sceneRevision;
    adapter.feedbackDelayMs = 100;
    const currentSceneWork = engine.activateScene(
      'scene.movie',
      user,
      'hub',
      'request-current',
    );
    await flush(12);
    clock.advanceBy(100);
    await flush(12);
    await currentSceneWork;
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    clock.advanceBy(900);
    await flush(12);
    await oldSceneWork;
    await flush(12);
    clock.advanceBy(100);
    await flush(12);
    expect(engine.state.lighting.sceneRevision).toBe(oldRevision + 1);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(device(engine)?.ownership.power?.kind).toBe('scene');
    expect(hasDiagnostic(engine, 'command.stale_feedback')).toBe(true);
    const currentCommands = engine.state.commands.filter(
      (command) => command.revision === oldRevision + 1,
    );
    expect(
      currentCommands.every((command) => command.actor.type === 'user'),
    ).toBe(true);
    expect(
      currentCommands.every(
        (command) => command.requestId === 'request-current',
      ),
    ).toBe(true);
  });

  it('turns lights off on confirmed empty while retaining scene and overrides for a quick return', async () => {
    const { clock, adapter, engine } = setup({ continuityMs: 10_000 });
    await engine.activateScene('scene.cozy', user);
    adapter.externalChange('lighting.desk', { brightness: 47 });
    await engine.handlePresence(presenceChanged('occupied', 1));
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    const exitTiming = engine.state.timings.at(-1);
    expect(exitTiming?.commandDispatchedAt).toBeDefined();
    expect(exitTiming?.feedbackObservedAt).toBeDefined();
    expect(exitTiming?.fullConvergenceAt).toBeDefined();
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(device(engine)?.effectiveDesired.brightness).toBe(47);
    expect(device(engine)?.ownership.brightness?.kind).toBe('override');
    clock.advanceBy(5_000);
    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(true);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
    expect(adapter.observed.get('lighting.desk')?.brightness).toBe(47);
    const occupiedTiming = engine.state.timings.at(-1);
    expect(occupiedTiming?.eventId).toMatch(/^presence-/);
    expect(occupiedTiming?.commandDispatchedAt).toBeDefined();
    expect(occupiedTiming?.feedbackObservedAt).toBeDefined();
    expect(occupiedTiming?.fullConvergenceAt).toBeDefined();
  });

  it('continues a confirmed-empty off retry after presence becomes unknown', async () => {
    const { clock, adapter, engine } = setup({ retryDelayMs: 500 });
    await engine.activateScene('scene.cozy', user);
    adapter.ignoreNextForTargets.add('lighting.desk');
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    await engine.handlePresence(presenceChanged('unknown', null));

    clock.advanceBy(500);
    await flush(12);

    expect(engine.state.presence.state).toBe('unknown');
    expect(
      adapter.dispatched.filter(
        (command) =>
          command.target === 'lighting.desk' && command.values.power === false,
      ),
    ).toHaveLength(2);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
  });

  it('corrects a lighting power-on observation while still physically empty through unknown', async () => {
    const { adapter, engine } = setup();
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    await engine.handlePresence(presenceChanged('unknown', null));

    adapter.externalChange('lighting.desk', { power: true });

    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(device(engine)?.ownership.power?.kind).toBe('scene');
  });

  it('does not treat unknown as empty or clear continuity memory', async () => {
    const { adapter, engine } = setup({ continuityMs: 10_000 });
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('occupied', 1));
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    const expiration = engine.state.presence.continuityExpiresAt;
    const commandsBeforeUnknown = engine.state.commands.length;
    await engine.handlePresence(presenceChanged('unknown'));
    expect(engine.state.presence.continuityExpiresAt).toBe(expiration);
    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(engine.state.commands).toHaveLength(commandsBeforeUnknown);
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(true);
    expect(hasDiagnostic(engine, 'presence.returned')).toBe(true);
  });

  it('does not start a new empty continuity window after an unknown gap', async () => {
    const { clock, adapter, engine } = setup({ continuityMs: 10_000 });
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('occupied', 1));
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));

    const originalExpiry = engine.state.presence.continuityExpiresAt;
    const timingCount = engine.state.timings.length;
    const commandCount = engine.state.commands.length;
    clock.advanceBy(4_000);
    await engine.handlePresence(presenceChanged('unknown'));
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));

    expect(engine.state.presence.continuityExpiresAt).toBe(originalExpiry);
    expect(engine.state.timings).toHaveLength(timingCount);
    expect(engine.state.commands).toHaveLength(commandCount);
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
  });

  it('treats occupied through unknown to confirmed empty as a real exit', async () => {
    const { clock, engine } = setup({ continuityMs: 10_000 });
    await engine.handlePresence(presenceChanged('occupied', 1));
    clock.advanceBy(4_000);
    await engine.handlePresence(presenceChanged('unknown'));
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));

    expect(engine.state.presence.continuityExpiresAt).toBe(
      clock.now() + 10_000,
    );
    expect(hasDiagnostic(engine, 'presence.empty')).toBe(true);
  });

  it('expires continuity on time while unknown and keeps the remembered lighting', async () => {
    const { clock, engine } = setup({ continuityMs: 1_000 });
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    const expiration = engine.state.presence.continuityExpiresAt;
    await engine.handlePresence(presenceChanged('unknown'));
    const snapshot = engine.stream.resume(null, engine.state);
    expect(snapshot.kind).toBe('snapshot');
    if (snapshot.kind !== 'snapshot')
      throw new Error('Expected state snapshot');

    const updates: Parameters<typeof applyStateUpdate>[1][] = [];
    const unsubscribe = engine.stream.subscribe((update) =>
      updates.push(update),
    );
    clock.advanceBy(1_000);

    expect(engine.state.presence.state).toBe('unknown');
    expect(expiration).toBe(clock.now());
    expect(engine.state.presence.continuityExpiresAt).toBeNull();
    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(device(engine, 'lighting.ceiling')?.effectiveDesired).not.toEqual(
      {},
    );
    const expiryUpdate = updates.find((update) =>
      update.patch.diagnostics?.some(
        (diagnostic) => diagnostic.kind === 'continuity.expired',
      ),
    );
    expect(expiryUpdate?.domains).toEqual(
      expect.arrayContaining(['presence', 'diagnostics']),
    );
    expect(
      expiryUpdate && applyStateUpdate(snapshot.state, expiryUpdate),
    ).toEqual(engine.state);

    unsubscribe();
  });

  it('restores the last scene and its adjustments after a long absence, not the default', async () => {
    const { clock, adapter, engine } = setup({
      continuityMs: 1_000,
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.default',
          name: 'Default',
          lighting: { 'lighting.desk': { power: true, brightness: 55 } },
        },
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: { 'lighting.desk': { power: true, brightness: 20 } },
        },
      ],
      defaultSceneId: 'scene.default',
    });
    await engine.activateScene('scene.cozy', user);
    adapter.externalChange('lighting.desk', { brightness: 47 });
    await engine.handlePresence(presenceChanged('occupied', 1));
    await engine.handlePresence(presenceChanged('confirmed_empty', 0));

    clock.advanceBy(6 * 60 * 60_000);
    await flush(12);
    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(engine.defaultScenePending).toBe(false);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);

    await engine.handlePresence(presenceChanged('occupied', 1));

    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 47,
    });
  });

  it.each([
    {
      id: 'scene.all_off',
      name: 'All off',
      lighting: {
        'lighting.ceiling': { power: false },
        'lighting.desk': { power: false },
      },
    },
    {
      id: 'scene.sleep',
      name: 'Sleep',
      lighting: {
        'lighting.ceiling': { power: false },
        'lighting.desk': { power: true, brightness: 2 },
      },
    },
  ])(
    'retains explicit $id semantics after continuity expiry',
    async (scene) => {
      const { clock, adapter, engine } = setup({
        continuityMs: 1_000,
        scenes: [
          {
            id: 'scene.default',
            name: 'Default',
            lighting: {
              'lighting.ceiling': { power: true, brightness: 60 },
              'lighting.desk': { power: true, brightness: 55 },
            },
          },
          scene,
        ],
        defaultSceneId: 'scene.default',
      });
      await engine.activateScene(scene.id, user);
      await engine.handlePresence(presenceChanged('confirmed_empty', 0));
      clock.advanceBy(1_000);
      await flush(12);

      expect(engine.state.lighting.currentScene).toBe(scene.id);
      expect(engine.defaultScenePending).toBe(false);
      await engine.handlePresence(presenceChanged('occupied', 1));
      expect(engine.state.lighting.currentScene).toBe(scene.id);
      if (scene.id === 'scene.all_off') {
        expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
        expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
      } else {
        expect(adapter.observed.get('lighting.desk')).toMatchObject({
          power: true,
          brightness: 2,
        });
        expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
      }
    },
  );

  it('retains an explicit sleep scene from an expired persisted intent', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.default',
          name: 'Default',
          lighting: { 'lighting.desk': { power: true, brightness: 60 } },
        },
        {
          id: 'scene.sleep',
          name: 'Sleep',
          lighting: { 'lighting.desk': { power: true, brightness: 2 } },
        },
      ],
      defaultSceneId: 'scene.default',
      restoredLightingIntent: {
        currentScene: 'scene.sleep',
        sceneRevision: 4,
        continuityExpiresAt: NOON - 1,
        devices: {
          'lighting.desk': {
            baselineDesired: { power: true, brightness: 2 },
            effectiveDesired: { power: true, brightness: 17 },
            ownership: {
              power: { kind: 'scene', revision: 4 },
              brightness: {
                kind: 'override',
                actor: user,
                reason: 'temporary',
                createdAt: NOON - 100,
              },
            },
          },
        },
      },
    });

    expect(engine.state.lighting.currentScene).toBe('scene.sleep');
    expect(engine.defaultScenePending).toBe(false);
    expect(device(engine)?.effectiveDesired).toEqual({
      power: true,
      brightness: 17,
    });
    expect(adapter.dispatched).toEqual([]);
    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(adapter.observed.get('lighting.desk')).toMatchObject({
      power: true,
      brightness: 17,
    });
  });

  it('reasserts an expired persisted all-off scene during unknown state seeding', async () => {
    const { adapter, engine } = setup({
      deviceIds: ['lighting.desk'],
      scenes: [
        {
          id: 'scene.all_off',
          name: 'All off',
          lighting: { 'lighting.desk': { power: false } },
        },
      ],
      restoredLightingIntent: {
        currentScene: 'scene.all_off',
        sceneRevision: 4,
        continuityExpiresAt: NOON - 1,
        devices: {
          'lighting.desk': {
            baselineDesired: { power: false },
            effectiveDesired: { power: false },
            ownership: { power: { kind: 'scene', revision: 4 } },
          },
        },
      },
    });

    adapter.externalChange('lighting.desk', { power: true });
    await flush(12);

    expect(engine.state.presence.state).toBe('unknown');
    expect(adapter.dispatched).toContainEqual(
      expect.objectContaining({
        target: 'lighting.desk',
        values: { power: false },
      }),
    );
  });

  it('activates the default on a night entry and keeps it through dawn', async () => {
    const { clock, adapter, engine } = setup(
      {
        deviceIds: ['lighting.ceiling'],
        scenes: [
          {
            id: 'scene.default',
            name: 'Default',
            lighting: { 'lighting.ceiling': { power: true, brightness: 60 } },
          },
        ],
        defaultSceneId: 'scene.default',
      },
      '2026-09-30T05:55:00+02:00',
    );
    await engine.handlePresence(presenceChanged('occupied', 1));
    clock.advanceBy(5 * 60_000);
    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(engine.defaultScenePending).toBe(false);
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(true);
    expect(adapter.dispatched).toHaveLength(1);

    await engine.handlePresence(presenceChanged('confirmed_empty', 0));
    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(engine.state.lighting.currentScene).toBe('scene.default');
    expect(engine.defaultScenePending).toBe(false);
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(true);
  });

  it.each([
    ['cancels the continuity expiry when occupied returns before', 999],
    ['ends the visit exactly at', 1_000],
  ])('%s the deadline and keeps the lighting', async (_name, awayMs) => {
    const { clock, adapter, engine } = setup({ continuityMs: 1_000 });
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    clock.advanceBy(awayMs);
    await engine.handlePresence(presenceChanged('occupied', 1));
    clock.advanceBy(1_000 - awayMs);

    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(engine.state.presence.continuityExpiresAt).toBeNull();
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(true);
    expect(hasDiagnostic(engine, 'continuity.expired')).toBe(awayMs === 1_000);
  });

  it('cancels the continuity expiry when the engine is disposed', async () => {
    const { clock, engine } = setup({ continuityMs: 1_000 });
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    const revision = engine.state.revision;
    engine.dispose();
    clock.advanceBy(1_000);

    expect(engine.state.revision).toBe(revision);
    expect(engine.state.lighting.currentScene).toBe('scene.cozy');
    expect(hasDiagnostic(engine, 'continuity.expired')).toBe(false);
  });

  it('does not shut off the room or create a new visit for occupied-to-unknown recovery', async () => {
    const { adapter, engine } = setup();
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('occupied', 1));
    const sceneRevision = engine.state.lighting.sceneRevision;
    const commandCount = engine.state.commands.length;
    await engine.handlePresence(presenceChanged('unknown', null));
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(true);
    expect(engine.state.presence.continuityExpiresAt).toBeNull();
    expect(engine.state.commands).toHaveLength(commandCount);
    await engine.handlePresence(presenceChanged('occupied', 1));
    expect(engine.state.lighting.sceneRevision).toBe(sceneRevision);
    expect(hasDiagnostic(engine, 'presence.returned')).toBe(false);
  });

  it('keeps event revisions monotonic and resyncs clients after history gaps', async () => {
    const { engine } = setup({ stateHistoryLimit: 2 });
    const deliveries: number[] = [];
    const snapshot = engine.stream.resume(null, engine.state);
    expect(snapshot.kind).toBe('snapshot');
    const updates: Parameters<typeof applyStateUpdate>[1][] = [];
    const unsubscribe = engine.stream.subscribe((update) => {
      deliveries.push(update.revision);
      updates.push(update);
    });
    await engine.activateScene('scene.cozy', user);
    await engine.handlePresence(presenceChanged('occupied'));
    expect(
      deliveries.every(
        (revision, index) => index === 0 || revision > deliveries[index - 1]!,
      ),
    ).toBe(true);
    // Updates stay partial; a fast-path entry publishes its presence/session
    // change together with the commands it dispatched.
    expect(
      updates.every(
        (update) =>
          update.domains.length > 0 && Object.keys(update.patch).length <= 6,
      ),
    ).toBe(true);
    if (snapshot.kind === 'snapshot') {
      const rebuilt = updates.reduce(applyStateUpdate, snapshot.state);
      expect(rebuilt).toEqual(engine.state);
    }
    const caughtUp = engine.stream.resume(engine.state.revision, engine.state);
    expect(caughtUp.kind).toBe('updates');
    if (caughtUp.kind === 'updates') expect(caughtUp.updates).toEqual([]);
    const gap = engine.stream.resume(0, engine.state);
    expect(gap.kind).toBe('snapshot');
    unsubscribe();
  });

  it('validates capability inputs and returns typed operation results', async () => {
    const { engine } = setup();
    const capabilities = new CapabilityRegistry(engine);
    await expect(
      capabilities.invoke(
        'lighting.activateScene',
        { sceneId: 'missing' },
        { actor: user },
      ),
    ).rejects.toThrow('scene_not_found');
    await expect(
      capabilities.invoke(
        'lighting.set',
        { target: 'lighting.desk', values: { brightness: 101 } },
        { actor: user },
      ),
    ).rejects.toThrow();
    const response = await capabilities.invoke(
      'lighting.activateScene',
      { sceneId: 'scene.cozy' },
      {
        actor: user,
        source: 'test',
        requestId: 'req-1',
        reason: 'direct user intent',
      },
    );
    expect(response).toEqual({ sceneRevision: 1 });
    expect(engine.state.commands[0]?.requestId).toBe('req-1');
  });
});
