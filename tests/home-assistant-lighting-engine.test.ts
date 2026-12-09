import { describe, expect, it } from 'vitest';
import { HomeAssistantLightingAdapter } from '../src/adapters/home-assistant-lighting.js';
import { FakeClock } from '../src/core/clock.js';
import {
  LugnEngine,
  type EngineOptions,
} from '../src/application/lugn-engine.js';
import { flush } from './support/async.js';
import { testUser as user } from './support/lighting.js';

/**
 * Desk light on Home Assistant REST. `ha` decides what a service call does:
 * `up` executes and answers, `down` fails before reaching HA, `lost` executes
 * but the response never arrives, `error` executes and answers HTTP 500,
 * `rejected` executes and answers HTTP 400.
 */
function deskOnScenesAB(options: Partial<EngineOptions> = {}) {
  const clock = new FakeClock(1_000);
  const control = {
    ha: 'up' as 'up' | 'down' | 'lost' | 'error' | 'rejected',
  };
  const executed: Array<{ brightness_pct?: number }> = [];
  const adapter = new HomeAssistantLightingAdapter(
    {
      baseUrl: 'http://home-assistant.test:8123',
      token: 'test-token',
      entities: { 'lighting.desk': 'light.study_desk' },
    },
    async (_input, init) => {
      if (control.ha === 'down') throw new TypeError('fetch failed');
      executed.push(JSON.parse(String(init?.body)));
      if (control.ha === 'lost') throw new TypeError('fetch failed');
      const status =
        control.ha === 'error' ? 500 : control.ha === 'rejected' ? 400 : 200;
      return new Response(null, { status });
    },
    clock,
  );
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: ['lighting.desk'],
    scenes: [
      {
        id: 'scene.a',
        name: 'A',
        lighting: { 'lighting.desk': { power: true, brightness: 20 } },
      },
      {
        id: 'scene.b',
        name: 'B',
        lighting: { 'lighting.desk': { power: true, brightness: 60 } },
      },
    ],
    ...options,
  });
  const report = async (
    brightnessPct: number,
    lastUpdated = new Date(clock.now()).toISOString(),
  ) => {
    adapter.acceptStateChangedEvent({
      event_type: 'state_changed',
      data: {
        entity_id: 'light.study_desk',
        new_state: {
          entity_id: 'light.study_desk',
          state: 'on',
          last_updated: lastUpdated,
          attributes: { brightness: Math.round((brightnessPct * 255) / 100) },
        },
      },
    });
    await flush(2);
  };
  const advance = async (ms: number, step = 250) => {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      clock.advanceBy(step);
      await flush(2);
    }
  };
  const desk = () => engine.state.lighting.devices['lighting.desk']!;
  const sentAt = (brightnessPct: number) =>
    executed.filter((body) => body.brightness_pct === brightnessPct).length;
  return {
    adapter,
    advance,
    clock,
    control,
    desk,
    engine,
    executed,
    report,
    sentAt,
  };
}

describe('Home Assistant lighting feedback in the engine', () => {
  it('keeps the newer scene authoritative when delayed old HA feedback has no command ID', async () => {
    const { adapter, clock, desk, engine, executed, report } = deskOnScenesAB();
    const observations: unknown[] = [];
    adapter.subscribe((observation) => observations.push(observation));

    await engine.activateScene('scene.a', user);
    await engine.activateScene('scene.b', user);
    await report(60, '2026-09-30T12:00:01.000Z');

    // The actual HA adapter emits no commandId. A delayed A state must still
    // be treated as stale while the current scene asks for B.
    await report(20, '2026-09-30T12:00:02.000Z');

    expect(
      observations.every(
        (observation) =>
          typeof observation === 'object' &&
          observation !== null &&
          !('commandId' in observation),
      ),
    ).toBe(true);
    expect(engine.state.lighting.currentScene).toBe('scene.b');
    expect(desk().effectiveDesired).toEqual({ power: true, brightness: 60 });
    expect(desk().ownership.brightness?.kind).toBe('scene');
    expect(executed).toHaveLength(3);
    expect(executed.at(-1)).toEqual({
      entity_id: 'light.study_desk',
      brightness_pct: 60,
    });

    await report(60, '2026-09-30T12:00:03.000Z');
    clock.advanceBy(10_001);
    await report(20, '2026-09-30T12:00:04.000Z');

    expect(desk().effectiveDesired.brightness).toBe(20);
    expect(desk().ownership.brightness?.kind).toBe('override');
    engine.dispose();
  });

  it('retries an unavailable light on its retry interval after HA transport recovers', async () => {
    const { clock, control, desk, engine, executed } = deskOnScenesAB({
      retryDelayMs: 250,
      convergenceTimeoutMs: 2_000,
    });
    control.ha = 'rejected';
    await engine.activateScene('scene.b', user);
    expect(executed).toHaveLength(1);
    expect(desk().availability).toBe('unavailable');

    control.ha = 'up';
    clock.advanceBy(250);
    await flush(2);

    expect(executed).toHaveLength(2);
    // An accepted command is not proof of device recovery; a later HA state
    // observation owns that transition.
    expect(desk().availability).toBe('unavailable');
    engine.dispose();
  });

  it.each([5_000, 20_000, 45_000, 90_000])(
    'sends the current scene again when the light returns unchanged after a %i ms HA outage',
    async (outageMs) => {
      const { advance, control, desk, engine, report, sentAt } =
        deskOnScenesAB();
      await engine.activateScene('scene.a', user);
      await report(20);

      // All three deliveries of scene B fail while HA is down.
      control.ha = 'down';
      await engine.activateScene('scene.b', user);
      await advance(outageMs, 500);
      expect(desk().availability).toBe('degraded');

      // HA returns and reports the lamp still at scene A's level.
      control.ha = 'up';
      await report(20);
      await advance(5_000);
      expect(sentAt(60)).toBeGreaterThan(0);

      await report(60);
      expect(desk().availability).toBe('available');
      expect(desk().ownership.brightness?.kind).toBe('scene');
      engine.dispose();
    },
  );

  it('keeps an intermediate level as scene feedback when the response to a delivered command was lost', async () => {
    const { advance, control, desk, engine, report, sentAt } = deskOnScenesAB();
    await engine.activateScene('scene.a', user);
    await report(20);

    // HA executes scene B but its response is lost: delivery unknown.
    control.ha = 'lost';
    await engine.activateScene('scene.b', user);
    expect(sentAt(60)).toBe(1);
    // The lamp is fading up; this is not a manual change.
    await report(40);
    expect(desk().effectiveDesired.brightness).toBe(60);
    expect(desk().ownership.brightness?.kind).toBe('scene');

    await advance(5_000);
    await report(50);
    expect(desk().effectiveDesired.brightness).toBe(60);
    expect(desk().ownership.brightness?.kind).toBe('scene');
    expect(desk().availability).toBe('degraded');
    engine.dispose();
  });

  it('does not send again when a light that moved is set back to its old level', async () => {
    const { advance, control, engine, report, sentAt } = deskOnScenesAB();
    await engine.activateScene('scene.a', user);
    await report(20);

    control.ha = 'error';
    await engine.activateScene('scene.b', user);
    await advance(5_000);
    const sends = sentAt(60);
    // Someone turns the lamp up and back down while HA still fails.
    await report(30);
    await report(20);
    await advance(5_000);
    expect(sentAt(60)).toBe(sends);
    engine.dispose();
  });

  it('grants the unchanged-light recovery once while HA keeps failing every call', async () => {
    const { advance, control, engine, report, sentAt } = deskOnScenesAB();
    await engine.activateScene('scene.a', user);
    await report(20);

    // HA answers 500 to every call and keeps re-reporting the unchanged lamp.
    control.ha = 'error';
    await engine.activateScene('scene.b', user);
    for (let elapsed = 0; elapsed < 300_000; elapsed += 15_000) {
      await advance(15_000);
      await report(20);
    }
    // A pending command that expires (about every 64 s here) already lets the
    // next report start a fresh attempt: 13 sends in these 5 minutes without
    // the unchanged-light recovery. That recovery may add at most one more
    // attempt budget of three, not one per report.
    expect(sentAt(60)).toBeLessThanOrEqual(13 + 3);
    engine.dispose();
  });
});
