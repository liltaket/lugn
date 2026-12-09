import { describe, expect, it } from 'vitest';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import {
  LugnEngine,
  type EngineOptions,
} from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import type { LightingScene } from '../src/core/schemas.js';
import {
  disposeEnginesAfterEach,
  presenceChanged,
} from './support/lighting.js';

const engines = disposeEnginesAfterEach();
const targets = ['lighting.ceiling', 'lighting.desk'];
const full: LightingScene = {
  id: 'scene.full',
  name: 'Full',
  lighting: {
    'lighting.ceiling': { power: true, brightness: 60, colorTemperature: 2700 },
    'lighting.desk': { power: true, brightness: 20, colorTemperature: 2700 },
  },
};
const partial: LightingScene = {
  id: 'scene.partial',
  name: 'Desk only',
  lighting: {
    'lighting.desk': { power: true, brightness: 80, colorTemperature: 4000 },
  },
};
const off: LightingScene = {
  id: 'scene.all_off',
  name: 'Off',
  lighting: Object.fromEntries(targets.map((id) => [id, { power: false }])),
};
function setup() {
  const clock = new FakeClock(Date.parse('2026-10-04T12:00:00+02:00'));
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = start(clock, {
    adapter,
    scenes: [full, partial, off],
    defaultSceneId: full.id,
  });
  return { clock, adapter, engine };
}
/** An engine over both targets, disposed after the test. */
function start(clock: FakeClock, options: EngineOptions) {
  const engine = new LugnEngine(clock, { deviceIds: targets, ...options });
  engines.push(engine);
  return engine;
}
const presence = (engine: LugnEngine, state: 'occupied' | 'confirmed_empty') =>
  engine.handlePresence(presenceChanged(state));
const ceiling = (engine: LugnEngine) =>
  engine.state.lighting.devices['lighting.ceiling']!;
const ceilingActivationHold = (
  holds: ReadonlyArray<{ target: string; scope: string }> = [],
) =>
  holds.find(
    (hold) =>
      hold.target === 'lighting.ceiling' &&
      hold.scope === 'lighting.activation',
  );

describe('preset intent boundaries', () => {
  it('retains a deleted active sleep preset through an expired restart', async () => {
    const clock = new FakeClock(Date.parse('2026-10-04T12:00:00+02:00'));
    const sleep: LightingScene = {
      id: 'scene.sleep',
      name: 'Sleep',
      lighting: {
        'lighting.ceiling': { power: false },
        'lighting.desk': { power: true, brightness: 6, colorTemperature: 2700 },
      },
    };
    const engine = start(clock, {
      scenes: [full, sleep, off],
      defaultSceneId: full.id,
      continuityMs: 1000,
    });
    await engine.activateScene(sleep.id, { type: 'user' });
    await presence(engine, 'confirmed_empty');
    engine.deleteSceneDefinition(sleep.id);
    const snapshot = engine.getLightingIntentSnapshot();
    const restoredClock = new FakeClock(clock.now() + 1001);
    const adapter = new SimulatedLightingAdapter(restoredClock);
    const restored = start(restoredClock, {
      adapter,
      scenes: [full, off],
      defaultSceneId: full.id,
      restoredLightingIntent: snapshot,
      preserveRestoredSceneIds: [sleep.id],
    });
    expect(restored.state.lighting.currentScene).toBeNull();
    expect(restored.getLightingIntentSnapshot().appliedScene?.id).toBe(
      sleep.id,
    );
    expect(
      restored.state.lighting.devices['lighting.desk']?.effectiveDesired
        .brightness,
    ).toBe(6);
    await presence(restored, 'occupied');
    expect(adapter.observed.get('lighting.desk')?.brightness).toBe(6);
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
  });
  it.each(['legacy', 'save-crash', 'current'])(
    'saving an active managed preset does not apply its edits after %s restart',
    async (mode) => {
      const { engine, clock } = setup();
      await engine.activateScene(full.id, { type: 'user' });
      const beforeSave = engine.getLightingIntentSnapshot();
      const edited = {
        ...full,
        lighting: {
          'lighting.ceiling': {
            power: true,
            brightness: 80,
            colorTemperature: 4000,
          },
          'lighting.desk': {
            power: true,
            brightness: 80,
            colorTemperature: 4000,
          },
        },
      };
      engine.saveSceneDefinition(edited);
      const snapshot =
        mode === 'current' ? engine.getLightingIntentSnapshot() : beforeSave;
      if (mode === 'legacy') delete snapshot.appliedScene;
      const adapter = new SimulatedLightingAdapter(clock);
      const restored = start(clock, {
        scenes: [edited, partial, off],
        adapter,
        restoredLightingIntent: snapshot,
        preserveRestoredSceneIds: [full.id],
      });
      expect(ceiling(restored).effectiveDesired).toEqual(
        full.lighting['lighting.ceiling'],
      );
      expect(adapter.dispatched).toHaveLength(0);
      await presence(restored, 'occupied');
      expect(
        adapter.dispatched.find(
          (command) => command.target === 'lighting.ceiling',
        )?.values,
      ).toEqual(full.lighting['lighting.ceiling']);
      await restored.reapplyScene({ type: 'user' });
      expect(ceiling(restored).effectiveDesired).toEqual(
        edited.lighting['lighting.ceiling'],
      );
    },
  );

  it('keeps existing configuration preset migration for unmanaged IDs', async () => {
    const { engine, clock } = setup();
    await engine.activateScene(full.id, { type: 'user' });
    const edited = {
      ...full,
      lighting: {
        'lighting.ceiling': {
          power: true,
          brightness: 80,
          colorTemperature: 4000,
        },
      },
    };
    const restored = start(clock, {
      scenes: [edited, off],
      restoredLightingIntent: engine.getLightingIntentSnapshot(),
    });
    expect(ceiling(restored).effectiveDesired).toEqual(
      edited.lighting['lighting.ceiling'],
    );
  });

  it('carries omitted scene intent through a partial activation, restart and return', async () => {
    const { engine, adapter, clock } = setup();
    await engine.activateScene(full.id, { type: 'user' });
    const count = adapter.dispatched.length;
    const revision = await engine.activateScene(partial.id, { type: 'user' });
    expect(ceiling(engine).effectiveDesired).toEqual(
      full.lighting['lighting.ceiling'],
    );
    expect(ceiling(engine).ownership.brightness).toEqual({
      kind: 'scene',
      revision,
    });
    expect(
      adapter.dispatched
        .slice(count)
        .some((command) => command.target === 'lighting.ceiling'),
    ).toBe(false);
    await presence(engine, 'confirmed_empty');
    await presence(engine, 'occupied');
    expect(adapter.observed.get('lighting.ceiling')).toEqual(
      full.lighting['lighting.ceiling'],
    );
    const restoredAdapter = new SimulatedLightingAdapter(clock);
    const restored = start(clock, {
      scenes: [full, partial, off],
      adapter: restoredAdapter,
      restoredLightingIntent: engine.getLightingIntentSnapshot(),
      preserveRestoredSceneIds: [partial.id],
    });
    await presence(restored, 'occupied');
    expect(restoredAdapter.observed.get('lighting.ceiling')).toEqual(
      full.lighting['lighting.ceiling'],
    );
  });

  it('keeps omitted manual ownership and off activation holds across partial activation and restart', async () => {
    const { engine, clock } = setup();
    await engine.activateScene(off.id, { type: 'user', id: 'manual-off' });
    const ceilingHold = ceilingActivationHold(
      engine.getLightingIntentSnapshot().activationHolds,
    );
    await engine.setLighting(
      'lighting.ceiling',
      { brightness: 37 },
      { actor: { type: 'user', id: 'manual-level' }, source: 'test' },
    );
    const original = structuredClone(ceiling(engine));
    await engine.activateScene(partial.id, { type: 'user' });
    expect(ceiling(engine).effectiveDesired).toEqual(original.effectiveDesired);
    expect(ceiling(engine).ownership.brightness).toEqual(
      original.ownership.brightness,
    );
    expect(ceilingActivationHold(engine.state.intent.holds)).toMatchObject(
      ceilingHold!,
    );
    expect(
      engine.state.intent.holds.some(
        (hold) =>
          hold.target === 'lighting.desk' &&
          hold.scope === 'lighting.activation',
      ),
    ).toBe(false);
    const restored = start(clock, {
      scenes: [full, partial, off],
      restoredLightingIntent: engine.getLightingIntentSnapshot(),
      preserveRestoredSceneIds: [partial.id],
    });
    expect(ceilingActivationHold(restored.state.intent.holds)).toMatchObject(
      ceilingHold!,
    );
    await presence(restored, 'occupied');
    expect(ceiling(restored).effectiveDesired.power).toBe(false);
    await restored.activateScene(off.id, { type: 'user' });
    expect(
      Object.values(restored.state.lighting.devices).every(
        (device) => device.effectiveDesired.power === false,
      ),
    ).toBe(true);
  });

  it('does not turn omitted remembered lights on when activating a partial preset in an empty room', async () => {
    const { engine, adapter, clock } = setup();
    await engine.activateScene(full.id, { type: 'user' });
    await presence(engine, 'confirmed_empty');
    const count = adapter.dispatched.length;
    await engine.activateScene(partial.id, { type: 'user' });
    clock.advanceBy(10_000);
    await Promise.resolve();
    expect(
      adapter.dispatched
        .slice(count)
        .some(
          (command) =>
            command.target === 'lighting.ceiling' &&
            command.values.power === true,
        ),
    ).toBe(false);
    expect(adapter.observed.get('lighting.ceiling')?.power).toBe(false);
    expect(ceiling(engine).effectiveDesired).toEqual(
      full.lighting['lighting.ceiling'],
    );
    await presence(engine, 'occupied');
    expect(adapter.observed.get('lighting.ceiling')).toEqual(
      full.lighting['lighting.ceiling'],
    );
  });
});
