import { expect, it } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import { flush } from './support/async.js';
import {
  disposeEnginesAfterEach,
  haLightState,
  haLightingAdapter,
  presenceChanged as presence,
} from './support/lighting.js';

const engines = disposeEnginesAfterEach();

function setup() {
  const clock = new FakeClock(Date.parse('2026-10-03T22:55:00+02:00'));
  const entities = {
    'lighting.desk': 'light.desk',
    'lighting.ceiling': 'light.ceiling',
  };
  const requests: Array<{ service: string; entity: unknown }> = [];
  const { adapter } = haLightingAdapter(
    clock,
    entities,
    ({ service, body }) => {
      requests.push({ service, entity: body['entity_id'] });
      return new Response(null, { status: 200 });
    },
  );
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: Object.keys(entities),
    scenes: [
      {
        id: 'scene.cozy',
        name: 'Cozy',
        lighting: {
          'lighting.desk': { power: true, brightness: 20 },
          'lighting.ceiling': { power: true, brightness: 20 },
        },
      },
    ],
    defaultSceneId: 'scene.cozy',
  });
  engines.push(engine);
  const report = (
    state: 'on' | 'off' | 'unavailable',
    entity = 'light.desk',
  ) => {
    clock.advanceBy(1);
    adapter.acceptStateChangedEvent(
      haLightState(entity, state, state === 'on' ? { brightness: 51 } : {}, {
        last_updated: new Date(clock.now()).toISOString(),
      }),
    );
  };
  const enterNight = async () => {
    for (const entity of Object.values(entities)) report('off', entity);
    await engine.handlePresence(presence('occupied'));
    for (const entity of Object.values(entities)) report('on', entity);
    await flush(12);
    await engine.handlePresence(presence('confirmed_empty'));
    for (const entity of Object.values(entities)) report('off', entity);
    await flush(12);
    clock.advanceBy(6 * 60_000);
    await engine.handlePresence(presence('occupied'));
  };
  return { clock, engine, report, requests, enterNight };
}

it('reconciles night entry and device recovery without waiting for another entry', async () => {
  const { report, requests, enterNight } = setup();
  await enterNight();
  expect(requests.slice(-2)).toEqual([
    { service: 'turn_on', entity: 'light.desk' },
    { service: 'turn_on', entity: 'light.ceiling' },
  ]);
  report('on');
  report('on', 'light.ceiling');
  await flush(12);
  const beforeRecovery = requests.length;
  report('unavailable');
  report('off');
  await flush(12);
  expect(requests.slice(beforeRecovery)).toEqual([
    { service: 'turn_on', entity: 'light.desk' },
  ]);
});

it('retries partial night-entry feedback while retaining scene ownership', async () => {
  const { clock, engine, report, requests, enterNight } = setup();
  await enterNight();
  report('on');
  await flush(12);
  const beforeRetry = requests.length;
  clock.advanceBy(2_000);
  await flush(12);
  expect(requests.slice(beforeRetry)).toEqual([
    { service: 'turn_on', entity: 'light.ceiling' },
  ]);
  expect(
    engine.state.lighting.devices['lighting.ceiling']?.ownership.power?.kind,
  ).toBe('scene');
  report('on', 'light.ceiling');
  await flush(12);
  const converged = requests.length;
  clock.advanceBy(10_000);
  await flush(12);
  expect(requests).toHaveLength(converged);
  await engine.handlePresence(presence('confirmed_empty'));
  expect(requests.slice(-2).every((r) => r.service === 'turn_off')).toBe(true);
});
