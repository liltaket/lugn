import { describe, expect, it } from 'vitest';
import { HomeAssistantBilresaAdapter } from '../src/adapters/home-assistant-bilresa.js';
import {
  disposeEnginesAfterEach,
  simulatedRoom,
  testUser,
} from './support/lighting.js';

const entityId = 'event.bilresa_dual_button_knapp_1';
const eventAt = '2026-10-03T18:00:00.000+00:00';
const beforeEventAt = '2026-10-03T17:50:00.000+00:00';
const recoveryAt = '2026-10-03T18:01:00.000+00:00';
const state = (timestamp: string, friendlyName = 'BILRESA', id = entityId) => ({
  entity_id: id,
  state: timestamp,
  attributes: { event_type: 'multi_press_1', friendly_name: friendlyName },
  last_changed: timestamp === 'unavailable' ? eventAt : timestamp,
  last_updated: timestamp === 'unavailable' ? eventAt : timestamp,
});

const frame = (
  oldState: unknown,
  newState: unknown,
  firedAt = eventAt,
  id = entityId,
) => ({
  type: 'event',
  id: 1,
  event: {
    event_type: 'state_changed',
    time_fired: firedAt,
    data: { entity_id: id, old_state: oldState, new_state: newState },
  },
});

const engines = disposeEnginesAfterEach();
async function setup() {
  const {
    clock,
    adapter: lighting,
    engine,
  } = simulatedRoom(
    {
      deviceIds: ['lighting.ceiling'],
      scenes: [
        {
          id: 'scene.everyday_light',
          name: 'Everyday',
          lighting: { 'lighting.ceiling': { power: true, brightness: 42 } },
        },
        {
          id: 'scene.all_off',
          name: 'Helt släckt',
          lighting: { 'lighting.ceiling': { power: false, brightness: 0 } },
        },
      ],
    },
    eventAt,
  );
  engines.push(engine);
  const actions: Promise<void>[] = [];
  const remote = new HomeAssistantBilresaAdapter(
    {},
    clock,
    ({ button, gesture }) => {
      actions.push(engine.handleBilresaPress(button, gesture));
    },
  );
  await engine.activateScene('scene.everyday_light', testUser);
  return {
    clock,
    engine,
    lighting,
    remote,
    flush: () => Promise.all(actions.splice(0)),
  };
}

describe('BILRESA remote to room actions', () => {
  it('routes button 1 short presses from either controller through the scene toggle', async () => {
    const { clock, engine, remote, flush } = await setup();
    expect(
      remote.acceptStateChangedFrame(
        frame(state(beforeEventAt), state(eventAt)),
      ),
    ).toBe(true);
    await flush();
    expect(engine.state.lighting.currentScene).toBe('scene.all_off');

    clock.advanceBy(101);
    const second = `${entityId}_2`;
    const at = new Date(clock.now()).toISOString();
    expect(
      remote.acceptStateChangedFrame(
        frame(
          state(eventAt, 'BILRESA', second),
          state(at, 'BILRESA', second),
          at,
          second,
        ),
      ),
    ).toBe(true);
    await flush();
    expect(engine.state.lighting.currentScene).toBe('scene.everyday_light');
  });
});

describe('HA event entity lifecycle must not invent BILRESA button presses', () => {
  it('a new physical event timestamp toggles the lights exactly once', async () => {
    const { engine, remote, lighting, flush } = await setup();
    const callsBefore = lighting.dispatched.length;
    expect(
      remote.acceptStateChangedFrame(
        frame(state(beforeEventAt), state(eventAt)),
      ),
    ).toBe(true);
    await flush();
    expect(engine.state.lighting.currentScene).toBe('scene.all_off');
    expect(lighting.dispatched.length).toBe(callsBefore + 1);
  });

  it.each([
    'availability recovery',
    'attribute update',
    'entity restored',
  ] as const)(
    'does not toggle a second time on %s with the previous event_type',
    async (transition) => {
      const { clock, engine, remote, lighting, flush } = await setup();
      expect(
        remote.acceptStateChangedFrame(
          frame(state(beforeEventAt), state(eventAt)),
        ),
      ).toBe(true);
      await flush();
      expect(engine.state.lighting.currentScene).toBe('scene.all_off');
      const callsBeforeLifecycleChange = lighting.dispatched.length;
      clock.advanceBy(60_000);

      // These frames carry no new physical event timestamp. HA omits dynamic
      // attributes while unavailable, then re-exposes the old event_type and
      // old event timestamp on recovery, without a new physical button press.
      const recovered = {
        ...state(eventAt),
        last_changed: recoveryAt,
        last_updated: recoveryAt,
      };
      if (transition === 'availability recovery') {
        const unavailable = {
          ...state('unavailable'),
          attributes: { friendly_name: 'BILRESA' },
          last_changed: recoveryAt,
          last_updated: recoveryAt,
        };
        expect(
          remote.acceptStateChangedFrame(
            frame(state(eventAt), unavailable, recoveryAt),
          ),
        ).toBe(false);
        await flush();
        expect(engine.state.lighting.currentScene).toBe('scene.all_off');
        remote.acceptStateChangedFrame(
          frame(unavailable, recovered, recoveryAt),
        );
      } else if (transition === 'attribute update') {
        remote.acceptStateChangedFrame(
          frame(
            state(eventAt),
            { ...state(eventAt, 'Desk remote'), last_updated: recoveryAt },
            recoveryAt,
          ),
        );
      } else {
        remote.acceptStateChangedFrame(frame(null, recovered, recoveryAt));
      }
      await flush();

      expect.soft(engine.state.lighting.currentScene).toBe('scene.all_off');
      expect.soft(lighting.dispatched).toHaveLength(callsBeforeLifecycleChange);
      expect.soft(lighting.observed.get('lighting.ceiling')?.power).toBe(false);
    },
  );
});
