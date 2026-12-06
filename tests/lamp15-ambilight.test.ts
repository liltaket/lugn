import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import {
  DynamicLightingController,
  type PaletteSource,
} from '../src/application/dynamic-lighting.js';
import {
  AMBILIGHT_UNDERLAY,
  AmbilightRequest,
} from '../src/application/lamp15-ambilight.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import {
  unknownComputerReadings,
  type ComputerObservation,
} from '../src/core/computer.js';
import {
  DynamicLightingConfigSchema,
  type ComputerActivityClass,
} from '../src/core/dynamic-lighting.js';
import {
  AmbilightHysteresis,
  ambilightWish,
  type AmbilightInputs,
} from '../src/core/lamp15-ambilight.js';
import type { LightingScene } from '../src/core/schemas.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('ambilightWish', () => {
  const base: AmbilightInputs = {
    dynamicMode: 'adaptive',
    screen: null,
    roomConfirmedEmpty: false,
    rearOff: false,
    rearHeldByHand: false,
  };
  const film = { kind: 'film' as const, reason: 'fullscreen_media' };
  const game = { kind: 'game' as const, reason: 'game_fullscreen' };

  it('follows the table', () => {
    const rows: Array<[Partial<AmbilightInputs>, string, string, boolean]> = [
      [{ screen: film }, 'cinema', 'fullscreen_media', false],
      [{ screen: game }, 'gaming', 'game_fullscreen', false],
      [{}, 'off', 'nothing_on_screen', false],
      [{ dynamicMode: 'music', screen: film }, 'off', 'music_mode', true],
      [{ dynamicMode: null, screen: game }, 'off', 'not_dynamic', true],
      [{ roomConfirmedEmpty: true, screen: film }, 'off', 'room_empty', true],
      [{ rearOff: true, screen: game }, 'off', 'rear_off', true],
      [{ rearHeldByHand: true, screen: film }, 'off', 'rear_set_by_hand', true],
    ];
    for (const [over, preset, reason, immediate] of rows)
      expect(ambilightWish({ ...base, ...over })).toEqual({
        preset,
        reason,
        immediate,
      });
  });
});

describe('AmbilightHysteresis', () => {
  const cinema = { preset: 'cinema' as const, reason: 'x', immediate: false };
  const gaming = { preset: 'gaming' as const, reason: 'g', immediate: false };
  const off = { preset: 'off' as const, reason: 'o', immediate: false };
  const hardOff = { preset: 'off' as const, reason: 'h', immediate: true };

  it('enters after enterMs and leaves after leaveMs', () => {
    const h = new AmbilightHysteresis({ enterMs: 3_000, leaveMs: 15_000 });
    expect(h.step(cinema, 0)).toMatchObject({
      ambilight: 'off',
      recheckInMs: 3_000,
    });
    expect(h.step(cinema, 2_999).ambilight).toBe('off');
    expect(h.step(cinema, 3_000).ambilight).toBe('cinema');
    // A pause or an alt-tab shorter than leaveMs changes nothing.
    expect(h.step(off, 4_000).ambilight).toBe('cinema');
    expect(h.step(off, 18_000).ambilight).toBe('cinema');
    expect(h.step(cinema, 18_500).ambilight).toBe('cinema');
    expect(h.step(off, 19_000).ambilight).toBe('cinema');
    expect(h.step(off, 34_000)).toEqual({
      ambilight: 'off',
      reason: 'o',
      recheckInMs: null,
    });
  });

  it('switches presets after enterMs and ends at once on a hard off', () => {
    const h = new AmbilightHysteresis({ enterMs: 3_000, leaveMs: 15_000 });
    h.step(cinema, 0);
    h.step(cinema, 3_000);
    expect(h.step(gaming, 4_000).ambilight).toBe('cinema');
    expect(h.step(gaming, 7_000).ambilight).toBe('gaming');
    expect(h.step(hardOff, 7_100)).toMatchObject({
      ambilight: 'off',
      reason: 'h',
    });
    // A blip shorter than enterMs never starts it.
    h.step(cinema, 8_000);
    expect(h.step(off, 9_000).ambilight).toBe('off');
    expect(h.step(cinema, 10_000).ambilight).toBe('off');
    expect(h.step(cinema, 12_999).ambilight).toBe('off');
  });
});

const targets = ['lighting.desk', 'lighting.strip', 'lighting.monitor_back'];
const rear = 'lighting.monitor_back';
const user = { type: 'user' as const, id: 'person' };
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

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

async function room() {
  const clock = new FakeClock(Date.parse('2026-11-22T11:00:00Z'));
  const engine = new LugnEngine(clock, {
    deviceIds: targets,
    adapter: new SimulatedLightingAdapter(clock),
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
  const palette: PaletteSource = {
    current: () => ({ playing: false, palette: [] }),
    subscribe: () => () => undefined,
  };
  const holder: { request?: AmbilightRequest } = {};
  const dynamic = new DynamicLightingController({
    clock,
    engine,
    palette,
    config: DynamicLightingConfigSchema.parse({
      targets: {
        'lighting.desk': 'desk',
        'lighting.strip': 'accent',
        [rear]: 'accent',
      },
      settleMs: 1_000,
      minChangeIntervalMs: 1_000,
      glide: { enabled: false },
    }),
    underlay: (target) => holder.request?.underlay(target) ?? null,
  });
  cleanups.push(() => dynamic.dispose());
  const decisions: string[] = [];
  const request = new AmbilightRequest({
    clock,
    engine,
    dynamic,
    rearTarget: rear,
    timing: { enterMs: 3_000, leaveMs: 15_000 },
    onChange: () => dynamic.observe(),
    onDecision: (line) => decisions.push(line),
  });
  holder.request = request;
  cleanups.push(() => request.dispose());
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
  /** Advances in steps, re-sending the computer's view like its heartbeat. */
  const run = async (ms: number, view?: () => void) => {
    for (let left = ms; left > 0; left -= 500) {
      clock.advanceBy(Math.min(500, left));
      view?.();
      await flush();
    }
  };
  return { clock, engine, dynamic, request, decisions, computer, run };
}

describe('AmbilightRequest with Dynamisk', () => {
  it('asks for cinema on a full-screen video and keeps the rear dim underneath', async () => {
    const r = await room();
    r.computer('desktop');
    await r.engine.activateScene('scene.adaptive', user);
    await r.run(2_000);
    expect(r.request.current().ambilight).toBe('off');
    const film = () => r.computer('video', { fullscreen: true });
    film();
    await r.run(2_000, film);
    // Dynamisk commits after settleMs; the request waits enterMs after that.
    expect(r.request.current().ambilight).toBe('off');
    await r.run(4_000, film);
    expect(r.request.current()).toEqual({
      ambilight: 'cinema',
      reason: 'fullscreen_media',
    });
    expect(r.dynamic.snapshot().screen).toEqual({
      kind: 'film',
      reason: 'fullscreen_media',
    });
    const device = r.engine.state.lighting.devices[rear]!;
    expect(device.effectiveDesired).toMatchObject(AMBILIGHT_UNDERLAY);
    // Placed as an automatic change: never a hand adjustment.
    expect(device.ownership.brightness?.kind).toBe('override');
    expect(
      device.ownership.brightness?.kind === 'override' &&
        device.ownership.brightness.actor.type,
    ).toBe('automation');
    expect(r.decisions.at(-1)).toBe(
      'screen ambilight: cinema (fullscreen_media)',
    );
  });

  it('prefers gaming, survives a short alt-tab and ends after leaveMs', async () => {
    const r = await room();
    r.computer('desktop');
    await r.engine.activateScene('scene.adaptive', user);
    const play = () => r.computer('gaming', { fullscreen: true });
    play();
    await r.run(8_000, play);
    expect(r.request.current().ambilight).toBe('gaming');
    const desk = () => r.computer('desktop');
    await r.run(10_000, desk);
    expect(r.request.current().ambilight).toBe('gaming');
    await r.run(3_000, play);
    await r.run(14_000, desk);
    expect(r.request.current().ambilight).toBe('gaming');
    await r.run(3_000, desk);
    expect(r.request.current().ambilight).toBe('off');
    // The rear is Dynamisk's own again.
    expect(
      r.engine.state.lighting.devices[rear]!.effectiveDesired.brightness,
    ).not.toBe(1);
  });

  it('ends at once for a hand on the rear and for the music mode', async () => {
    const r = await room();
    r.computer('desktop');
    await r.engine.activateScene('scene.adaptive', user);
    const film = () => r.computer('video', { fullscreen: true });
    await r.run(8_000, film);
    expect(r.request.current().ambilight).toBe('cinema');
    await r.engine.setLighting(
      rear,
      { power: true, rgb: [255, 0, 0] },
      { actor: user, source: 'test', reason: 'by hand' },
    );
    await r.run(500, film);
    expect(r.request.current()).toEqual({
      ambilight: 'off',
      reason: 'rear_set_by_hand',
    });
    await r.engine.activateScene('scene.adaptive', user);
    await r.run(8_000, film);
    expect(r.request.current().ambilight).toBe('cinema');
    await r.engine.activateScene('scene.music', user);
    await r.run(500, film);
    expect(r.request.current()).toEqual({
      ambilight: 'off',
      reason: 'music_mode',
    });
  });
});

async function freePort(): Promise<number> {
  const finder = createServer();
  await new Promise<void>((resolve) => finder.listen(0, '127.0.0.1', resolve));
  const address = finder.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  await new Promise<void>((resolve) => finder.close(() => resolve()));
  return address.port;
}

describe('GET /api/lamp15/ambilight', () => {
  const token = 'ambilight-token-0123456789';

  async function serve(withAmbilight: boolean) {
    const engine = new LugnEngine(
      new FakeClock(Date.parse('2026-10-04T12:00:00+02:00')),
    );
    cleanups.push(() => engine.dispose());
    const port = await freePort();
    const server = new LugnDisplayServer({
      host: '127.0.0.1',
      port,
      hubs: [
        {
          id: 'desk',
          role: 'desk',
          token: 'd'.repeat(32),
          castHost: '127.0.0.1',
        },
      ],
      capabilities: new CapabilityRegistry(engine),
      scenes: [...engine.scenes.values()],
      stateProvider: () => engine.state,
      ...(withAmbilight
        ? {
            ambilight: {
              token,
              current: () => ({
                ambilight: 'cinema' as const,
                reason: 'fullscreen_media',
              }),
            },
          }
        : {}),
    });
    await server.start();
    cleanups.push(() => server.stop());
    return `http://127.0.0.1:${port}/api/lamp15/ambilight`;
  }

  it('answers the preset with a valid bearer token only', async () => {
    const url = await serve(true);
    const ok = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      ambilight: 'cinema',
      reason: 'fullscreen_media',
    });
    for (const headers of [
      {},
      { authorization: `Bearer ${token}x` },
      { authorization: `Bearer ${token.slice(0, -1)}` },
      { authorization: `Basic ${token}` },
      { authorization: 'Bearer ' },
    ]) {
      const denied = await fetch(url, { headers });
      expect(denied.status).toBe(401);
      expect(denied.headers.get('www-authenticate')).toBe('Bearer');
      expect(await denied.json()).toEqual({ error: 'unauthorized' });
    }
    const post = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(post.status).toBe(405);
  });

  it('does not exist without the ambilight configuration', async () => {
    const url = await serve(false);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(404);
  });
});
