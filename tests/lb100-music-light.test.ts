import { describe, expect, it } from 'vitest';
import { Lb100MusicLightController } from '../src/application/lb100-music-light.js';
import { FakeClock } from '../src/core/clock.js';
import type {
  MusicFeatures,
  MusicProfile,
} from '../src/core/music-reactive.js';
import type { Ownership, RoomState } from '../src/core/schemas.js';

const strip = 'lighting.cleverio_bar';

function setup(
  options: {
    profile?: MusicProfile;
    rgb?: [number, number, number];
    colorTemperature?: number;
    brightness?: number;
    owner?: Ownership;
    screenAmbilight?: boolean;
  } = {},
) {
  const clock = new FakeClock(0);
  const engineListeners = new Set<() => void>();
  const state = {
    presence: { state: 'occupied' },
    lighting: {
      currentScene: 'scene.music',
      devices: {
        [strip]: {
          availability: 'available',
          observed: {
            power: true,
            brightness: options.brightness ?? 40,
            ...(options.colorTemperature !== undefined
              ? { colorTemperature: options.colorTemperature }
              : { rgb: options.rgb ?? [255, 0, 80] }),
          },
          effectiveDesired: { power: true },
          ownership: options.owner ? { rgb: options.owner } : {},
        },
      },
    },
  };
  const engine = {
    get state() {
      return state as unknown as RoomState;
    },
    stream: {
      subscribe(listener: () => void) {
        engineListeners.add(listener);
        return () => engineListeners.delete(listener);
      },
    },
  };
  const featureListeners = new Set<(f: MusicFeatures) => void>();
  let profile: MusicProfile = options.profile ?? 'beat';
  let ready = true;
  let screen = options.screenAmbilight ?? false;
  const frames: Array<{ at: number; frame: number[]; timeout: number }> = [];
  const decisions: string[] = [];
  const controller = new Lb100MusicLightController({
    clock,
    engine,
    target: strip,
    output: {
      streamReady: () => ready,
      sendFrame(channels, timeoutS = 2) {
        frames.push({
          at: clock.monotonicNow(),
          frame: Array.from(channels),
          timeout: timeoutS,
        });
        return true;
      },
    },
    reactive: {
      subscribe(listener) {
        featureListeners.add(listener);
        return () => featureListeners.delete(listener);
      },
      profile: () => profile,
    },
    supplyStep: 0.135,
    screenAmbilight: () => screen,
    onDecision: (message) => decisions.push(message),
  });
  const send = (f: Omit<MusicFeatures, 'receivedAt'>) => {
    const full = { ...f, receivedAt: clock.monotonicNow() };
    for (const listener of featureListeners) listener(full);
  };
  /** Music for `ms`, a kick every 500 ms. */
  const music = (ms: number) => {
    const end = clock.monotonicNow() + ms;
    let i = 0;
    while (clock.monotonicNow() < end) {
      send({
        level: [0.5, 0.3, 0.2],
        onset: [i % 50 === 0 ? 0.9 : 0, 0, 0],
        loudDb: -20,
        silent: false,
      });
      clock.advanceBy(10);
      i += 1;
    }
  };
  return {
    clock,
    state,
    frames,
    decisions,
    controller,
    music,
    send,
    publish: () => {
      for (const listener of engineListeners) listener();
    },
    setProfile: (p: MusicProfile) => {
      profile = p;
    },
    setReady: (value: boolean) => {
      ready = value;
    },
    setScreen: (value: boolean) => {
      screen = value;
    },
  };
}

const sum = (f: number[]) => f.reduce((a, b) => a + b, 0);

describe('LB100 music light', () => {
  it('streams nothing while the profile is album', () => {
    const s = setup({ profile: 'album' });
    s.music(2_000);
    expect(s.frames).toEqual([]);
  });

  it('beat: flashes on kicks over the colour Lugn set, at most every 10 ms', () => {
    const s = setup({ profile: 'beat', brightness: 60 });
    s.music(3_000);
    expect(s.controller.active).toBe(true);
    const late = s.frames.filter((f) => f.at >= 2_000);
    // 100 frames a second (one per measurement), short timeout.
    expect(late.length).toBeGreaterThanOrEqual(95);
    expect(late.every((f) => f.timeout === 1)).toBe(true);
    // Hue stays the colour Lugn set (pink: red leads, blue second, no green).
    for (const f of late) {
      expect(f.frame[1]!).toBeLessThan(0.01);
      expect(f.frame[0]!).toBeGreaterThan(f.frame[2]!);
    }
    // Bright on the kick (at 2.5 s), dim before the next (2.99 s).
    const onKick = late.find((f) => f.at === 2_500)!;
    const beforeNext = late.find((f) => f.at === 2_990)!;
    expect(sum(onKick.frame)).toBeGreaterThan(1.5 * sum(beforeNext.frame));
  });

  it('fades the beat out when the music stops, then ends the stream', () => {
    const s = setup({ profile: 'beat', brightness: 60 });
    s.music(2_000);
    const playing = s.frames.length;
    s.clock.advanceBy(3_000);
    expect(s.controller.active).toBe(false);
    // Frames kept coming while the beat faded, then stopped.
    expect(s.frames.length).toBeGreaterThan(playing + 20);
    const last = s.frames.at(-1)!;
    expect(last.at).toBeLessThan(2_000 + 1_600);
    expect(s.decisions.at(-1)).toContain('music stopped');
  });

  it('steps aside for the screen ambilight, a hand, an empty room and an off strip', () => {
    const cases: Array<(s: ReturnType<typeof setup>) => void> = [
      (s) => s.setScreen(true),
      (s) => {
        s.state.lighting.devices[strip]!.ownership = {
          rgb: {
            kind: 'override',
            actor: { type: 'user' },
          },
        } as unknown as (typeof s.state.lighting.devices)[typeof strip]['ownership'];
      },
      (s) => {
        s.state.presence.state = 'confirmed_empty';
      },
      (s) => {
        s.state.lighting.devices[strip]!.observed.power = false;
      },
      (s) => s.setReady(false),
    ];
    for (const change of cases) {
      const s = setup({ profile: 'disco' });
      s.music(1_500);
      expect(s.controller.active).toBe(true);
      change(s);
      s.publish();
      const count = s.frames.length;
      s.music(1_000);
      expect(s.controller.active).toBe(false);
      expect(s.frames.length).toBe(count);
    }
  });

  it('a white base pulses on the white channels', () => {
    const s = setup({
      profile: 'pulse',
      colorTemperature: 2700,
      brightness: 50,
    });
    s.music(2_000);
    const f = s.frames.at(-1)!.frame;
    expect(f.length).toBe(5);
    expect(f[0]! + f[1]! + f[2]!).toBe(0);
    // 2700 K is all warm white.
    expect(f[4]!).toBeGreaterThan(0.3);
    expect(f[3]!).toBeCloseTo(0, 5);
  });

  it('keeps a dim strip under the supply step through every flash', () => {
    const s = setup({ profile: 'disco', brightness: 4 });
    s.music(4_000);
    const sums = s.frames.map((f) => sum(f.frame));
    expect(Math.max(...sums)).toBeLessThanOrEqual(0.85 * 0.135 + 1e-9);
  });
});
