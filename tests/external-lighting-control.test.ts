import { describe, expect, it } from 'vitest';
import { LightingDeliveryUnknownError } from '../src/adapters/simulated-lighting.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import type { EngineOptions } from '../src/application/lugn-engine.js';
import type { Presence } from '../src/core/schemas.js';
import { flush } from './support/async.js';
import {
  disposeEnginesAfterEach,
  presenceChanged,
  simulatedRoom,
  testUser as user,
} from './support/lighting.js';

const engines = disposeEnginesAfterEach();
function setup(options: Omit<EngineOptions, 'adapter'> = {}) {
  const room = simulatedRoom(
    { defaultSceneId: 'scene.cozy', ...options },
    1000,
  );
  engines.push(room.engine);
  return {
    ...room,
    desk: () => room.engine.state.lighting.devices['lighting.desk']!,
    presence: (presence: Presence, personCount?: number) =>
      room.engine.handlePresence(presenceChanged(presence, personCount)),
  };
}

describe('explicit external lighting ownership', () => {
  it('revokes delayed external activation at exit while retaining logical ownership', async () => {
    const { engine, desk, presence } = setup();
    await presence('occupied');
    const id = await engine.beginExternalLightingControl(
      'lighting.desk',
      user,
      'govee',
      false,
    );
    expect(desk().externalControl?.canActivate).toBe(true);
    await presence('confirmed_empty');
    expect(desk().externalControl).toMatchObject({ id, canActivate: false });
    await presence('occupied');
    expect(desk().externalControl?.canActivate).toBe(false);
  });

  it('grants a new manual selection while already empty without restoring an old grant', async () => {
    const { engine, desk, presence } = setup();
    await presence('confirmed_empty');
    await engine.beginExternalLightingControl(
      'lighting.desk',
      user,
      'govee',
      false,
    );
    await presence('confirmed_empty');
    expect(desk().externalControl?.canActivate).toBe(true);
  });

  it('keeps effect frames out of desired values and preserves other lamps and durable intent', async () => {
    const { clock, adapter, engine, desk } = setup();
    await engine.activateScene('scene.cozy', user);
    const target = 'lighting.desk';
    const saved = engine.getLightingIntentSnapshot().devices[target];
    const other = structuredClone(
      engine.state.lighting.devices['lighting.ceiling'],
    );
    await engine.beginExternalLightingControl(target, user, 'govee');
    const count = adapter.dispatched.length;
    adapter.externalChange(target, {
      power: true,
      rgb: [10, 20, 30],
      brightness: 44,
    });
    adapter.externalChange(target, { colorTemperature: 4000 });
    clock.advanceBy(20000);
    await flush(30);
    expect(desk().externalControl?.source).toBe('govee');
    expect(desk().effectiveDesired).toEqual({ power: true });
    expect(desk().observed.brightness).toBe(44);
    expect(
      adapter.dispatched.slice(count).filter((c) => c.target === target),
    ).toEqual([]);
    expect(engine.state.lighting.devices['lighting.ceiling']).toEqual(other);
    expect(engine.getLightingIntentSnapshot().devices[target]).toEqual(saved);
  });

  it('ends ownership on explicit adjustment, scene selection and explicit resume', async () => {
    const { adapter, engine, desk } = setup();
    await engine.activateScene('scene.cozy', user);
    await engine.beginExternalLightingControl('lighting.desk', user);
    await engine.setLighting(
      'lighting.desk',
      { brightness: 20 },
      { actor: user },
    );
    expect(desk().externalControl).toBeUndefined();
    expect(desk().effectiveDesired.brightness).toBe(20);
    await engine.beginExternalLightingControl('lighting.desk', user);
    await engine.endExternalLightingControl('lighting.desk', user);
    expect(desk().externalControl).toBeUndefined();
    await engine.beginExternalLightingControl('lighting.desk', user);
    await engine.activateScene('scene.cozy', user);
    expect(desk().externalControl).toBeUndefined();
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
  });

  it('allows manual effects while empty but switches off at the next confirmed exit', async () => {
    const { adapter, engine, presence } = setup();
    await presence('confirmed_empty');
    await engine.beginExternalLightingControl('lighting.desk', user);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
    await presence('occupied');
    await presence('confirmed_empty');
    await flush(30);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
  });

  it('does not broaden another target temperature change into the external lamp', async () => {
    const { adapter, engine, desk } = setup();
    await engine.activateScene('scene.cozy', user);
    await engine.beginExternalLightingControl('lighting.desk', user);
    const start = adapter.dispatched.length;
    const other = Object.keys(engine.state.lighting.devices).find(
      (t) =>
        t !== 'lighting.desk' &&
        engine.state.lighting.devices[t]?.effectiveDesired.colorTemperature !==
          undefined,
    )!;
    await engine.setLighting(
      other,
      { colorTemperature: 3300 },
      { actor: user },
    );
    expect(
      adapter.dispatched
        .slice(start)
        .filter((c) => c.target === 'lighting.desk'),
    ).toEqual([]);
    expect(desk().externalControl).toBeDefined();
  });

  it('requires a human actor and validates the target through capabilities', async () => {
    const { engine, desk } = setup();
    const capabilities = new CapabilityRegistry(engine);
    await expect(
      capabilities.invoke(
        'lighting.beginExternalControl',
        { target: 'lighting.desk' },
        { actor: { type: 'automation' } },
      ),
    ).rejects.toThrow('human_actor_required');
    await expect(
      capabilities.invoke(
        'lighting.beginExternalControl',
        { target: 'lighting.unknown' },
        { actor: user },
      ),
    ).rejects.toThrow('target_not_configured');
    await capabilities.invoke(
      'lighting.beginExternalControl',
      { target: 'lighting.desk' },
      { actor: user },
    );
    expect(desk().externalControl).toBeDefined();
  });

  it('waits for an older transport before acknowledging a control generation', async () => {
    const { clock, adapter, engine, desk } = setup();
    adapter.feedbackDelayMs = 500;
    const scene = engine.activateScene('scene.cozy', user);
    await flush(30);
    let acknowledged = false;
    const handoff = engine
      .beginExternalLightingControl('lighting.desk', user)
      .then((id) => {
        acknowledged = true;
        return id;
      });
    await flush(30);
    expect(acknowledged).toBe(false);
    adapter.feedbackDelayMs = 0;
    clock.advanceBy(500);
    await scene;
    const id = await handoff;
    expect(desk().externalControl?.id).toBe(id);
    expect(desk().effectiveDesired).toEqual({ power: true });
    await engine.setLighting(
      'lighting.desk',
      { brightness: 42 },
      { actor: user },
    );
    await expect(
      engine.endExternalLightingControl('lighting.desk', user, id),
    ).rejects.toThrow('superseded');
    expect(desk().effectiveDesired.brightness).toBe(42);
  });

  it('fails a handoff whose prior transport does not settle within ten seconds', async () => {
    const { clock, adapter, engine, desk } = setup();
    adapter.feedbackDelayMs = 20000;
    const scene = engine.activateScene('scene.cozy', user);
    await flush(30);
    const saved = engine.getLightingIntentSnapshot().devices['lighting.desk'];
    const handoff = engine.beginExternalLightingControl('lighting.desk', user);
    const rejected = expect(handoff).rejects.toThrow('drain timed out');
    await flush(30);
    clock.advanceBy(10000);
    await rejected;
    expect(desk().externalControl).toBeUndefined();
    expect(desk().effectiveDesired).toEqual(saved?.effectiveDesired);
    expect(engine.getLightingIntentSnapshot().devices['lighting.desk']).toEqual(
      saved,
    );
    clock.advanceBy(10000);
    await scene;
  });

  it('preserves external ownership through an automatic non-off scene', async () => {
    const { adapter, engine, desk } = setup();
    await engine.beginExternalLightingControl('lighting.desk', user);
    const count = adapter.dispatched.length;
    await engine.activateScene('scene.cozy', {
      type: 'automation',
      id: 'test',
    });
    expect(desk().externalControl).toBeDefined();
    expect(
      adapter.dispatched
        .slice(count)
        .filter((command) => command.target === 'lighting.desk'),
    ).toEqual([]);
  });

  it('does not leave a late handoff ON after a confirmed exit', async () => {
    const { clock, adapter, engine, presence } = setup();
    await presence('occupied');
    adapter.feedbackDelayMs = 500;
    const handoff = engine.beginExternalLightingControl('lighting.desk', user);
    const rejected = expect(handoff).rejects.toThrow('confirmed exit');
    await flush(30);
    adapter.feedbackDelayMs = 0;
    await presence('confirmed_empty');
    clock.advanceBy(500);
    await rejected;
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
  });

  it('resumes the exact pre-effect overrides and repeated resume does not reset them', async () => {
    const { adapter, engine, desk } = setup();
    await engine.activateScene('scene.cozy', user);
    await engine.setLighting(
      'lighting.desk',
      { power: true, brightness: 17, rgb: [7, 8, 9] },
      { actor: user },
      undefined,
      'target',
    );
    const saved = structuredClone(desk());
    const id = await engine.beginExternalLightingControl('lighting.desk', user);
    adapter.externalChange('lighting.desk', {
      rgb: [90, 80, 70],
      brightness: 80,
    });
    await engine.endExternalLightingControl('lighting.desk', user, id);
    expect(desk().effectiveDesired).toEqual(saved.effectiveDesired);
    expect(desk().ownership).toEqual(saved.ownership);
    const count = adapter.dispatched.length;
    await engine.endExternalLightingControl('lighting.desk', user);
    expect(adapter.dispatched).toHaveLength(count);
    expect(desk().effectiveDesired).toEqual(saved.effectiveDesired);
  });

  it('preserves explicit OFF activation holds in the durable snapshot and after resume', async () => {
    const { adapter, engine } = setup({
      scenes: [
        {
          id: 'scene.cozy',
          name: 'Cozy',
          lighting: { 'lighting.desk': { power: true, brightness: 50 } },
        },
        {
          id: 'scene.all_off',
          name: 'Off',
          lighting: { 'lighting.desk': { power: false } },
        },
      ],
    });
    await engine.activateScene('scene.all_off', user);
    const saved = engine.getLightingIntentSnapshot();
    expect(saved.activationHolds).toHaveLength(1);
    const id = await engine.beginExternalLightingControl('lighting.desk', user);
    expect(engine.getLightingIntentSnapshot()).toEqual(saved);
    await engine.endExternalLightingControl('lighting.desk', user, id);
    expect(engine.getLightingIntentSnapshot()).toEqual(saved);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    await expect(
      engine.activateScene('scene.cozy', { type: 'automation' }),
    ).rejects.toThrow('held');
  });

  it.each(['failed', 'unknown'])(
    'rolls back when the handoff power delivery is %s',
    async (outcome) => {
      const { adapter, engine, desk } = setup();
      await engine.activateScene('scene.cozy', user);
      await engine.setLighting(
        'lighting.desk',
        { brightness: 19 },
        { actor: user },
      );
      const saved = engine.getLightingIntentSnapshot();
      if (outcome === 'failed') adapter.available = false;
      else
        adapter.dispatch = async () => {
          throw new LightingDeliveryUnknownError('No delivery acknowledgement');
        };
      await expect(
        engine.beginExternalLightingControl('lighting.desk', user),
      ).rejects.toThrow('not accepted');
      expect(desk().externalControl).toBeUndefined();
      expect(engine.getLightingIntentSnapshot()).toEqual(saved);
      expect(desk().effectiveDesired.brightness).toBe(19);
    },
  );

  it('restores physical OFF when a handoff ON applied but its acknowledgement was lost', async () => {
    const { adapter, engine, desk } = setup();
    await engine.setLighting(
      'lighting.desk',
      { power: false },
      { actor: user },
    );
    let physicalPower = false;
    const dispatch = adapter.dispatch.bind(adapter);
    let lost = true;
    adapter.dispatch = async (command) => {
      if (command.values.power !== undefined)
        physicalPower = command.values.power;
      if (lost && command.values.power === true) {
        lost = false;
        throw new LightingDeliveryUnknownError(
          'Applied ON but lost acknowledgement',
        );
      }
      return dispatch(command);
    };
    await expect(
      engine.beginExternalLightingControl('lighting.desk', user),
    ).rejects.toThrow('not accepted');
    expect(physicalPower).toBe(false);
    expect(desk().externalControl).toBeUndefined();
    expect(adapter.dispatched.at(-1)?.values).toEqual({ power: false });
  });

  it('hands a window strip to effects without daylight or automatic scenes overwriting it', async () => {
    const { adapter, engine, desk, presence } = setup({
      windowLighting: {
        target: 'lighting.desk',
        presenceMode: 'always',
        brightness: 55,
        maxSunElevation: 6,
      },
    });
    await presence('occupied', 1);
    await engine.handleSunElevation(-10);
    await engine.activateScene('scene.cozy', user);
    await engine.beginExternalLightingControl('lighting.desk', user, 'govee');
    const count = adapter.dispatched.length;
    await engine.handleSunElevation(20);
    await engine.activateScene('scene.cozy', { type: 'automation' });
    expect(desk().externalControl).toBeDefined();
    expect(desk().effectiveDesired).toEqual({ power: true });
    expect(
      adapter.dispatched
        .slice(count)
        .filter((c) => c.target === 'lighting.desk'),
    ).toEqual([]);
    await presence('confirmed_empty', 0);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    await engine.activateScene('scene.cozy', user);
    expect(desk().externalControl).toBeUndefined();
    await engine.handleSunElevation(-10);
    expect(desk().effectiveDesired.brightness).toBe(55);
  });

  it('reasserts restored OFF on resume before HA has reported the effect power', async () => {
    const { adapter, engine, desk } = setup();
    await engine.setLighting(
      'lighting.desk',
      { power: false },
      { actor: user },
    );
    const commands: boolean[] = [];
    adapter.dispatch = async (command) => {
      if (command.values.power !== undefined)
        commands.push(command.values.power);
      // HA service acceptance can precede its next state observation.
    };
    const id = await engine.beginExternalLightingControl('lighting.desk', user);
    expect(desk().observed.power).toBe(false);
    await engine.endExternalLightingControl('lighting.desk', user, id);
    expect(commands).toEqual([true, false]);
  });

  it('ends a manually activated effect while already empty with a physical OFF', async () => {
    const { adapter, engine, desk, presence } = setup();
    await presence('occupied', 1);
    await engine.activateScene('scene.cozy', user);
    await presence('confirmed_empty', 0);
    const id = await engine.beginExternalLightingControl('lighting.desk', user);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(true);
    await engine.endExternalLightingControl('lighting.desk', user, id);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(desk().effectiveDesired.power).toBe(true);
  });

  it('hands off a fixture without global power when a zone controller owns activation', async () => {
    const { adapter, engine, desk, presence } = setup();
    await engine.setLighting(
      'lighting.desk',
      { power: false },
      { actor: user },
    );
    const before = adapter.dispatched.length;
    const registry = new CapabilityRegistry(engine);
    const result = await registry.invoke(
      'lighting.beginExternalControl',
      { target: 'lighting.desk', activate: false },
      { actor: user, source: 'zone-test' },
    );
    expect(result).toMatchObject({
      accepted: true,
      controlId: expect.any(String),
    });
    expect(adapter.dispatched).toHaveLength(before);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
    expect(desk().externalControl).toBeDefined();
    adapter.externalChange('lighting.desk', {
      power: true,
      rgb: [0, 10, 100],
    });
    expect(desk().effectiveDesired).toEqual({ power: true });
    expect(adapter.dispatched).toHaveLength(before);
    await presence('occupied', 1);
    await presence('confirmed_empty', 0);
    expect(adapter.observed.get('lighting.desk')?.power).toBe(false);
  });

  it('remembers a whole-fixture external OFF during an effect instead of restoring its old ON after restart', async () => {
    const { adapter, engine, desk } = setup();
    await engine.activateScene('scene.cozy', user);
    await engine.beginExternalLightingControl('lighting.desk', user);
    adapter.externalChange('lighting.desk', { power: false });
    expect(desk().externalControl).toBeUndefined();
    expect(desk().effectiveDesired.power).toBe(false);
    const saved = engine.getLightingIntentSnapshot();
    expect(saved.devices['lighting.desk']?.effectiveDesired.power).toBe(false);
    expect(
      saved.activationHolds?.some((h) => h.target === 'lighting.desk'),
    ).toBe(true);
  });
});
