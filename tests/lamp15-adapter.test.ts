import { describe, expect, it } from 'vitest';
import { HomeAssistantLightingAdapter } from '../src/adapters/home-assistant-lighting.js';
import type { LightingObservation } from '../src/adapters/simulated-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import {
  chooseLamp,
  Lamp15ConfigSchema,
  type Lamp15Transport,
} from '../src/adapters/lamp15.js';
import { ipv4BroadcastAddresses } from '../src/runtime/lamp15-transport.js';
import { FakeLamp15, FakeLan } from './support/fake-lamp15.js';

const front = 'lighting.yeelight_monitor_front';
const rear = 'lighting.yeelight_monitor_back';
const frontEntity = 'light.yeelight_lamp15';
const rearEntity = 'light.yeelight_lamp15_ambilight';

async function flush(): Promise<void> {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}

/** Lets time pass in small steps, so reply timeouts and retries interleave. */
async function run(clock: FakeClock, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) {
    clock.advanceBy(100);
    await flush();
  }
}

function setup(
  lamp15: Record<string, unknown> = {},
  options: { alive?: boolean; prepare?: (lamp: FakeLamp15) => void } = {},
) {
  const clock = new FakeClock(1_000);
  const lamp = new FakeLamp15();
  lamp.alive = options.alive ?? true;
  options.prepare?.(lamp);
  const haCalls: Array<{ url: string; body: unknown }> = [];
  const logs: string[] = [];
  const adapter = new HomeAssistantLightingAdapter(
    {
      baseUrl: 'http://ha.test:8123',
      token: 'secret',
      entities: { [front]: frontEntity, [rear]: rearEntity },
    },
    async (input, init) => {
      haCalls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json([]);
    },
    clock,
    {
      lamp15: {
        config: {
          host: '192.0.2.108',
          front: { target: front },
          rear: { target: rear },
          ...lamp15,
        },
        transport: lamp,
        log: (message) => logs.push(message),
      },
    },
  );
  const observations: LightingObservation[] = [];
  const unsubscribe = adapter.subscribe((observation) =>
    observations.push(observation),
  );
  return { adapter, clock, lamp, haCalls, observations, logs, unsubscribe };
}

function haState(entity: string, state: string, attributes = {}) {
  return {
    entity_id: entity,
    new_state: { entity_id: entity, state, attributes },
  };
}

const latest = (observations: LightingObservation[], target: string) =>
  observations.filter((observation) => observation.target === target).at(-1);

describe('lamp15 native lighting', () => {
  it('drives the front with a perceptual curve and the configured fade', async () => {
    const s = setup({ front: { target: front, transitionMs: 700 } });
    await flush();
    await s.adapter.dispatch({
      id: 'c1',
      target: front,
      values: { power: true, brightness: 12, colorTemperature: 2700 },
    });
    const packet = Buffer.from(s.lamp.sent(0x01).at(-1)!);
    expect(packet[4]).toBe(0b111);
    expect(packet.readUInt16LE(5)).toBe(369);
    expect(packet.readUInt16LE(7)).toBe(2700);
    expect(packet.readUInt16LE(9)).toBe(700);
    expect(latest(s.observations, front)).toMatchObject({
      commandId: 'c1',
      values: { power: true, brightness: 12, colorTemperature: 2700 },
      colorMode: 'color_temp',
    });
    // Immediate commands (entry prelight) switch without a fade.
    await s.adapter.dispatch({
      id: 'c2',
      target: front,
      values: { power: true, brightness: 1 },
      immediate: true,
    });
    const dim = Buffer.from(s.lamp.sent(0x01).at(-1)!);
    expect(dim.readUInt16LE(5)).toBe(1);
    expect(dim.readUInt16LE(9)).toBe(0);
    // A command's own fade (the dial's turns) replaces the configured one.
    await s.adapter.dispatch({
      id: 'c3',
      target: front,
      values: { brightness: 30 },
      transitionMs: 100,
    });
    expect(Buffer.from(s.lamp.sent(0x01).at(-1)!).readUInt16LE(9)).toBe(100);
    expect(s.haCalls).toEqual([]);
  });

  it('reports a clamped colour temperature as the requested one', async () => {
    const s = setup();
    await flush();
    await s.adapter.dispatch({
      id: 'c1',
      target: front,
      values: { power: true, brightness: 50, colorTemperature: 2200 },
    });
    expect(s.lamp.frontKelvin).toBe(2700);
    expect(latest(s.observations, front)?.values.colorTemperature).toBe(2200);
  });

  it('never sends colour to the white-only front', async () => {
    const s = setup();
    await flush();
    await expect(
      s.adapter.dispatch({
        id: 'c1',
        target: front,
        values: { power: true, rgb: [255, 0, 0] },
      }),
    ).rejects.toThrow('white only');
  });

  it('scales the rear colour by brightness and reports it back exactly', async () => {
    const s = setup({ rear: { target: rear, maxBrightness: 80 } });
    await flush();
    await s.adapter.dispatch({
      id: 'c1',
      target: rear,
      values: { power: true, brightness: 42, rgb: [35, 180, 255] },
    });
    const scale = Math.pow(0.42 * 0.8, 1 / 2.2);
    expect(s.lamp.rear).toEqual([
      Math.round(35 * scale),
      Math.round(180 * scale),
      Math.round(255 * scale),
    ]);
    expect(Buffer.from(s.lamp.sent(0x02).at(-1)!).readUInt16LE(7)).toBe(500);
    expect(latest(s.observations, rear)).toMatchObject({
      values: { power: true, brightness: 42, rgb: [35, 180, 255] },
      colorMode: 'rgb',
    });
    // A brightness-only change keeps the colour.
    await s.adapter.dispatch({
      id: 'c2',
      target: rear,
      values: { brightness: 100 },
    });
    expect(latest(s.observations, rear)?.values).toEqual({
      power: true,
      brightness: 100,
      rgb: [35, 180, 255],
    });
    // A white rear shows the tint of that colour temperature.
    await s.adapter.dispatch({
      id: 'c3',
      target: rear,
      values: { colorTemperature: 2700 },
    });
    expect(s.lamp.rear[0]).toBeGreaterThan(s.lamp.rear[2]);
    expect(latest(s.observations, rear)).toMatchObject({
      values: { colorTemperature: 2700, brightness: 100 },
      colorMode: 'color_temp',
    });
    await s.adapter.dispatch({
      id: 'c4',
      target: rear,
      values: { power: false },
    });
    expect(s.lamp.rear).toEqual([0, 0, 0]);
    expect(latest(s.observations, rear)?.values).toEqual({ power: false });
  });

  it('reads changes made by another LAN client from the status poll', async () => {
    const s = setup();
    await flush();
    s.lamp.frontOn = true;
    s.lamp.frontPermille = 1000;
    s.lamp.frontKelvin = 6500;
    s.clock.advanceBy(5_000);
    await flush();
    expect(latest(s.observations, front)).toMatchObject({
      values: { power: true, brightness: 100, colorTemperature: 6500 },
      provenance: { source: 'lamp15.status' },
    });
    // Unchanged polls stay quiet.
    const count = s.observations.length;
    s.clock.advanceBy(5_000);
    await flush();
    expect(s.observations.length).toBe(count);
  });

  it('ignores the stock entity while the native firmware answers', async () => {
    const s = setup();
    await flush();
    const before = s.observations.length;
    expect(
      s.adapter.acceptStateChangedEvent(haState(frontEntity, 'unavailable')),
    ).toBe(true);
    expect(s.observations.length).toBe(before);
  });

  it('falls back to Home Assistant when the lamp stops answering, and returns', async () => {
    const s = setup({ boot: { profile: { name: 'quality' } } });
    await flush();
    expect(s.lamp.posts).toEqual(['/profile?name=quality']);
    s.adapter.acceptStateChangedEvent(
      haState(rearEntity, 'on', {
        supported_color_modes: ['rgb'],
        color_mode: 'rgb',
        rgb_color: [255, 0, 0],
        brightness: 128,
      }),
    );
    // A power cut: the lamp boots stock firmware and the native port is silent.
    s.lamp.alive = false;
    await run(s.clock, 12_000);
    expect(s.adapter.lamp15?.link).toBe('down');
    expect(s.logs.some((line) => line.includes('not answering'))).toBe(true);
    // Unavailable first, then the stock entity's state speaks for the rear.
    const rearSeen = s.observations.filter((o) => o.target === rear);
    expect(rearSeen.at(-2)?.availability).toBe('unavailable');
    expect(rearSeen.at(-1)?.values).toEqual({
      power: true,
      brightness: 50,
      rgb: [255, 0, 0],
    });
    await s.adapter.dispatch({
      id: 'c1',
      target: rear,
      values: { power: true, rgb: [0, 0, 255] },
    });
    expect(s.haCalls.at(-1)).toEqual({
      url: 'http://ha.test:8123/api/services/light/turn_on',
      body: { entity_id: rearEntity, rgb_color: [0, 0, 255] },
    });
    // The native firmware is back (fresh boot): push its settings again and
    // report a recovery rather than a manual change.
    s.lamp.alive = true;
    s.lamp.uptimeS = 3;
    await run(s.clock, 6_000);
    expect(s.adapter.lamp15?.link).toBe('native');
    expect(s.lamp.posts).toEqual([
      '/profile?name=quality',
      '/profile?name=quality',
    ]);
    const back = s.observations.filter((o) => o.target === rear).slice(-2);
    expect(back[0]?.availability).toBe('unavailable');
    expect(back[1]?.values).toEqual({ power: false });
  });

  it('falls back for a command the lamp does not answer', async () => {
    const s = setup({}, { alive: false });
    const sending = s.adapter.dispatch({
      id: 'c1',
      target: front,
      values: { power: true, brightness: 50 },
    });
    // Two tries at the known address, then a search, then the fallback.
    await run(s.clock, 3_000);
    await sending;
    expect(s.haCalls.at(-1)?.body).toEqual({
      entity_id: frontEntity,
      brightness_pct: 50,
    });
  });

  it('notices a reboot by the uptime going backwards', async () => {
    const s = setup({ boot: { back: { max_pm: 800 } } });
    await flush();
    s.lamp.uptimeS = 5_000;
    s.clock.advanceBy(5_000);
    await flush();
    s.lamp.uptimeS = 4;
    s.lamp.frontOn = false;
    s.clock.advanceBy(5_000);
    await flush();
    expect(s.lamp.posts).toEqual(['/back?max_pm=800', '/back?max_pm=800']);
    expect(s.logs.at(-1)).toContain('after a reboot');
  });

  it('pushes the fade curve with the profile', async () => {
    const s = setup({ boot: { profile: { name: 'quality', fade: 'linear' } } });
    await flush();
    expect(s.lamp.posts).toEqual(['/profile?name=quality&fade=linear']);
    const config = {
      front: { target: front },
      rear: { target: rear },
    };
    expect(
      Lamp15ConfigSchema.safeParse({
        ...config,
        boot: { profile: { fade: 'smooth' } },
      }).success,
    ).toBe(true);
    expect(
      Lamp15ConfigSchema.safeParse({
        ...config,
        boot: { profile: { fade: 'cubic' } },
      }).success,
    ).toBe(false);
  });

  it('streams the rear only while it is on and nobody else streams', async () => {
    const s = setup({ rear: { target: rear, maxBrightness: 50 } });
    await flush();
    const lamp15 = s.adapter.lamp15!;
    const frame = new Float32Array(120).fill(1);
    expect(lamp15.sendRearFrame(frame)).toBe(false);
    await s.adapter.dispatch({
      id: 'c1',
      target: rear,
      values: { power: true, rgb: [255, 0, 0] },
    });
    expect(lamp15.sendRearFrame(frame)).toBe(true);
    const packet = Buffer.from(s.lamp.frames.at(-1)!);
    // The bar's max brightness scales stream frames too.
    expect(packet.readUInt16LE(2)).toBe(Math.round(0.5 * 0xffff));
    // Turning the rear off ends Lugn's own stream with the fade.
    await s.adapter.dispatch({
      id: 'c2',
      target: rear,
      values: { power: false },
    });
    expect(s.lamp.sent(0x03).at(-1)?.[4]).toBe(1);
    expect(lamp15.sendRearFrame(frame)).toBe(false);
  });

  it('leaves a stream from another sender alone', async () => {
    const s = setup();
    await flush();
    await s.adapter.dispatch({
      id: 'c1',
      target: rear,
      values: { power: true, rgb: [255, 0, 0] },
    });
    s.lamp.streamLive = true; // a computer's screen ambilight
    s.clock.advanceBy(5_000);
    await flush();
    expect(s.adapter.lamp15!.streamReady()).toBe(false);
    await s.adapter.dispatch({
      id: 'c2',
      target: rear,
      values: { power: false },
    });
    expect(s.lamp.sent(0x03).at(-1)?.[4]).toBe(0);
  });

  it('stops polling without listeners and closes the socket', async () => {
    const s = setup();
    await flush();
    s.unsubscribe();
    const sent = s.lamp.control.length;
    s.clock.advanceBy(60_000);
    await flush();
    expect(s.lamp.control.length).toBe(sent);
    s.adapter.close();
    expect(s.lamp.closed).toBe(true);
  });

  it('requires the lamp15 targets to keep their fallback entities', () => {
    expect(
      () =>
        new HomeAssistantLightingAdapter(
          {
            baseUrl: 'http://ha.test:8123',
            token: 'secret',
            entities: { [front]: frontEntity },
          },
          fetch,
          new FakeClock(),
          {
            lamp15: {
              config: {
                host: '192.0.2.108',
                front: { target: front },
                rear: { target: rear },
              },
              transport: new FakeLamp15(),
            },
          },
        ),
    ).toThrow('must be mapped in entities');
  });

  it('brings the engine back to its scene when the native firmware returns', async () => {
    const s = setup();
    await flush();
    const engine = new LugnEngine(s.clock, {
      adapter: s.adapter,
      deviceIds: [front, rear],
      scenes: [
        {
          id: 'scene.party',
          name: 'Party',
          lighting: {
            [front]: { power: true, brightness: 12, colorTemperature: 2700 },
            [rear]: { power: true, brightness: 42, rgb: [35, 180, 255] },
          },
        },
      ],
    });
    await engine.activateScene('scene.party', { type: 'user' });
    await flush();
    expect(engine.state.lighting.devices[front]?.observed).toMatchObject({
      power: true,
      brightness: 12,
    });
    // A watchdog reset in native firmware (after /confirm): state is gone.
    s.lamp.uptimeS = 1;
    s.lamp.frontOn = false;
    s.lamp.rear = [0, 0, 0];
    s.clock.advanceBy(5_000);
    await flush();
    for (let i = 0; i < 10; i++) {
      s.clock.advanceBy(1_000);
      await flush();
    }
    expect(s.lamp.frontOn).toBe(true);
    expect(s.lamp.frontPermille).toBe(369);
    expect(s.lamp.rear.some((channel) => channel > 0)).toBe(true);
    expect(engine.state.lighting.devices[rear]?.ownership.power?.kind).toBe(
      'scene',
    );
    engine.dispose();
  });

  describe('finding the lamp', () => {
    function discovering(
      transport: Lamp15Transport,
      lamp15: Record<string, unknown> = {},
    ) {
      const clock = new FakeClock(1_000);
      const logs: string[] = [];
      const adapter = new HomeAssistantLightingAdapter(
        {
          baseUrl: 'http://ha.test:8123',
          token: 'secret',
          entities: { [front]: frontEntity, [rear]: rearEntity },
        },
        async () => Response.json([]),
        clock,
        {
          lamp15: {
            config: {
              front: { target: front },
              rear: { target: rear },
              ...lamp15,
            },
            transport,
            log: (message) => logs.push(message),
          },
        },
      );
      const observations: LightingObservation[] = [];
      adapter.subscribe((observation) => observations.push(observation));
      return { adapter, clock, logs, observations };
    }

    it('logs once when the firmware confirms itself', async () => {
      const lamp = new FakeLamp15();
      const s = discovering(lamp, { host: lamp.ip });
      await run(s.clock, 1_000);
      expect(s.logs.at(-1)).toContain('not confirmed yet');
      lamp.confirmed = true;
      await run(s.clock, 12_000);
      expect(
        s.logs.filter((line) => line.endsWith('confirmed itself')),
      ).toHaveLength(1);
    });

    it('finds a lamp without a configured host by broadcast', async () => {
      const lamp = new FakeLamp15();
      lamp.ip = '192.0.2.77';
      const s = discovering(lamp, { boot: { back: { max_pm: 900 } } });
      await run(s.clock, 1_000);
      expect(s.adapter.lamp15?.link).toBe('native');
      expect(s.adapter.lamp15?.host).toBe('192.0.2.77');
      expect(lamp.posts).toEqual(['/back?max_pm=900']);
      expect(s.logs).toContain('lamp15 found at 192.0.2.77');
    });

    it('follows the lamp to a new address without falling back', async () => {
      const lamp = new FakeLamp15();
      const s = discovering(lamp, { host: '192.0.2.108' });
      await run(s.clock, 1_000);
      await s.adapter.dispatch({
        id: 'c1',
        target: rear,
        values: { power: true, rgb: [255, 0, 0] },
      });
      lamp.ip = '192.0.2.140'; // a new DHCP lease
      await run(s.clock, 12_000);
      expect(s.adapter.lamp15?.link).toBe('native');
      expect(s.adapter.lamp15?.host).toBe('192.0.2.140');
      expect(s.logs.at(-1)).toBe(
        'lamp15 answers at a new address 192.0.2.140 (was 192.0.2.108)',
      );
      expect(
        s.observations.some(
          (observation) => observation.availability === 'unavailable',
        ),
      ).toBe(true); // only the first contact, never a fallback
      expect(s.logs.some((line) => line.includes('not answering'))).toBe(false);
      const frames = lamp.frames.length;
      expect(
        s.adapter.lamp15!.sendRearFrame(new Float32Array(120).fill(0.1)),
      ).toBe(true);
      expect(lamp.frames.length).toBe(frames + 1);
    });

    it('chooses among several answering lamps deterministically', async () => {
      const ips = ['192.0.2.90', '192.0.2.12', '192.0.2.130'];
      const lan = new FakeLan(
        ips.map((ip) => Object.assign(new FakeLamp15(), { ip })),
      );
      const s = discovering(lan);
      await run(s.clock, 1_000);
      expect(s.adapter.lamp15?.host).toBe('192.0.2.12');
      expect(s.logs).toContain(
        'several lamp15 bars answered (192.0.2.12, 192.0.2.90, 192.0.2.130); using 192.0.2.12',
      );
      expect(chooseLamp(ips, null, '192.0.2.130')).toBe('192.0.2.130');
      expect(chooseLamp(ips, '192.0.2.90', '192.0.2.130')).toBe('192.0.2.90');
      expect(chooseLamp([], null, undefined)).toBeNull();
    });

    it('falls back when nothing answers anywhere, and finds the lamp later', async () => {
      const lamp = new FakeLamp15();
      lamp.alive = false;
      lamp.ip = '192.0.2.50';
      const s = discovering(lamp, { host: '192.0.2.108' });
      await run(s.clock, 2_000);
      expect(s.adapter.lamp15?.link).toBe('down');
      lamp.alive = true;
      await run(s.clock, 7_000);
      expect(s.adapter.lamp15?.link).toBe('native');
      expect(s.adapter.lamp15?.host).toBe('192.0.2.50');
    });
  });
});

describe('lamp15 wireless dial and operating information', () => {
  function dialSetup(operating = true, dialSeq = 0) {
    const s = setup(
      {},
      {
        prepare: (lamp) => {
          if (operating) {
            lamp.version = [1, 2, 0];
            lamp.operating = { resetReason: 1, adc: 115, heap: 31_000 };
          }
          lamp.rssi = -63;
          lamp.dialSeq = dialSeq;
        },
      },
    );
    const lamp15 = s.adapter.lamp15!;
    const events: Array<{ gesture: string; seq: number; step: number }> = [];
    lamp15.onDial((event) =>
      events.push({ gesture: event.gesture, seq: event.seq, step: event.step }),
    );
    return { ...s, lamp15, events };
  }

  it('keeps a 30-byte status working and reports no dial', async () => {
    const s = dialSetup(false);
    await flush();
    expect(s.lamp15.link).toBe('native');
    expect(s.lamp15.lastStatus).toMatchObject({
      firmware: '0.3.1',
      rssiDbm: -63,
      resetReason: null,
      dialSeq: null,
    });
    expect(s.lamp15.dial).toBeNull();
  });

  it('hands on each dial event once, from the lamp in use only', async () => {
    const s = dialSetup(true, 40);
    await flush();
    expect(s.lamp15.lastStatus).toMatchObject({
      resetReason: 1,
      boardAdcRaw: 115,
      freeHeap: 31_000,
      dialSeq: 40,
    });
    expect(s.lamp15.dial).toEqual({
      events: 0,
      missed: 0,
      last: null,
      lastAt: null,
    });
    s.clock.advanceBy(50);
    s.lamp.dial(4, 1);
    s.lamp.dial(5, -1);
    s.lamp.dial(6, -1);
    expect(s.events).toEqual([
      { gesture: 'right', seq: 41, step: 1 },
      { gesture: 'left', seq: 42, step: -1 },
      { gesture: 'long_press', seq: 43, step: -1 },
    ]);
    // Another device on the LAN cannot turn the room.
    s.lamp.dial(1, 0, { from: '192.168.10.50' });
    expect(s.events).toHaveLength(3);
    expect(s.lamp15.dial).toEqual({
      events: 3,
      missed: 0,
      last: 'long_press',
      lastAt: 1_050,
    });
  });

  it('counts missed events, never replaying them', async () => {
    const s = dialSetup();
    await flush();
    // A jump in the event counter: two events were lost on the way.
    s.lamp.dial(4, 1, { lost: true });
    s.lamp.dial(4, 1, { lost: true });
    s.lamp.dial(4, 1);
    expect(s.events.map((event) => event.seq)).toEqual([3]);
    expect(s.lamp15.dial).toMatchObject({ events: 1, missed: 2 });
    // The last event of a turn lost: the status counter shows it. It is
    // counted once it stays ahead past the grace (the datagram may still be
    // on its way).
    s.lamp.dial(5, -1, { lost: true });
    s.clock.advanceBy(5_000);
    await flush();
    expect(s.lamp15.dial).toMatchObject({ events: 1, missed: 2 });
    s.clock.advanceBy(5_000);
    await flush();
    expect(s.lamp15.dial).toMatchObject({ events: 1, missed: 3 });
    // A late copy of the counted event is not replayed.
    s.lamp.dialSeq -= 1;
    s.lamp.dial(5, -1);
    expect(s.events).toHaveLength(1);
    // After a reboot the counter starts again without counting misses.
    s.lamp.uptimeS = 5_000;
    s.clock.advanceBy(5_000);
    await flush();
    s.lamp.uptimeS = 3;
    s.lamp.dialSeq = 0;
    s.clock.advanceBy(5_000);
    await flush();
    s.lamp.dial(1, 0);
    expect(s.events.at(-1)).toMatchObject({ gesture: 'press', seq: 1 });
    expect(s.lamp15.dial).toMatchObject({ events: 2, missed: 3 });
  });

  it('a failing dial listener never disturbs the lamp', async () => {
    const s = dialSetup();
    await flush();
    s.lamp15.onDial(() => {
      throw new Error('boom');
    });
    s.lamp.dial(4, 1);
    expect(s.events).toHaveLength(1);
    expect(s.logs.at(-1)).toContain('dial listener failed: boom');
    await s.adapter.dispatch({
      id: 'c1',
      target: front,
      values: { power: true, brightness: 50 },
    });
    expect(latest(s.observations, front)?.values.brightness).toBe(50);
  });
});

describe('ipv4BroadcastAddresses', () => {
  it('lists the limited and every directed IPv4 broadcast', () => {
    expect(
      ipv4BroadcastAddresses(() => ({
        lo: [
          {
            address: '127.0.0.1',
            netmask: '255.0.0.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:00',
            internal: true,
            cidr: '127.0.0.1/8',
          },
        ],
        eth0: [
          {
            address: '192.0.2.20',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:01',
            internal: false,
            cidr: '192.0.2.20/24',
          },
          {
            address: 'fe80::1',
            netmask: 'ffff:ffff:ffff:ffff::',
            family: 'IPv6',
            mac: '00:00:00:00:00:01',
            internal: false,
            cidr: 'fe80::1/64',
            scopeid: 2,
          },
        ],
        wg0: [
          {
            address: '10.8.1.5',
            netmask: '255.255.252.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:02',
            internal: false,
            cidr: '10.8.1.5/22',
          },
        ],
      })),
    ).toEqual(['255.255.255.255', '192.0.2.255', '10.8.3.255']);
  });

  it('falls back to the limited broadcast where interfaces cannot be listed', () => {
    // The hardened service has no netlink socket, so this call throws there.
    expect(
      ipv4BroadcastAddresses(() => {
        throw new Error(
          'uv_interface_addresses returned Unknown system error 97',
        );
      }),
    ).toEqual(['255.255.255.255']);
  });
});
