import { describe, expect, it } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import { flush } from './support/async.js';
import {
  NOON,
  disposeEnginesAfterEach,
  haLightState,
  haLightingAdapter,
  presenceChanged,
} from './support/lighting.js';

const targets = ['lighting.desk', 'lighting.strip'];
const scene = {
  id: 'scene.entry',
  name: 'Entry',
  lighting: Object.fromEntries(
    targets.map((target) => [
      target,
      { power: true, brightness: 60, colorTemperature: 2700 },
    ]),
  ),
};
const engines = disposeEnginesAfterEach();

function setup() {
  const clock = new FakeClock(NOON);
  const requests: Array<{ entity_id?: unknown; brightness_pct?: unknown }> = [];
  const { adapter } = haLightingAdapter(
    clock,
    { 'lighting.desk': 'light.desk', 'lighting.strip': 'light.strip' },
    ({ body }) => {
      requests.push(body);
      return new Response(null, { status: 200 });
    },
  );
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: targets,
    scenes: [scene],
    defaultSceneId: scene.id,
    retryDelayMs: 250,
    convergenceTimeoutMs: 2000,
  });
  engines.push(engine);
  function feedback(
    entity: string,
    state: string,
    brightness = 153,
    userId = 'api-token-owner',
  ) {
    adapter.acceptStateChangedEvent(
      haLightState(
        entity,
        state,
        { brightness, color_temp_kelvin: 2700 },
        userId ? { context: { user_id: userId } } : {},
      ),
    );
  }
  /** Desk and strip report the same state. */
  const both = (state: string) => {
    feedback('light.desk', state);
    feedback('light.strip', state);
  };
  const strip = () => engine.state.lighting.devices['lighting.strip']!;
  return { both, clock, engine, requests, feedback, strip };
}

describe('room entry lighting reliability', () => {
  it('resends the remembered brightness and temperature when returning to an off room', async () => {
    const { both, engine, requests } = setup();
    await engine.handlePresence(presenceChanged('occupied'));
    both('on');
    await flush(12);
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    both('off');
    await flush(12);
    const before = requests.length;
    await engine.handlePresence(presenceChanged('occupied'));
    expect(requests.slice(before)).toEqual(
      targets.map((target) => ({
        entity_id: target.replace('lighting.', 'light.'),
        brightness_pct: 60,
        color_temp_kelvin: 2700,
      })),
    );
  });

  it('retries partial HA feedback without saving an intermediate brightness as a manual override', async () => {
    const { both, clock, engine, requests, feedback, strip } = setup();
    both('on');
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    both('off');
    await flush(12);
    await engine.handlePresence(presenceChanged('occupied'));
    feedback('light.desk', 'on');
    feedback('light.strip', 'on', 3);
    await flush(12);
    expect(strip().effectiveDesired.brightness).toBe(60);
    expect(strip().ownership.brightness?.kind).toBe('scene');
    const before = requests.length;
    clock.advanceBy(250);
    await flush(12);
    expect(requests.slice(before)).toEqual([
      { entity_id: 'light.strip', brightness_pct: 60, color_temp_kelvin: 2700 },
    ]);
    feedback('light.strip', 'on');
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
    feedback('light.strip', 'on', 51);
    await flush(12);
    expect(strip().effectiveDesired.brightness).toBe(20);
    expect(strip().ownership.brightness?.kind).toBe('override');
  });

  it('respects an explicit Lugn user adjustment even while entry is converging', async () => {
    const { engine, feedback, strip } = setup();
    feedback('light.strip', 'on');
    await engine.handlePresence(presenceChanged('occupied'));
    await engine.setLighting(
      'lighting.strip',
      { brightness: 20 },
      { actor: { type: 'user', id: 'dashboard-user' }, source: 'dashboard' },
    );
    feedback('light.strip', 'on', 51);
    await flush(12);
    expect(strip().effectiveDesired.brightness).toBe(20);
    expect(strip().ownership.brightness?.kind).toBe('override');
  });

  it('keeps delayed exit feedback from switching off the remembered entry intent', async () => {
    const { engine, feedback, strip } = setup();
    await engine.handlePresence(presenceChanged('occupied'));
    feedback('light.strip', 'on');
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    feedback('light.strip', 'off');
    await engine.handlePresence(presenceChanged('occupied'));
    feedback('light.strip', 'on', 3);
    feedback('light.strip', 'off');
    await flush(12);
    expect(strip().effectiveDesired).toEqual(scene.lighting['lighting.strip']);
    expect(strip().ownership.power?.kind).toBe('scene');
  });

  it('does not reset the retry budget on partial feedback from the last delivery attempt', async () => {
    const { clock, engine, requests, feedback, strip } = setup();
    feedback('light.strip', 'on');
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    feedback('light.strip', 'off');
    await engine.handlePresence(presenceChanged('occupied'));
    feedback('light.desk', 'on');
    for (let i = 0; i < 6; i++) {
      feedback('light.strip', 'on', 3);
      clock.advanceBy(250);
      await flush(12);
    }
    expect(
      requests.filter(
        (request) =>
          request.entity_id === 'light.strip' &&
          request.brightness_pct !== undefined,
      ),
    ).toHaveLength(3);
    expect(strip().availability).toBe('degraded');
    expect(strip().effectiveDesired.brightness).toBe(60);
    // A late successful final response still confirms the scene.
    feedback('light.strip', 'on');
    await flush(12);
    expect(strip().availability).toBe('available');
    expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
  });

  it('keeps a real manual light-off override across a short absence', async () => {
    const { both, engine, requests, feedback, strip } = setup();
    await engine.handlePresence(presenceChanged('occupied'));
    both('on');
    await flush(12);
    feedback('light.strip', 'off');
    await flush(12);
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    feedback('light.desk', 'off');
    const before = requests.length;
    await engine.handlePresence(presenceChanged('occupied'));
    expect(requests.slice(before).map((request) => request.entity_id)).toEqual([
      'light.desk',
    ]);
    expect(strip().effectiveDesired.power).toBe(false);
  });

  it.each(['home', 'unknown'] as const)(
    'activates a blocked entry when home status changes from away through unknown to %s',
    async (state) => {
      const { engine, requests, strip } = setup();
      await engine.handleHomePresence('away');
      await engine.handlePresence(presenceChanged('occupied'));
      expect(requests).toHaveLength(0);
      await engine.handleHomePresence('unknown');
      await engine.handleHomePresence(state);
      expect(requests).toHaveLength(2);
      expect(strip().effectiveDesired.power).toBe(true);
    },
  );

  it('keeps entry blocked while away and activates at night when the away gate clears', async () => {
    const { both, clock, engine, requests } = setup();
    clock.advanceBy(13 * 60 * 60 * 1000);
    await engine.handleHomePresence('away');
    await engine.handlePresence(presenceChanged('occupied'));
    await engine.handleHomePresence('unknown');
    await engine.handleHomePresence('home');
    expect(requests).toHaveLength(2);
    both('on');
    await flush(12);
    clock.advanceBy(6 * 60 * 60 * 1000);
    await engine.handlePresence(presenceChanged('occupied'));
    expect(requests).toHaveLength(2);
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    both('off');
    await engine.handlePresence(presenceChanged('occupied'));
    expect(
      requests.filter((request) => request.brightness_pct !== undefined),
    ).toHaveLength(4);
  });
});
