import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComputerMqttAdapter } from '../src/adapters/computer-mqtt.js';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import {
  DynamicLightingController,
  type GameCoverSource,
  type PaletteSource,
} from '../src/application/dynamic-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import type { Rgb } from '../src/core/artwork-palette.js';
import { FakeClock } from '../src/core/clock.js';
import {
  unknownComputerReadings,
  type ComputerObservation,
} from '../src/core/computer.js';
import {
  DynamicLightingConfigSchema,
  type ComputerActivityClass,
} from '../src/core/dynamic-lighting.js';
import type { LightingScene } from '../src/core/schemas.js';
import type { PresenceMqttSubscriber } from '../src/runtime/mqttjs-subscriber.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

const targets = [
  'lighting.ceiling',
  'lighting.desk',
  'lighting.strip',
  'lighting.monitor',
];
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
  covers = new Map<string, readonly Rgb[]>();
  private readonly listeners = new Set<() => void>();
  current(appId: string) {
    return this.covers.get(appId) ?? [];
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  set(appId: string, palette: readonly Rgb[]) {
    this.covers.set(appId, palette);
    for (const listener of this.listeners) listener();
  }
}

async function fixture(
  over: {
    settleMs?: number;
    at?: string;
    /** The earlier tests check immediate application; fades are tested apart. */
    glide?: Record<string, unknown> | false;
    viewing?: Record<string, unknown>;
    gameColors?: Record<string, string>;
    cinemaSettleMs?: number;
    cinemaLevels?: Record<string, number>;
  } = {},
) {
  const clock = new FakeClock(Date.parse(over.at ?? '2026-11-22T11:00:00Z'));
  const adapter = new SimulatedLightingAdapter(clock);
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
  await engine.handleHomePresence('home');
  await engine.handlePresence({
    type: 'presence.changed',
    presence: 'occupied',
    personCount: 1,
  });
  const palette = new FakePalette();
  const games = new FakeGameCovers();
  const decisions: string[] = [];
  const listed: { blockers: Array<{ app: string; reason: string }> | null } = {
    blockers: null,
  };
  const controller = new DynamicLightingController({
    clock,
    engine,
    palette,
    gameCover: games,
    config: DynamicLightingConfigSchema.parse({
      targets: {
        'lighting.ceiling': 'main',
        'lighting.desk': 'desk',
        'lighting.strip': 'accent',
        'lighting.monitor': 'backlight',
      },
      settleMs: over.settleMs ?? 4000,
      minChangeIntervalMs: 1000,
      glide: over.glide ? over.glide : { enabled: false },
      ...(over.viewing ? { viewing: over.viewing } : {}),
      ...(over.gameColors ? { gameColors: over.gameColors } : {}),
      ...(over.cinemaSettleMs === undefined
        ? {}
        : { cinemaSettleMs: over.cinemaSettleMs }),
      ...(over.cinemaLevels ? { cinemaLevels: over.cinemaLevels } : {}),
    }),
    idleBlockers: () => ({ blockers: listed.blockers, ignored: [] }),
    onDecision: (message) => decisions.push(message),
  });
  cleanups.push(() => controller.dispose());
  let sequence = 0;
  const computer = (
    activity: ComputerActivityClass,
    readings: Partial<ReturnType<typeof unknownComputerReadings>> = {},
  ) => {
    const observation: ComputerObservation = {
      deviceId: 'desktop',
      availability: 'online',
      freshness: 'fresh',
      reason: 'live',
      observedAt: clock.now(),
      receivedAt: clock.now(),
      sessionId: 's',
      sequence: sequence++,
      lastEvent: null,
      observed: {
        ...unknownComputerReadings(),
        networkOnline: true,
        locked: false,
        idle: false,
        fullscreen: false,
        ...readings,
      },
      activity: {
        classification: activity,
        source: 'desktop-agent',
        basis: null,
      },
    };
    engine.acceptComputerObservation(observation);
  };
  const desired = (target: string) =>
    engine.state.lighting.devices[target]!.effectiveDesired;
  const advance = async (ms: number) => {
    clock.advanceBy(ms);
    await flush();
  };
  return {
    clock,
    engine,
    palette,
    games,
    controller,
    decisions,
    computer,
    desired,
    advance,
    adapter,
    listed,
  };
}

const user = { type: 'user' as const, id: 'bruno' };

/** A broker that replays the retained computer topics when Lugn subscribes. */
function retainedReplay(
  f: Awaited<ReturnType<typeof fixture>>,
  stateAgeMs: number,
) {
  const wire = (name: string) =>
    JSON.parse(
      readFileSync(
        new URL(
          `./fixtures/computer-mqtt/${name}.example.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
  const retained = new Map<string, string>([
    [
      'lugn/computers/desktop/state',
      JSON.stringify({
        ...wire('state'),
        reason: 'heartbeat',
        timestamp_ms: f.clock.now() - stateAgeMs,
      }),
    ],
    [
      'lugn/computers/desktop/availability',
      JSON.stringify(wire('availability-online')),
    ],
  ]);
  const handlers = new Map<
    string,
    Parameters<PresenceMqttSubscriber['subscribe']>[2]
  >();
  const subscriber: PresenceMqttSubscriber = {
    subscribe: (topic, _options, handler) => {
      handlers.set(topic, handler);
      return () => handlers.delete(topic);
    },
  };
  const adapter = new ComputerMqttAdapter(
    subscriber,
    (observation) => f.engine.acceptComputerObservation(observation),
    { deviceId: 'desktop', maxAgeMs: 90_000, clock: f.clock },
  );
  adapter.start();
  cleanups.push(() => adapter.stop());
  adapter.setBrokerConnected(true);
  for (const [topic, payload] of retained)
    handlers.get(topic)?.(topic, payload, { retain: true });
}

describe('dynamic lighting controller', () => {
  it('is dim and slightly warm at night, and softer in the early morning', async () => {
    // 02:00 in Stockholm: the deepest point of the curve.
    const night = await fixture({ at: '2026-11-22T01:00:00Z' });
    night.computer('desktop');
    await night.engine.activateScene('scene.adaptive', user);
    await night.advance(100);
    expect(night.desired('lighting.desk')).toMatchObject({
      brightness: 32,
      colorTemperature: 3650,
    });
    // 07:00 in Stockholm: three quarters of the way down.
    const morning = await fixture({ at: '2026-11-22T06:00:00Z' });
    morning.computer('desktop');
    await morning.engine.activateScene('scene.adaptive', user);
    await morning.advance(100);
    expect(morning.desired('lighting.desk')).toMatchObject({
      brightness: 44,
      colorTemperature: 3700,
    });
  });

  it('eases back through the morning while activity stays the same', async () => {
    // 09:00 in Stockholm, two hours before the usual look is back.
    const f = await fixture({ at: '2026-11-22T08:00:00Z' });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(100);
    expect(f.desired('lighting.desk')).toMatchObject({
      brightness: 61,
      colorTemperature: 3850,
    });
    for (let minute = 0; minute < 121; minute += 1) {
      f.computer('desktop');
      await f.advance(60_000);
    }
    // Changes smaller than a lamp shows (2 %, 100 K) are not sent again.
    const desk = f.desired('lighting.desk');
    expect(desk.brightness).toBeGreaterThanOrEqual(78);
    expect(desk.colorTemperature).toBeGreaterThanOrEqual(3900);
  });

  it('dims towards the evening on its own', async () => {
    // 16:30 in Stockholm; the curve starts to move at 17:00.
    const f = await fixture({ at: '2026-11-22T15:30:00Z' });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(100);
    expect(f.desired('lighting.desk').brightness).toBe(80);
    for (let minute = 0; minute < 211; minute += 1) {
      f.computer('desktop');
      await f.advance(60_000);
    }
    // 20:00: depth one quarter.
    expect(f.desired('lighting.desk')).toMatchObject({
      brightness: 68,
      colorTemperature: 3900,
    });
  });

  it('leaves ordinary scenes completely alone', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.plain', user);
    f.computer('video', { fullscreen: true });
    f.palette.set(true, [[255, 0, 0]]);
    await f.advance(10_000);
    expect(f.desired('lighting.ceiling').power).toBe(true);
    expect(f.desired('lighting.strip').rgb).toBeUndefined();
    expect(f.decisions).toEqual([]);
  });

  describe('music scene', () => {
    it('puts artwork colours on the accent lamp only, and returns to the scene when the music stops', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      await f.advance(100);
      expect(f.desired('lighting.strip').rgb).toBeUndefined();

      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      expect(f.desired('lighting.strip')).toMatchObject({
        power: true,
        rgb: [255, 40, 0],
      });
      expect(f.desired('lighting.ceiling').colorTemperature).toBe(2700);
      expect(f.desired('lighting.ceiling').rgb).toBeUndefined();

      // A new track recolours the lamp.
      await f.advance(2000);
      f.palette.set(true, [[0, 60, 255]]);
      await f.advance(100);
      expect(f.desired('lighting.strip').rgb).toEqual([0, 60, 255]);

      f.palette.set(false);
      await f.advance(8_100); // past the colour grace
      await f.advance(100);
      expect(f.desired('lighting.strip')).toMatchObject({
        colorTemperature: 2700,
      });
      expect(f.desired('lighting.strip').rgb).toBeUndefined();
      expect(f.engine.state.lighting.currentScene).toBe('scene.music');
    });

    it('keeps the colours through a short artwork gap and releases after the grace', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      expect(f.desired('lighting.strip').rgb).toEqual([255, 40, 0]);
      f.palette.set(true, []);
      await f.advance(3000);
      expect(f.desired('lighting.strip').rgb).toEqual([255, 40, 0]);
      await f.advance(6000);
      expect(f.desired('lighting.strip').rgb).toBeUndefined();
    });

    it('does not repeat commands for an unchanged palette', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      const before = f.adapter.dispatched.length;
      f.palette.set(true, [[254, 41, 0]]);
      await f.advance(5000);
      expect(f.adapter.dispatched.length).toBe(before);
    });

    it('respects a hand adjustment of the accent lamp', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      await f.engine.setLighting(
        'lighting.strip',
        { power: true, brightness: 10, rgb: [0, 255, 0] },
        { actor: user },
      );
      await f.advance(2000);
      f.palette.set(true, [[0, 60, 255]]);
      await f.advance(2000);
      expect(f.desired('lighting.strip').rgb).toEqual([0, 255, 0]);
      expect(f.controller.snapshot().heldByUser).toContain('lighting.strip');
    });

    it('keeps a hand adjustment when the music stops and the scene is restored', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      // A person adjusts a lamp the mode does not drive.
      await f.engine.setLighting(
        'lighting.desk',
        { power: true, brightness: 90 },
        { actor: user },
      );
      const before = f.adapter.dispatched.length;
      f.palette.set(false);
      await f.advance(8_100); // past the colour grace
      await f.advance(200);
      // The adjusted lamp is never touched, not even for a moment.
      expect(
        f.adapter.dispatched
          .slice(before)
          .some((command) => command.target === 'lighting.desk'),
      ).toBe(false);
      // The accent lamp is back on the scene; the adjusted lamp keeps its value.
      expect(f.desired('lighting.strip').rgb).toBeUndefined();
      expect(f.desired('lighting.desk').brightness).toBe(90);
      expect(
        f.engine.state.lighting.devices['lighting.desk']!.ownership.brightness,
      ).toMatchObject({ kind: 'override', actor: user });
    });

    it('leaves a lamp the person adjusted by hand when it was one the mode drove', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      await f.engine.setLighting(
        'lighting.strip',
        { power: true, brightness: 10, rgb: [0, 255, 0] },
        { actor: user },
      );
      f.palette.set(false);
      await f.advance(8_100); // past the colour grace
      await f.advance(200);
      expect(f.desired('lighting.strip').rgb).toEqual([0, 255, 0]);
      expect(f.desired('lighting.strip').brightness).toBe(10);
    });

    it('returns lamps to the scene after a restart that lost the controller state', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      f.controller.dispose();
      f.palette.set(false);
      await f.advance(8_100); // past the colour grace
      const restarted = new DynamicLightingController({
        clock: f.clock,
        engine: f.engine,
        palette: f.palette,
        config: DynamicLightingConfigSchema.parse({
          targets: {
            'lighting.ceiling': 'main',
            'lighting.desk': 'desk',
            'lighting.strip': 'accent',
            'lighting.monitor': 'backlight',
          },
          minChangeIntervalMs: 1000,
        }),
      });
      cleanups.push(() => restarted.dispose());
      await f.advance(200);
      expect(f.desired('lighting.strip').rgb).toBeUndefined();
    });

    it('retries the return to the scene when the engine refuses it first', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      const reapply = vi
        .spyOn(f.engine, 'releaseAutomaticLighting')
        .mockRejectedValueOnce(new Error('Automatic lighting is held'));
      f.palette.set(false);
      await f.advance(8_100); // past the colour grace
      await f.advance(200);
      expect(reapply).toHaveBeenCalledTimes(1);
      expect(f.desired('lighting.strip').rgb).toEqual([255, 40, 0]);
      await f.advance(15_000);
      expect(reapply).toHaveBeenCalledTimes(2);
      expect(f.desired('lighting.strip').rgb).toBeUndefined();
    });

    it('still returns to the scene when the music stopped while the room was empty', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      await f.engine.handlePresence({
        type: 'presence.changed',
        presence: 'confirmed_empty',
        personCount: 0,
      });
      await f.advance(2000);
      f.palette.set(false);
      await f.advance(8_100); // past the colour grace
      await f.engine.handlePresence({
        type: 'presence.changed',
        presence: 'occupied',
        personCount: 1,
      });
      await f.advance(2000);
      expect(f.desired('lighting.strip').rgb).toBeUndefined();
    });

    it('starts over when the scene is selected again', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      await f.engine.activateScene('scene.music', user);
      await f.advance(100);
      expect(f.desired('lighting.strip').rgb).toEqual([255, 40, 0]);
    });

    it('stops following when another scene is chosen', async () => {
      const f = await fixture();
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      await f.engine.activateScene('scene.plain', user);
      await f.advance(100);
      f.palette.set(true, [[0, 60, 255]]);
      await f.advance(3000);
      expect(f.desired('lighting.strip').rgb).toBeUndefined();
      expect(f.controller.snapshot().mode).toBeNull();
    });
  });

  describe('adaptive scene', () => {
    it('does not let a slow instant lamp delay the others', async () => {
      const f = await fixture({ glide: { instant: ['lighting.desk'] } });
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      for (let i = 0; i < 20; i++) await f.advance(500);
      const dispatch = f.adapter.dispatch.bind(f.adapter);
      vi.spyOn(f.adapter, 'dispatch').mockImplementation((command) => {
        f.adapter.feedbackDelayMs =
          command.target === 'lighting.desk' ? 8_000 : 0;
        return dispatch(command);
      });
      const sent = f.adapter.dispatched.length;
      f.computer('video', { fullscreen: true });
      // Settle, then a fade's worth of time, all before the desk lamp answers.
      for (let i = 0; i < 22; i++) await f.advance(500);
      expect(
        new Set(f.adapter.dispatched.slice(sent).map((c) => c.target)),
      ).toEqual(new Set(targets));
      expect(f.desired('lighting.ceiling').power).toBe(false);
      // A newer look reaches the slow lamp once it has answered.
      f.computer('desktop');
      for (let i = 0; i < 30; i++) await f.advance(500);
      expect(f.desired('lighting.desk').power).toBe(true);
    });

    it('goes into a film on its own settle time, with instant lamps off at once', async () => {
      const f = await fixture({
        cinemaSettleMs: 1500,
        cinemaLevels: { 'lighting.strip': 2 },
        glide: { instant: ['lighting.desk'] },
      });
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      for (let i = 0; i < 20; i++) await f.advance(500);
      expect(f.desired('lighting.desk').power).toBe(true);
      const sent = f.adapter.dispatched.length;
      f.computer('video', { fullscreen: true });
      await f.advance(1400);
      expect(f.adapter.dispatched.length).toBe(sent);
      await f.advance(100);
      expect(f.adapter.dispatched[sent]).toMatchObject({
        target: 'lighting.desk',
        values: { power: false },
      });
      // The others still fade.
      expect(f.desired('lighting.ceiling').power).toBe(true);
      for (let i = 0; i < 20; i++) await f.advance(500);
      expect(f.desired('lighting.strip').brightness).toBe(2);
      // Leaving the film waits the ordinary settle time.
      f.computer('desktop');
      await f.advance(3900);
      expect(f.desired('lighting.desk').power).toBe(false);
      await f.advance(200);
      expect(f.desired('lighting.desk')).toMatchObject({ power: true });
      expect(f.desired('lighting.desk').brightness).toBeGreaterThan(50);
    });

    it('dims for full-screen video only after the situation settles', async () => {
      const f = await fixture();
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(100);
      expect(f.desired('lighting.desk')).toMatchObject({
        power: true,
        colorTemperature: 4000,
      });

      f.computer('video', { fullscreen: true });
      await f.advance(1000);
      expect(f.desired('lighting.desk').power).toBe(true); // not settled yet
      await f.advance(4000);
      expect(f.desired('lighting.desk').power).toBe(false);
      expect(f.desired('lighting.ceiling').power).toBe(false);
      expect(f.desired('lighting.strip').brightness).toBeLessThanOrEqual(6);
      expect(f.controller.snapshot()).toMatchObject({
        situation: 'cinema',
        reason: 'fullscreen_media',
      });

      f.computer('desktop');
      await f.advance(5000);
      expect(f.desired('lighting.desk').power).toBe(true);
    });

    it('treats a browser video blocker as cinema when the agent could not classify the activity', async () => {
      const f = await fixture();
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(100);
      f.listed.blockers = [{ app: 'Zen', reason: 'Playing video' }];
      f.computer('desktop', { fullscreen: true });
      await f.advance(5000);
      expect(f.controller.snapshot()).toMatchObject({
        situation: 'cinema',
        reason: 'fullscreen_media',
      });
      expect(f.desired('lighting.desk').power).toBe(false);
    });

    it('does not mistake music in a full-screen window for a film', async () => {
      const f = await fixture();
      f.computer('music', {
        fullscreen: true,
        audio: { playing: true, applications: ['spotify'], roles: ['music'] },
        media: [
          {
            player: 'spotify',
            identity: null,
            desktopEntry: null,
            playback: 'playing',
            title: null,
            artists: null,
            album: null,
            contentType: 'audio/mpeg',
          },
        ],
      });
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(5000);
      expect(f.controller.snapshot().situation).not.toBe('cinema');
    });

    it('ignores an audio-only blocker', async () => {
      const f = await fixture();
      f.computer('desktop', { fullscreen: true });
      f.listed.blockers = [{ app: 'Firefox', reason: 'Playing audio' }];
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(5000);
      expect(f.controller.snapshot().situation).not.toBe('cinema');
    });

    it('settles on time even while an idle deadline is also pending', async () => {
      const f = await fixture();
      f.computer('idle', { idle: true });
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(100);
      expect(f.desired('lighting.desk').power).toBe(true);
      f.computer('video', { idle: true, fullscreen: true });
      await f.advance(5000);
      expect(f.desired('lighting.desk').power).toBe(false);
      expect(f.controller.snapshot().situation).toBe('cinema');
    });

    it('ignores a brief full-screen blip', async () => {
      const f = await fixture();
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(100);
      f.computer('video', { fullscreen: true });
      await f.advance(2000);
      f.computer('desktop');
      await f.advance(10_000);
      expect(f.desired('lighting.desk').power).toBe(true);
    });

    it('moves to the lounge after the computer has been idle long enough', async () => {
      const f = await fixture();
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(100);
      f.computer('idle', { idle: true });
      await f.advance(200_000);
      expect(f.desired('lighting.desk').power).toBe(true);
      await f.advance(120_000);
      expect(f.desired('lighting.desk').power).toBe(false);
      expect(f.controller.snapshot().situation).toBe('lounge');
    });

    it('falls back to the scene look while the computer is unavailable', async () => {
      const f = await fixture();
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(100);
      expect(f.desired('lighting.desk').colorTemperature).toBe(4000);
      f.engine.acceptComputerObservation({
        deviceId: 'desktop',
        availability: 'offline',
        freshness: 'stale',
        reason: 'offline',
        observedAt: null,
        receivedAt: null,
        sessionId: null,
        sequence: null,
        lastEvent: null,
        observed: unknownComputerReadings(),
        activity: {
          classification: 'unknown',
          source: 'desktop-agent',
          basis: null,
        },
      });
      await f.advance(10_000);
      expect(f.desired('lighting.desk')).toMatchObject({
        power: true,
        brightness: 40,
        colorTemperature: 2700,
      });
    });

    it('does nothing while the room is empty', async () => {
      const f = await fixture();
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(100);
      await f.engine.handlePresence({
        type: 'presence.changed',
        presence: 'confirmed_empty',
        personCount: 0,
      });
      const before = f.adapter.dispatched.length;
      f.computer('video', { fullscreen: true });
      await f.advance(20_000);
      expect(
        f.adapter.dispatched
          .slice(before)
          .some((command) => command.values.power === true),
      ).toBe(false);
    });

    it('follows at once on entry when Dynamisk was selected in an empty room', async () => {
      const f = await fixture();
      await f.engine.handlePresence({
        type: 'presence.changed',
        presence: 'confirmed_empty',
        personCount: 0,
      });
      f.computer('desktop');
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(MIN);
      await f.engine.handlePresence({
        type: 'presence.changed',
        presence: 'occupied',
        personCount: 1,
      });
      await f.advance(100);
      // No settle against a situation that never was: the desk look at once.
      expect(f.controller.snapshot().situation).toBe('desk');
      expect(f.desired('lighting.desk')).toMatchObject({
        power: true,
        brightness: 80,
        colorTemperature: 4000,
      });
    });

    it('sends the current look again when someone comes back', async () => {
      const f = await fixture();
      f.computer('desktop');
      await f.engine.activateScene('scene.music', user);
      f.palette.set(true, [[255, 40, 0]]);
      await f.advance(100);
      await f.engine.handlePresence({
        type: 'presence.changed',
        presence: 'confirmed_empty',
        personCount: 0,
      });
      await f.advance(2000);
      f.palette.set(true, [[0, 60, 255]]);
      await f.engine.handlePresence({
        type: 'presence.changed',
        presence: 'occupied',
        personCount: 1,
      });
      await f.advance(2000);
      expect(f.desired('lighting.strip').rgb).toEqual([0, 60, 255]);
    });

    describe('game cover', () => {
      const playing = {
        activeApplication: { id: 'cs2', resourceClass: 'steam_app_730' },
      };

      it('dims the room for a full-screen game and colours the accent lamp with its cover', async () => {
        const f = await fixture();
        f.computer('gaming', { ...playing, fullscreen: true });
        await f.engine.activateScene('scene.adaptive', user);
        await f.advance(5000);
        expect(f.desired('lighting.strip').rgb).toBeUndefined();
        expect(f.desired('lighting.ceiling').power).toBe(false);

        f.games.set('730', [[240, 120, 20]]);
        await f.advance(1500);
        expect(f.desired('lighting.strip')).toMatchObject({
          power: true,
          brightness: 6,
          rgb: [240, 120, 20],
        });
        expect(f.controller.snapshot().evidence).toContain(
          'Accent lamps carry the colours of the game cover',
        );
      });

      it('uses the fixed colour of a game without a Steam cover', async () => {
        const f = await fixture({
          gameColors: { 'Velocidrone.x86_64': '#ffa600' },
        });
        f.computer('gaming', {
          activeApplication: { id: '', resourceClass: 'velocidrone.x86_64' },
          fullscreen: true,
        });
        await f.engine.activateScene('scene.adaptive', user);
        await f.advance(5000);
        expect(f.desired('lighting.strip')).toMatchObject({
          power: true,
          brightness: 6,
          rgb: [255, 166, 0],
        });
        expect(f.controller.snapshot().evidence).toContain(
          'Accent lamps carry the colours of the game cover',
        );
        expect(f.decisions.at(-1)).toContain(
          '{gaming, full screen, front unknown}',
        );
        // A game that has no colour keeps the plain dim light.
        f.computer('gaming', {
          activeApplication: { id: '', resourceClass: 'other.x86_64' },
          fullscreen: true,
        });
        await f.advance(70_000);
        expect(f.desired('lighting.strip').rgb).toBeUndefined();
      });

      it('lets the game cover win over background music', async () => {
        const f = await fixture();
        f.computer('gaming', { ...playing, fullscreen: true });
        f.palette.set(true, [[0, 60, 255]]);
        await f.engine.activateScene('scene.adaptive', user);
        await f.advance(100);
        f.games.set('730', [[240, 120, 20]]);
        await f.advance(1500);
        expect(f.desired('lighting.strip').rgb).toEqual([240, 120, 20]);
      });

      it('keeps the cover through a short alt-tab and drops it afterwards', async () => {
        const f = await fixture();
        f.computer('gaming', { ...playing, fullscreen: true });
        await f.engine.activateScene('scene.adaptive', user);
        f.games.set('730', [[240, 120, 20]]);
        await f.advance(5000);
        f.computer('desktop', {
          activeApplication: { id: 'firefox', resourceClass: 'firefox' },
        });
        await f.advance(2000);
        expect(f.desired('lighting.strip').rgb).toEqual([240, 120, 20]);
        for (let i = 0; i < 7; i++) await f.advance(2000);
        expect(f.desired('lighting.strip').rgb).toBeUndefined();
      });

      it('counts the alt-tab grace from the moment the game is lost, not from the last heartbeat', async () => {
        const f = await fixture();
        f.computer('gaming', { ...playing, fullscreen: true });
        await f.engine.activateScene('scene.adaptive', user);
        f.games.set('730', [[240, 120, 20]]);
        await f.advance(1500);
        // Steady play: the agent only repeats the state every 30 s.
        for (let i = 0; i < 4; i++) {
          await f.advance(30_000);
          f.computer('gaming', { ...playing, fullscreen: true });
          await f.advance(100);
        }
        await f.advance(29_000);
        f.computer('desktop', {
          activeApplication: { id: 'firefox', resourceClass: 'firefox' },
        });
        await f.advance(1500);
        expect(f.desired('lighting.strip').rgb).toEqual([240, 120, 20]);
      });

      it('ignores a game that is not a Steam game, and a Musik scene', async () => {
        const f = await fixture();
        f.games.set('730', [[240, 120, 20]]);
        f.computer('gaming', {
          activeApplication: { id: 'x', resourceClass: 'lutris' },
          fullscreen: true,
        });
        await f.engine.activateScene('scene.adaptive', user);
        await f.advance(5000);
        expect(f.desired('lighting.strip').rgb).toBeUndefined();

        f.computer('gaming', { ...playing, fullscreen: true });
        await f.engine.activateScene('scene.music', user);
        await f.advance(5000);
        expect(f.desired('lighting.strip').rgb).toBeUndefined();
      });
    });
  });

  it('follows the retained computer state right after a restart, without an unknown step', async () => {
    const f = await fixture();
    // The agent's last heartbeat was 12 s ago; the broker replays it on subscribe.
    retainedReplay(f, 12_000);
    expect(f.engine.state.computer.devices['desktop']).toMatchObject({
      availability: 'online',
      freshness: 'fresh',
    });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(100);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'desk',
      reason: 'computer_in_use',
    });
    expect(f.decisions.join('\n')).not.toContain('computer_unavailable');
  });

  it('stays unknown after a restart when the retained state missed a heartbeat', async () => {
    const f = await fixture();
    retainedReplay(f, 40_000);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(100);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'unknown',
      reason: 'computer_unavailable',
    });
  });
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const MIN = 60_000;
const SEC = 1000;
const zen = { id: 'zen', resourceClass: 'zen' };
const konsole = { id: 'org.kde.konsole', resourceClass: 'konsole' };
const game = { id: 'steam_app_620', resourceClass: 'steam_app_620' };

type View = {
  /** The agent's own classification; it sees a paused video as plain desktop. */
  activity?: ComputerActivityClass;
  fullscreen?: boolean;
  /** What KWin's active-window flag says, when it differs from the browser's. */
  kwinFullscreen?: boolean;
  app?: { id: string; resourceClass: string };
  category?: 'video' | 'mail' | 'assistant';
  page?: 'watch' | 'home' | 'results' | null;
  media?: 'playing' | 'paused' | 'ended' | 'loading' | null;
  /** Epoch ms the player entered its state, and the last use of the page. */
  stateAt?: number;
  interactionAt?: number | null;
  pageAt?: number;
  activatedAt?: number;
  visible?: Array<{
    app: { id: string; resourceClass: string };
    share: number;
    active?: boolean;
  }>;
  backgroundPlaying?: boolean;
};

/** One agent snapshot: the browser block is as fresh as the snapshot itself. */
function show(f: Fixture, view: View): void {
  const now = f.clock.now();
  const category = view.category ?? 'video';
  f.computer(view.activity ?? 'desktop', {
    fullscreen: view.kwinFullscreen ?? view.fullscreen ?? false,
    activeApplication: view.app ?? zen,
    browser: {
      name: 'zen',
      updatedAt: now,
      focused: (view.app ?? zen) === zen,
      windows: [
        {
          focused: (view.app ?? zen) === zen,
          focusedAt: now - 30 * MIN,
          state: view.fullscreen ? 'fullscreen' : 'normal',
          tab: {
            category,
            site: category === 'video' ? 'youtube' : null,
            page: view.page === undefined ? 'watch' : view.page,
            pageAt: view.pageAt ?? now - 30 * MIN,
            activatedAt: view.activatedAt ?? now - 30 * MIN,
            audible: view.media === 'playing',
            visible: true,
            media: view.media
              ? {
                  state: view.media,
                  stateAt: view.stateAt ?? now - 30 * MIN,
                  changedAt: now - 30 * MIN,
                  fullscreen: view.fullscreen ?? false,
                  ad: false,
                  live: false,
                  interactionAt: view.interactionAt ?? null,
                }
              : null,
          },
        },
      ],
      background: view.backgroundPlaying
        ? [
            {
              category: 'video',
              site: 'youtube',
              state: 'playing',
              audible: true,
            },
          ]
        : [],
    },
    ...(view.visible
      ? {
          visibleApplications: view.visible.map((entry) => ({
            id: entry.app.id,
            resourceClass: entry.app.resourceClass,
            fullscreen: false,
            active: entry.active ?? false,
            sharePercent: entry.share,
          })),
        }
      : {}),
  });
}

/** Advances time, sending the same view every 20 s as the extension's keepalive does. */
async function stay(f: Fixture, ms: number, view: () => View): Promise<void> {
  for (let left = ms; left > 0; left -= 20 * SEC) {
    await f.advance(Math.min(20 * SEC, left));
    show(f, view());
  }
}

describe('dynamic lighting controller with browser context', () => {
  it('sees a full-screen video the active-window flag missed as a cinema', async () => {
    const f = await fixture({});
    show(f, {
      activity: 'video',
      fullscreen: true,
      kwinFullscreen: false,
      media: 'playing',
    });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      reason: 'fullscreen_media',
    });
  });

  it('does not make a windowed video a cinema just because the browser is in front', async () => {
    const f = await fixture({});
    show(f, {
      activity: 'video',
      fullscreen: false,
      media: 'playing',
    });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('keeps a full-screen room dark through a pause, and lets go only after the hold', async () => {
    const f = await fixture({ viewing: { pausedHoldMs: 10 * MIN } });
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    expect(f.controller.snapshot().situation).toBe('cinema');

    const pausedAt = f.clock.now();
    const paused = (): View => ({
      fullscreen: true,
      media: 'paused',
      stateAt: pausedAt,
    });
    show(f, paused());
    await stay(f, 9 * MIN, paused);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      hold: { reason: 'paused' },
    });
    expect(f.desired('lighting.desk').power).toBe(false);
    expect(f.desired('lighting.strip').brightness).toBeLessThanOrEqual(6);

    await stay(f, 2 * MIN, paused);
    expect(f.controller.snapshot().situation).toBe('desk');
    expect(f.desired('lighting.desk').power).toBe(true);
  });

  it('stays dark longer while the page is being used', async () => {
    const f = await fixture({ viewing: { pausedHoldMs: 10 * MIN } });
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    const pausedAt = f.clock.now();
    let used: number | null = null;
    const view = (): View => ({
      fullscreen: true,
      media: 'paused',
      stateAt: pausedAt,
      interactionAt: used,
    });
    show(f, view());
    await stay(f, 9 * MIN, view);
    used = f.clock.now();
    await stay(f, 9 * MIN, view);
    // 18 minutes after the pause, but the page was used 9 minutes ago.
    expect(f.controller.snapshot().situation).toBe('cinema');
    await stay(f, 2 * MIN, view);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('reacts within seconds when another page comes in front, though the video is still paused', async () => {
    const f = await fixture();
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    const pausedAt = f.clock.now();
    show(f, { fullscreen: true, media: 'paused', stateAt: pausedAt });
    await f.advance(2 * MIN);
    expect(f.controller.snapshot().situation).toBe('cinema');

    // Leaving full screen for the mail tab.
    const switchedAt = f.clock.now();
    const mail = (): View => ({
      category: 'mail',
      page: null,
      media: null,
      activatedAt: switchedAt,
    });
    show(f, mail());
    await f.advance(3 * SEC);
    show(f, mail());
    expect(f.controller.snapshot().situation).toBe('cinema');
    await f.advance(5 * SEC);
    show(f, mail());
    await f.advance(500);
    expect(f.controller.snapshot().situation).toBe('desk');
    expect(f.desired('lighting.desk').power).toBe(true);
  });

  it('holds while looking for the next video and follows once that stops', async () => {
    const f = await fixture({ viewing: { browsingHoldMs: 4 * MIN } });
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);

    // Esc out of full screen, back to the YouTube home page.
    let pageAt = f.clock.now();
    const browsing = (): View => ({
      page: 'home',
      media: null,
      pageAt,
      activatedAt: pageAt - 20 * MIN,
    });
    show(f, browsing());
    await stay(f, 3 * MIN, browsing);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      hold: { reason: 'browsing_next' },
    });
    // A search is a new page: the hold starts again.
    pageAt = f.clock.now();
    await stay(f, 3 * MIN, browsing);
    expect(f.controller.snapshot().situation).toBe('cinema');
    await stay(f, 2 * MIN, browsing);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('follows quickly when another application comes in front of a paused video', async () => {
    const f = await fixture();
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    const pausedAt = f.clock.now();
    show(f, { fullscreen: true, media: 'paused', stateAt: pausedAt });
    await f.advance(MIN);
    expect(f.controller.snapshot().situation).toBe('cinema');
    show(f, { app: konsole, media: 'paused', stateAt: pausedAt });
    await f.advance(3 * SEC);
    show(f, { app: konsole, media: 'paused', stateAt: pausedAt });
    expect(f.controller.snapshot().situation).toBe('cinema');
    await f.advance(4 * SEC);
    show(f, { app: konsole, media: 'paused', stateAt: pausedAt });
    await f.advance(500);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('keeps a paused film dark through a short trip out of the room', async () => {
    const f = await fixture({ viewing: { pausedHoldMs: 10 * MIN } });
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    const pausedAt = f.clock.now();
    const paused = (): View => ({
      fullscreen: true,
      media: 'paused',
      stateAt: pausedAt,
    });
    show(f, paused());
    await stay(f, 30 * SEC, paused);
    expect(f.controller.snapshot().situation).toBe('cinema');

    // Out to fetch a drink, back two minutes later; the film is still paused.
    await f.engine.handlePresence({
      type: 'presence.changed',
      presence: 'confirmed_empty',
      personCount: 0,
    });
    await stay(f, 2 * MIN, paused);
    await f.engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    await stay(f, MIN, paused);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      hold: { reason: 'paused' },
    });
    expect(f.desired('lighting.desk').power).toBe(false);
    expect(f.desired('lighting.ceiling').power).toBe(false);

    // The hold still ends on time, counted from the pause.
    await stay(f, 7 * MIN, paused);
    expect(f.controller.snapshot().situation).toBe('desk');
    expect(f.desired('lighting.desk').power).toBe(true);
  });

  it('settles a change that happened while the room was empty from the return', async () => {
    const f = await fixture();
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    await f.engine.handlePresence({
      type: 'presence.changed',
      presence: 'confirmed_empty',
      personCount: 0,
    });
    await f.advance(5 * MIN);
    // The film was closed for the terminal while nobody was in the room.
    f.computer('desktop', { activeApplication: konsole });
    await f.engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    await f.advance(2 * SEC);
    expect(f.controller.snapshot().situation).toBe('cinema');
    expect(f.desired('lighting.desk').power).toBe(false);
    await f.advance(3 * SEC);
    expect(f.controller.snapshot().situation).toBe('desk');
    expect(f.desired('lighting.desk').power).toBe(true);
  });

  it('does not hold against a lock', async () => {
    const f = await fixture();
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    const pausedAt = f.clock.now();
    show(f, { fullscreen: true, media: 'paused', stateAt: pausedAt });
    await f.advance(30 * SEC);
    f.computer('idle', { locked: true, fullscreen: true });
    await f.advance(6 * SEC);
    expect(f.controller.snapshot().situation).toBe('lounge');
  });

  it('is a cinema when a game and a video fill the screen side by side', async () => {
    const f = await fixture();
    const split = (): View => ({
      activity: 'gaming',
      app: game,
      media: 'playing',
      visible: [
        { app: game, share: 50, active: true },
        { app: zen, share: 50 },
      ],
    });
    show(f, split());
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    expect(f.controller.snapshot()).toMatchObject({
      situation: 'cinema',
      reason: 'tiled_media',
    });
    expect(f.desired('lighting.desk').power).toBe(false);
  });

  it('is only a desk when the game has the screen and the browser is out of sight', async () => {
    const f = await fixture();
    show(f, {
      activity: 'gaming',
      app: game,
      media: 'playing',
      visible: [
        { app: game, share: 60, active: true },
        { app: konsole, share: 40 },
      ],
    });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('does not take a video playing in a hidden tab for watching', async () => {
    const f = await fixture();
    f.listed.blockers = [{ app: 'Zen', reason: 'Playing video' }];
    show(f, {
      fullscreen: true,
      category: 'mail',
      page: null,
      media: null,
      backgroundPlaying: true,
    });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    expect(f.controller.snapshot().situation).not.toBe('cinema');
  });

  it('keeps the earlier behaviour when the browser feed is off', async () => {
    const f = await fixture({ viewing: { enabled: false } });
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(5 * SEC);
    show(f, { fullscreen: true, media: 'paused' });
    await f.advance(6 * SEC);
    expect(f.controller.snapshot().situation).toBe('desk');
  });
});

describe('dynamic lighting controller glides', () => {
  const glide = {
    enabled: true,
    darkenMs: 6000,
    brightenMs: 4000,
    quickMs: 1800,
    colorMs: 2000,
    stepMs: 400,
  };

  async function trace(f: Fixture, target: string, ms: number, step = 100) {
    const out: Array<{
      at: number;
      power: boolean | undefined;
      brightness: number | undefined;
    }> = [];
    for (let t = 0; t < ms; t += step) {
      await f.advance(step);
      const desired = f.desired(target);
      out.push({
        at: t + step,
        power: desired.power,
        brightness: desired.brightness,
      });
    }
    return out;
  }

  it('eases the lamps up to the desk look in steps instead of one jump', async () => {
    const f = await fixture({ glide });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    const seen = await trace(f, 'lighting.desk', 6000);
    const brightness = seen.map((entry) => entry.brightness ?? 0);
    // From the scene's 40 % to the desk's 80 %, never going backwards.
    for (let i = 1; i < brightness.length; i++)
      expect(brightness[i]!).toBeGreaterThanOrEqual(brightness[i - 1]!);
    expect(brightness.at(-1)).toBe(80);
    const values = [...new Set(brightness)];
    expect(values.length).toBeGreaterThanOrEqual(4);
    expect(values.length).toBeLessThanOrEqual(14);
    for (let i = 1; i < values.length; i++)
      expect(values[i]! - values[i - 1]!).toBeLessThanOrEqual(10);
  });

  it('dims for a film over the dark-going time, and turns main and desk off at the end', async () => {
    const f = await fixture({ glide });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(6 * SEC);
    f.computer('video', { fullscreen: true });
    await f.advance(4 * SEC);
    const seen = await trace(f, 'lighting.desk', 8 * SEC);
    const powered = seen.filter((entry) => entry.power !== false);
    expect(powered.length).toBeGreaterThan(40);
    const brightness = powered.map((entry) => entry.brightness ?? 0);
    for (let i = 1; i < brightness.length; i++)
      expect(brightness[i]!).toBeLessThanOrEqual(brightness[i - 1]!);
    expect(f.desired('lighting.desk').power).toBe(false);
    expect(f.desired('lighting.strip').brightness).toBeLessThanOrEqual(8);
  });

  it('turns round half way through a fade without a jump', async () => {
    const f = await fixture({ glide, settleMs: 500 });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(6 * SEC);
    f.computer('video', { fullscreen: true });
    // The fade to the film starts after the settle; stop three seconds into it.
    for (let t = 0; t < 36; t++) await f.advance(100);
    const midway = f.desired('lighting.desk').brightness!;
    expect(midway).toBeGreaterThan(8);
    expect(midway).toBeLessThan(75);
    // Back to the desk before the fade is over.
    f.computer('desktop');
    const trail: number[] = [midway];
    for (let i = 0; i < 90; i++) {
      await f.advance(100);
      const desired = f.desired('lighting.desk');
      trail.push(desired.power === false ? 0 : (desired.brightness ?? 0));
    }
    const sent = trail.filter((value, i) => i === 0 || value !== trail[i - 1]);
    // It stays lit all the way round (never down to off) and ends at the desk look.
    expect(Math.min(...sent)).toBeGreaterThan(0);
    // Never more than a few points between two commands.
    for (let i = 1; i < sent.length; i++)
      expect(Math.abs(sent[i]! - sent[i - 1]!)).toBeLessThanOrEqual(12);
    expect(trail.at(-1)).toBe(80);
  });

  it('brightens faster when a person has plainly started something else', async () => {
    const f = await fixture({ glide, viewing: { pausedHoldMs: 10 * MIN } });
    show(f, { activity: 'video', fullscreen: true, media: 'playing' });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(12 * SEC);
    const pausedAt = f.clock.now();
    show(f, { fullscreen: true, media: 'paused', stateAt: pausedAt });
    await f.advance(MIN);
    const switchedAt = f.clock.now();
    const mail = (): View => ({
      category: 'mail',
      page: null,
      media: null,
      activatedAt: switchedAt,
    });
    show(f, mail());
    await stay(f, 7 * SEC, mail);
    expect(f.controller.snapshot().situation).toBe('desk');
    // quickMs is 1.8 s; the ordinary time is 4 s.
    const seen = await trace(f, 'lighting.desk', 3 * SEC);
    const done = seen.find((entry) => entry.brightness === 80);
    expect(done).toBeDefined();
    expect(done!.at).toBeLessThanOrEqual(2500);
  });

  it('leaves a lamp alone once a person has adjusted it during a fade', async () => {
    const f = await fixture({ glide });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(2 * SEC);
    await f.engine.setLighting(
      'lighting.desk',
      { power: true, brightness: 23 },
      { actor: user },
    );
    await f.advance(100);
    const sentBefore = f.adapter.dispatched.filter(
      (c) => c.target === 'lighting.desk',
    ).length;
    await f.advance(8 * SEC);
    const sentAfter = f.adapter.dispatched.filter(
      (c) => c.target === 'lighting.desk',
    ).length;
    expect(sentAfter).toBe(sentBefore);
    expect(f.desired('lighting.desk').brightness).toBe(23);
    expect(f.controller.snapshot().heldByUser).toContain('lighting.desk');
  });

  it('starts afresh when a scene is selected again during a fade', async () => {
    const f = await fixture({ glide });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(2 * SEC);
    await f.engine.activateScene('scene.plain', user);
    await f.advance(10 * SEC);
    expect(f.desired('lighting.desk')).toMatchObject({
      brightness: 40,
      colorTemperature: 2700,
    });
    expect(f.controller.snapshot().mode).toBeNull();
  });

  it('keeps fading the other lamps while one lamp does not answer', async () => {
    const f = await fixture({ glide });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(6 * SEC);
    // The ceiling's next command is answered only after 10 s.
    const dispatch = f.adapter.dispatch.bind(f.adapter);
    let hung = false;
    f.adapter.dispatch = async (command) => {
      if (command.target === 'lighting.ceiling' && !hung) {
        hung = true;
        await new Promise<void>((resolve) =>
          f.clock.setTimeout(resolve, 10 * SEC),
        );
      }
      return dispatch(command);
    };
    f.computer('video', { fullscreen: true });
    await f.advance(4 * SEC);
    const before = f.adapter.dispatched.filter(
      (command) => command.target === 'lighting.desk',
    ).length;
    const seen = await trace(f, 'lighting.desk', 6500);
    const steps =
      f.adapter.dispatched.filter(
        (command) => command.target === 'lighting.desk',
      ).length - before;
    // The desk lamp fades in its usual steps and ends off on time.
    expect(steps).toBeGreaterThanOrEqual(8);
    expect(seen.at(-1)!.power).toBe(false);
    // The ceiling catches up once its reply has come.
    await f.advance(5 * SEC);
    expect(f.desired('lighting.ceiling').power).toBe(false);
  });

  it('sends no more than one command per step to a lamp while it fades', async () => {
    const f = await fixture({ glide });
    f.computer('desktop');
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(10 * SEC);
    const sent = f.adapter.dispatched.filter(
      (c) => c.target === 'lighting.desk',
    );
    // A fade of 4 s in steps of at least 0.4 s: about a dozen commands, not dozens.
    expect(sent.length).toBeLessThanOrEqual(14);
  });

  it('ends exactly on a new look that arrives while the last step is on its way', async () => {
    const f = await fixture({
      glide: {
        enabled: true,
        darkenMs: 6000,
        brightenMs: 4000,
        quickMs: 1800,
        colorMs: 2000,
        stepMs: 400,
      },
    });
    await f.engine.activateScene('scene.music', user);
    const first: Rgb = [255, 40, 0];
    const next: Rgb = [235, 70, 0];
    f.palette.set(true, [[0, 60, 255]]);
    for (let i = 0; i < 60; i++) await f.advance(100);
    // The strip answers in 300 ms from here on.
    let armed = false;
    let lastStepSent = false;
    const dispatch = f.adapter.dispatch.bind(f.adapter);
    f.adapter.dispatch = async (command) => {
      if (command.target === 'lighting.strip') {
        if (
          armed &&
          JSON.stringify(command.values.rgb) === JSON.stringify(first)
        )
          lastStepSent = true;
        armed = true;
        await new Promise<void>((resolve) => f.clock.setTimeout(resolve, 300));
      }
      return dispatch(command);
    };
    f.palette.set(true, [first]);
    for (let i = 0; i < 60 && !lastStepSent; i++) await f.advance(100);
    expect(lastStepSent).toBe(true);
    // The next track's colour arrives before the lamp has answered that step.
    f.palette.set(true, [next]);
    for (let i = 0; i < 60; i++) await f.advance(100);
    const strip = f.adapter.dispatched.filter(
      (c) => c.target === 'lighting.strip',
    );
    expect(strip.at(-1)!.values.rgb).toEqual(next);
  });
});
