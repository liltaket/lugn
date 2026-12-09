import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomeAssistantLightingAdapter } from '../src/adapters/home-assistant-lighting.js';
import {
  LightingDeliveryUnknownError,
  type LightingObservation,
} from '../src/adapters/simulated-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { DeviceInfoApi } from '../src/application/device-info-api.js';
import { FakeClock } from '../src/core/clock.js';
import { rgbToLinear16 } from '../src/core/lb100.js';
import { Lb100Controller, Lb100ConfigSchema } from '../src/adapters/lb100.js';
import { createSocket } from 'node:dgram';
import { createLb100Transport } from '../src/runtime/lb100-transport.js';
import { FakeLb100 } from './support/fake-lb100.js';

const target = 'lighting.cleverio_bar';
const other = 'lighting.desk';

/** Real loopback I/O, fake Lugn time: lets datagrams and HTTP land. */
const io = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup(lb100: Record<string, unknown> = {}) {
  const lamp = new FakeLb100();
  await lamp.start();
  const clock = new FakeClock(1_000);
  const haCalls: string[] = [];
  const logs: string[] = [];
  const adapter = new HomeAssistantLightingAdapter(
    {
      baseUrl: 'http://ha.test:8123',
      token: 'secret',
      entities: { [other]: 'light.desk' },
    },
    async (input) => {
      haCalls.push(String(input));
      return Response.json([]);
    },
    clock,
    {
      lb100: {
        config: {
          target,
          host: '127.0.0.1',
          discover: false,
          // Never the real port: a strip on the LAN announces there.
          announcePort: false,
          controlPort: lamp.controlPort,
          streamPort: lamp.streamPort,
          httpPort: lamp.httpPort,
          boot: { calib: { warm_k: 2700, cold_k: 6200, floor: 11 } },
          ...lb100,
        },
        transport: createLb100Transport(),
        log: (message) => logs.push(message),
      },
    },
  );
  const observations: LightingObservation[] = [];
  const unsubscribe = adapter.subscribe((observation) =>
    observations.push(observation),
  );
  cleanups.push(async () => {
    unsubscribe();
    adapter.close();
    await lamp.stop();
  });
  const controller = adapter.lb100!;
  // First contact: status, boot settings, /info.
  await vi.waitFor(() => {
    expect(controller.link).toBe('native');
    expect(lamp.calibPosts).toHaveLength(1);
    expect(controller.deviceInfo().infoAt).not.toBeNull();
  });
  return { adapter, controller, clock, lamp, haCalls, observations, logs };
}

const latest = (observations: LightingObservation[]) => observations.at(-1);

describe('LB100 native strip', () => {
  it('reaches the strip, pushes its boot settings and reads its info', async () => {
    const s = await setup();
    expect(
      Object.fromEntries(new URLSearchParams(s.lamp.calibPosts[0])),
    ).toEqual({ warm_k: '2700', cold_k: '6200', floor: '11' });
    expect(s.observations[0]).toMatchObject({
      target,
      availability: 'unavailable',
    });
    expect(latest(s.observations)).toMatchObject({
      target,
      values: { power: false },
    });
    expect(s.logs[0]).toContain('LB100 native firmware 0.1.19 answering');
    expect(s.haCalls).toEqual([]);
  });

  it('sends white as WHITE and reads the reply back as sent', async () => {
    const s = await setup();
    await s.adapter.dispatch({
      id: 'white',
      target,
      values: { power: true, brightness: 12, colorTemperature: 2200 },
    });
    const packet = s.lamp.sent(0x01).at(-1)!;
    expect(packet).toHaveLength(11);
    expect(packet[3]).not.toBe(0);
    expect(packet[4]).toBe(0x07);
    expect(packet.readUInt16LE(5)).toBe(369);
    // Clamped to the strip's warm white point (boot calib warm_k).
    expect(packet.readUInt16LE(7)).toBe(2700);
    expect(packet.readUInt16LE(9)).toBe(500);
    expect(s.lamp).toMatchObject({ on: true, permille: 369, kelvin: 2700 });
    expect(latest(s.observations)).toMatchObject({
      commandId: 'white',
      values: { power: true, brightness: 12, colorTemperature: 2200 },
      colorMode: 'color_temp',
    });
    expect(s.haCalls).toEqual([]);
  });

  it('sends colour as COLOR, immediate without a fade, with the configured curve', async () => {
    const s = await setup({ curve: 'smooth' });
    await s.adapter.dispatch({
      id: 'red',
      target,
      values: { power: true, brightness: 100, rgb: [255, 40, 0] },
      immediate: true,
    });
    const packet = s.lamp.sent(0x02).at(-1)!;
    expect(packet).toHaveLength(16);
    expect(packet[4]).toBe(0x03);
    expect([
      packet.readUInt16LE(5),
      packet.readUInt16LE(7),
      packet.readUInt16LE(9),
    ]).toEqual(rgbToLinear16([255, 40, 0]));
    expect(packet.readUInt16LE(11)).toBe(1000);
    expect(packet.readUInt16LE(13)).toBe(0);
    expect(packet[15]).toBe(1);
    expect(latest(s.observations)).toMatchObject({
      commandId: 'red',
      values: { power: true, brightness: 100, rgb: [255, 40, 0] },
      colorMode: 'rgb',
    });
    // A brightness-only change keeps the colour.
    await s.adapter.dispatch({ id: 'dim', target, values: { brightness: 50 } });
    expect(s.lamp.sent(0x02)).toHaveLength(2);
    // A command's own fade (the dial's turns) replaces the configured one.
    await s.adapter.dispatch({
      id: 'turn',
      target,
      values: { brightness: 50 },
      transitionMs: 100,
    });
    expect(s.lamp.sent(0x02).at(-1)!.readUInt16LE(13)).toBe(100);
    expect(latest(s.observations)).toMatchObject({
      values: { power: true, brightness: 50, rgb: [255, 40, 0] },
    });
  });

  it('switches off with OFF and reads a change by another client', async () => {
    const s = await setup();
    await s.adapter.dispatch({ id: 'on', target, values: { power: true } });
    // Nothing known yet: on at the strip's own last brightness and white.
    expect(s.lamp.sent(0x01).at(-1)![4]).toBe(0x01);
    await s.adapter.dispatch({ id: 'off', target, values: { power: false } });
    const off = s.lamp.sent(0x03).at(-1)!;
    expect(off).toHaveLength(7);
    expect(off[4]).toBe(0);
    expect(s.lamp.on).toBe(false);
    expect(latest(s.observations)).toMatchObject({
      commandId: 'off',
      values: { power: false },
    });
    // Another LAN client lights it red; the next poll reports it.
    s.lamp.on = true;
    s.lamp.base = 2;
    s.lamp.permille = 1000;
    s.lamp.rgb = [65535, 0, 0];
    s.clock.advanceBy(5_000);
    await vi.waitFor(() =>
      expect(latest(s.observations)).toMatchObject({
        values: { power: true, brightness: 100, rgb: [255, 0, 0] },
      }),
    );
    expect(latest(s.observations)?.commandId).toBeUndefined();
  });

  it('treats a new boot_id in a reply as a reboot and pushes the settings again', async () => {
    const s = await setup();
    await s.adapter.dispatch({
      id: 'white',
      target,
      values: { power: true, brightness: 40, colorTemperature: 3000 },
    });
    const before = s.observations.length;
    const infoReads = s.lamp.infoReads;
    s.lamp.reboot();
    await s.adapter.dispatch({
      id: 'again',
      target,
      values: { power: true, brightness: 40, colorTemperature: 3000 },
    });
    const after = s.observations.slice(before);
    expect(after[0]).toMatchObject({ availability: 'unavailable' });
    expect(after.at(-1)).toMatchObject({
      commandId: 'again',
      values: { power: true, brightness: 40, colorTemperature: 3000 },
    });
    await vi.waitFor(() => {
      expect(s.lamp.calibPosts).toHaveLength(2);
      expect(s.lamp.infoReads).toBeGreaterThan(infoReads);
    });
    expect(s.logs.at(-1)).toContain('after a reboot (reset reason 1)');
  });

  it('polls status at once when /info shows a new boot_id', async () => {
    const s = await setup();
    s.lamp.reboot();
    await s.controller.refreshInfo();
    await vi.waitFor(() => {
      expect(s.lamp.calibPosts).toHaveLength(2);
      expect(s.controller.lastStatus?.bootId).toBe(s.lamp.bootId);
    });
    expect(s.observations.at(-2)).toMatchObject({
      availability: 'unavailable',
    });
  });

  it('reports the strip unavailable when it stops answering, and back when it answers', async () => {
    const s = await setup();
    s.lamp.alive = false;
    const outcome = s.adapter
      .dispatch({ id: 'lost', target, values: { power: true, brightness: 50 } })
      .then(
        () => null,
        (error: unknown) => error,
      );
    // Two attempts of 300 ms on Lugn's clock.
    for (let i = 0; i < 4; i++) {
      await io();
      s.clock.advanceBy(300);
    }
    expect(await outcome).toBeInstanceOf(LightingDeliveryUnknownError);
    expect(latest(s.observations)).toMatchObject({
      availability: 'unavailable',
    });
    expect(s.controller.deviceInfo().reachable).toBe(false);
    s.lamp.alive = true;
    s.clock.advanceBy(5_000);
    await vi.waitFor(() => expect(s.controller.link).toBe('native'));
    expect(s.controller.deviceInfo().reachable).toBe(true);
  });

  it('streams frames only while on, and ends its own stream with OFF', async () => {
    const s = await setup();
    expect(s.controller.sendFrame([1, 0, 0])).toBe(false);
    await s.adapter.dispatch({
      id: 'on',
      target,
      values: { power: true, brightness: 60, colorTemperature: 3000 },
    });
    expect(s.controller.sendFrame([1, 0, 0])).toBe(true);
    const strip = new Float32Array(40 * 3);
    for (let led = 0; led < 40; led++) strip[led * 3 + 2] = led < 20 ? 1 : 0;
    expect(s.controller.sendFrame(strip, 3)).toBe(true);
    expect(s.controller.sendFrame([0, 0, 0, 1, 0.5])).toBe(true);
    await vi.waitFor(() => expect(s.lamp.frames).toHaveLength(3));
    expect(s.lamp.frames[0]!.toString('hex')).toBe('2002ffff00000000');
    // An LED strip's frame becomes its mean colour: half blue.
    expect(s.lamp.frames[1]!.toString('hex')).toBe('2003000000000080');
    expect(s.lamp.frames[2]!.toString('hex')).toBe('2102000000000000ffff0080');
    await s.adapter.dispatch({ id: 'off', target, values: { power: false } });
    expect(s.lamp.sent(0x03).at(-1)![4]).toBe(1);
  });

  it('leaves another sender’s stream alone', async () => {
    const s = await setup();
    s.lamp.on = true;
    s.lamp.streamLive = true;
    s.clock.advanceBy(5_000);
    await vi.waitFor(() =>
      expect(s.controller.lastStatus?.streamLive).toBe(true),
    );
    expect(s.controller.sendFrame([1, 1, 1])).toBe(false);
    await s.adapter.dispatch({ id: 'off', target, values: { power: false } });
    expect(s.lamp.sent(0x03).at(-1)![4]).toBe(0);
  });

  it('exposes the device details for the About view', async () => {
    const s = await setup();
    const experience = new DeviceInfoApi(
      {
        snapshot: () => ({ routines: [] }),
        subscribe: () => () => undefined,
        request: async () => null,
      },
      [s.controller],
    );
    const changes = vi.fn();
    experience.subscribe(changes);
    expect(experience.snapshot()).toEqual({
      routines: [],
      deviceInfo: {
        [target]: {
          kind: 'lb100',
          deviceId: target,
          host: '127.0.0.1',
          mac: null,
          link: 'native',
          lastStatusAt: expect.any(Number),
          lastAnnounceAt: null,
          streamLive: false,
          ownStream: false,
          reachable: true,
          lastSeenAt: expect.any(Number),
          firmware: '0.1.19',
          uptimeS: 100,
          bootId: 0x1234_5678,
          resetReason: 0,
          rssiDbm: -48,
          confirmed: true,
          temperatureC: 39.4,
          temperatureMaxC: 41.2,
          thermalState: 0,
          thermalScalePermille: 1000,
          infoAt: expect.any(Number),
        },
      },
    });
    // Firmware without the guard: the fields are null, nothing fails.
    s.lamp.infoOverrides = { hw: { temp_c10: 401 } };
    await s.controller.refreshInfo();
    expect(changes).toHaveBeenCalled();
    expect(s.controller.deviceInfo()).toMatchObject({
      temperatureC: 40.1,
      temperatureMaxC: null,
      thermalState: null,
    });
  });

  it('lets the engine re-apply the scene after the strip rebooted dark', async () => {
    const s = await setup();
    const engine = new LugnEngine(s.clock, {
      adapter: s.adapter,
      deviceIds: [target, other],
      scenes: [
        {
          id: 'scene.evening',
          name: 'Kväll',
          lighting: {
            [target]: { power: true, brightness: 12, colorTemperature: 2700 },
          },
        },
      ],
    });
    cleanups.push(() => engine.dispose());
    await engine.activateScene('scene.evening', { type: 'user' });
    await vi.waitFor(() =>
      expect(engine.state.lighting.devices[target]?.observed).toMatchObject({
        power: true,
        brightness: 12,
      }),
    );
    s.lamp.reboot();
    for (let i = 0; i < 20 && !s.lamp.on; i++) {
      s.clock.advanceBy(1_000);
      await io(20);
    }
    expect(s.lamp).toMatchObject({ on: true, permille: 369, kelvin: 2700 });
    expect(
      engine.state.lighting.devices[target]?.ownership.power?.kind,
    ).not.toBe('manual');
  });
});

/** A UDP port free right now on 127.0.0.1. */
async function freePort(): Promise<number> {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

describe('LB100 announces (firmware 0.1.25+)', () => {
  const mac = 'D8:1F:12:30:45:9E';

  async function moved(otherMac: string | null = null) {
    // The strip is at 127.0.0.2; Lugn still has the old address.
    const lamp = new FakeLb100('127.0.0.2');
    lamp.mac = mac.toLowerCase();
    await lamp.start();
    const stranger = new FakeLb100('127.0.0.3');
    stranger.mac = otherMac;
    await stranger.start();
    const announcePort = await freePort();
    const logs: string[] = [];
    const clock = new FakeClock(1_000);
    const controller = new Lb100Controller(
      Lb100ConfigSchema.parse({
        target,
        host: '127.0.0.1',
        mac,
        discover: false,
        announcePort,
        controlPort: lamp.controlPort,
        streamPort: lamp.streamPort,
        httpPort: lamp.httpPort,
      }),
      createLb100Transport(),
      clock,
      () => undefined,
      (message) => logs.push(message),
    );
    cleanups.push(async () => {
      controller.close();
      await lamp.stop();
      await stranger.stop();
    });
    controller.start();
    // Two status attempts of 300 ms on Lugn's clock, then no search.
    for (let i = 0; i < 4; i++) {
      await io();
      clock.advanceBy(300);
    }
    await vi.waitFor(() => expect(controller.link).toBe('down'));
    return { lamp, stranger, controller, announcePort, logs };
  }

  it('follows an announce with the configured MAC to a new address', async () => {
    const s = await moved();
    await io(30); // the announce socket binds
    await s.lamp.announce(s.announcePort);
    await vi.waitFor(() => expect(s.controller.link).toBe('native'));
    expect(s.controller.host).toBe('127.0.0.2');
    expect(s.controller.deviceInfo()).toMatchObject({
      mac: 'd8:1f:12:30:45:9e',
      lastAnnounceAt: expect.any(Number),
    });
    expect(s.logs.join('\n')).toContain('announces a new address 127.0.0.2');
  });

  it('ignores another strip’s announce', async () => {
    const s = await moved('aa:bb:cc:dd:ee:ff');
    await io(30);
    await s.stranger.announce(s.announcePort);
    await io(50);
    expect(s.controller.host).toBe('127.0.0.1');
    expect(s.controller.deviceInfo().lastAnnounceAt).toBeNull();
  });
});
