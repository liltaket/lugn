import { describe, expect, it } from 'vitest';
import { Lb100MusicLightController } from '../src/application/lb100-music-light.js';
import { FakeClock } from '../src/core/clock.js';
import {
  MusicFeed,
  type MusicModeName,
} from '../src/core/music-light/index.js';
import type { Ownership, RoomState } from '../src/core/schemas.js';
import { deliver, simulate } from './support/music-light-sim.js';

const strip = 'lighting.cleverio_bar';
const DELAY = 80;

function setup(
  options: {
    profile?: MusicModeName;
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
  const feed = new MusicFeed();
  const datagramListeners = new Set<() => void>();
  let profile: MusicModeName = options.profile ?? 'puls';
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
      feed,
      subscribe(listener) {
        datagramListeners.add(listener);
        return () => datagramListeners.delete(listener);
      },
      profile: () => profile,
      tuning: { delayMs: DELAY },
    },
    supplyStep: 0.135,
    screenAmbilight: () => screen,
    onDecision: (message) => decisions.push(message),
  });
  /** A 120 BPM groove for `ms` from now; returns the beat times. */
  const music = (ms: number) => {
    const start = clock.monotonicNow();
    const sim = simulate({ startAt: start, durationMs: ms });
    deliver(clock, feed, sim.datagrams, () => {
      for (const listener of datagramListeners) listener();
    });
    const end = start + ms;
    if (clock.monotonicNow() < end) clock.advanceBy(end - clock.monotonicNow());
    return sim.beats;
  };
  return {
    clock,
    state,
    frames,
    decisions,
    controller,
    music,
    publish: () => {
      for (const listener of engineListeners) listener();
    },
    setProfile: (p: MusicModeName) => {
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
  it('streams nothing while the mode is album', () => {
    const s = setup({ profile: 'album' });
    s.music(2_000);
    expect(s.frames).toEqual([]);
  });

  it('puls: swells the colour Lugn set on the beat, frames every 10 ms', () => {
    const s = setup({ profile: 'puls', brightness: 60 });
    const beats = s.music(4_000);
    expect(s.controller.active).toBe(true);
    const late = s.frames.filter((f) => f.at >= 2_000 && f.at < 4_000);
    expect(late.length).toBeGreaterThanOrEqual(195);
    expect(late.every((f) => f.timeout === 1)).toBe(true);
    // Brightest on the beat (plus the lamp's delay), resting between beats.
    for (const beat of beats.filter((b) => b > 2_100 && b < 3_700)) {
      const near = late.filter((f) => Math.abs(f.at - beat - DELAY) < 200);
      const top = near.reduce((a, f) => (sum(f.frame) > sum(a.frame) ? f : a));
      expect(Math.abs(top.at - beat - DELAY)).toBeLessThanOrEqual(10);
      const between = late.find((f) => f.at >= beat + DELAY + 400)!;
      expect(sum(top.frame)).toBeGreaterThan(1.15 * sum(between.frame));
    }
  });

  it('andas keeps the hue the strip has', () => {
    const s = setup({ profile: 'andas', brightness: 60 });
    s.music(3_000);
    const late = s.frames.filter((f) => f.at >= 2_000);
    expect(late.length).toBeGreaterThan(50);
    // Pink: red leads, blue second, no green.
    for (const f of late) {
      expect(f.frame[1]!).toBeLessThan(0.01);
      expect(f.frame[0]!).toBeGreaterThan(f.frame[2]!);
    }
  });

  it('fades out when the music stops, then ends the stream', () => {
    const s = setup({ profile: 'puls', brightness: 60 });
    s.music(2_000);
    const playing = s.frames.length;
    s.clock.advanceBy(3_000);
    expect(s.controller.active).toBe(false);
    // Frames kept coming while the light faded (0.3 s stale + 1 s), then stopped.
    expect(s.frames.length).toBeGreaterThan(playing + 100);
    expect(s.frames.at(-1)!.at).toBeLessThan(2_000 + 1_400);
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
      const s = setup({ profile: 'fest' });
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

  it('a white base breathes on the white channels', () => {
    const s = setup({
      profile: 'andas',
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

  it('fest brings colour onto a white base', () => {
    const s = setup({
      profile: 'fest',
      colorTemperature: 4000,
      brightness: 50,
    });
    s.music(3_000);
    const f = s.frames.at(-1)!.frame;
    expect(f[0]! + f[1]! + f[2]!).toBeGreaterThan(0.1);
    expect(f[3]! + f[4]!).toBeGreaterThan(0);
  });

  it('keeps a dim strip under the supply step through every flash', () => {
    const s = setup({ profile: 'fest', brightness: 4 });
    s.music(4_000);
    const sums = s.frames.map((f) => sum(f.frame));
    expect(sums.length).toBeGreaterThan(100);
    expect(Math.max(...sums)).toBeLessThanOrEqual(0.85 * 0.135 + 1e-9);
  });
});
