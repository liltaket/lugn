import { describe, expect, it } from 'vitest';
import {
  Lamp15RearLightController,
  type RearLightConfig,
  type RearMusicSource,
} from '../src/application/lamp15-rear-light.js';
import type { ArtworkLight } from '../src/core/artwork-light.js';
import { FakeClock } from '../src/core/clock.js';
import { rearSolidBytes, solidByteToLinear } from '../src/core/lamp15.js';
import { rgbToOklab } from '../src/core/rear-light.js';
import type { Ownership, RoomState } from '../src/core/schemas.js';
import {
  MusicFeed,
  type MusicModeName,
} from '../src/core/music-light/index.js';
import { deliver, simulate } from './support/music-light-sim.js';

const rear = 'lighting.yeelight_monitor_back';

const light: ArtworkLight = {
  character: 'vivid',
  evidence: 'vivid/high contrast: test',
  scene: {
    style: 'glints',
    phase: 0,
    stops: [
      { pos: 0.2, lab: rgbToOklab([255, 0, 160]), gain: 1 },
      { pos: 0.8, lab: rgbToOklab([0, 220, 255]), gain: 1 },
    ],
  },
};

function setup(
  options: {
    rgb?: [number, number, number];
    owner?: Ownership;
    config?: Partial<RearLightConfig['music']>;
    multiColour?: RearLightConfig['multiColour'];
    ambilight?: { preset: 'off' | 'cinema' | 'gaming' };
    beat?: { profile: MusicModeName };
  } = {},
) {
  const clock = new FakeClock(0);
  const listeners = new Set<() => void>();
  const state = {
    presence: { state: 'occupied' },
    lighting: {
      currentScene: 'scene.everyday',
      devices: {
        [rear]: {
          availability: 'available',
          observed: {
            power: true,
            brightness: 50,
            rgb: options.rgb ?? [255, 120, 0],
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
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  const publish = () => {
    for (const listener of listeners) listener();
  };
  let playing: ReturnType<RearMusicSource['current']> = {
    playback: 'none',
    key: null,
    light: null,
    resolved: false,
  };
  const musicListeners = new Set<() => void>();
  const music: RearMusicSource = {
    current: () => playing,
    subscribe(listener) {
      musicListeners.add(listener);
      return () => musicListeners.delete(listener);
    },
  };
  const setMusic = (next: typeof playing) => {
    playing = next;
    for (const listener of musicListeners) listener();
  };
  let ready = true;
  const feed = new MusicFeed();
  const datagramListeners = new Set<() => void>();
  const frames: Array<{ at: number; frame: Float32Array }> = [];
  const decisions: string[] = [];
  const controller = new Lamp15RearLightController({
    clock,
    engine,
    music,
    ...(options.ambilight
      ? { ambilight: () => options.ambilight!.preset }
      : {}),
    ...(options.beat
      ? {
          reactive: {
            feed,
            subscribe(listener: () => void) {
              datagramListeners.add(listener);
              return () => datagramListeners.delete(listener);
            },
            profile: () => options.beat!.profile,
            tuning: { delayMs: 80 },
          },
        }
      : {}),
    output: {
      streamReady: () =>
        ready && state.lighting.devices[rear]!.observed.power === true,
      sendRearFrame(frame) {
        if (!ready) return false;
        frames.push({ at: clock.now(), frame: Float32Array.from(frame) });
        return true;
      },
    },
    config: {
      rearTarget: rear,
      rearTransitionMs: 500,
      multiColour: options.multiColour ?? 'automatic',
      music: {
        enabled: true,
        speed: 1,
        intensity: 0.7,
        brightness: 1,
        pausedLevel: 0.45,
        fps: 25,
        excludeScenes: ['scene.film'],
        ...options.config,
      },
    },
    onDecision: (message) => decisions.push(message),
  });
  return {
    clock,
    state,
    publish,
    setMusic,
    frames,
    decisions,
    controller,
    setReady: (value: boolean) => {
      ready = value;
    },
    /** A 120 BPM groove for `ms` from now; returns the beat times. */
    groove: (ms: number) => {
      const start = clock.monotonicNow();
      const sim = simulate({ startAt: start, durationMs: ms });
      deliver(clock, feed, sim.datagrams, () => {
        for (const listener of datagramListeners) listener();
      });
      const end = start + ms;
      if (clock.monotonicNow() < end)
        clock.advanceBy(end - clock.monotonicNow());
      return sim.beats;
    },
  };
}

const play = (key = 'track-1') => ({
  playback: 'playing' as const,
  key,
  light,
  resolved: true,
});
const peak = (frame: Float32Array) => Math.max(...frame);
const solidPeak = (rgb: [number, number, number], brightness: number) =>
  Math.max(...rearSolidBytes(rgb, brightness, 100).map(solidByteToLinear));

describe('lamp15 rear light following the beat', () => {
  it('swells the music look on the beat, at the lamp delay, 16 ms frames', () => {
    const s = setup({ beat: { profile: 'puls' } });
    s.setMusic(play());
    s.clock.advanceBy(3_000);
    const start = s.clock.monotonicNow();
    const beats = s.groove(3_000);
    const frames = s.frames.filter((f) => f.at > start + 1_500);
    // The reactive rate: about 60 frames a second.
    expect(frames.length).toBeGreaterThan(80);
    for (const beat of beats.filter(
      (b) => b > start + 1_600 && b < start + 2_600,
    )) {
      const near = frames.filter((f) => Math.abs(f.at - beat - 80) < 200);
      const top = near.reduce((a, f) =>
        peak(f.frame) > peak(a.frame) ? f : a,
      );
      // Within one 16 ms frame of the beat (the engine test pins it to
      // ±10 ms at 10 ms frames).
      expect(Math.abs(top.at - beat - 80)).toBeLessThanOrEqual(16);
    }
    expect(s.controller.reactiveProfile()).toBe('puls');
  });

  it('album leaves the calm look as it is', () => {
    const calm = setup();
    const album = setup({ beat: { profile: 'album' } });
    for (const s of [calm, album]) {
      s.setMusic(play());
      s.clock.advanceBy(3_000);
    }
    album.groove(1_000);
    calm.clock.advanceBy(1_000);
    expect(Array.from(album.frames.at(-1)!.frame)).toEqual(
      Array.from(calm.frames.at(-1)!.frame),
    );
  });

  it('does not follow the beat while paused', () => {
    const s = setup({ beat: { profile: 'puls' } });
    s.setMusic({ ...play(), playback: 'paused' });
    s.clock.advanceBy(3_000);
    const count = s.frames.length;
    s.groove(1_000);
    // Only the still look's refresh (twice a second), no reactive frames.
    expect(s.frames.length - count).toBeLessThanOrEqual(3);
  });
});

describe('lamp15 rear light', () => {
  it('stays off the stream while nothing is playing and the colour is plain', () => {
    const s = setup();
    s.clock.advanceBy(5_000);
    expect(s.frames).toEqual([]);
  });

  it('shows the artwork while music plays, fading in from the solid colour', () => {
    const s = setup();
    s.setMusic(play());
    s.clock.advanceBy(0);
    const first = s.frames[0]!.frame;
    // The first frame is the lamp's own solid colour, so nothing jumps.
    const solid = rearSolidBytes([255, 120, 0], 50, 100).map(solidByteToLinear);
    expect(Array.from(first.subarray(0, 3)).map((v) => v.toFixed(4))).toEqual(
      solid.map((v) => v.toFixed(4)),
    );
    s.clock.advanceBy(10_000);
    // About 25 frames a second while moving.
    const recent = s.frames.filter((entry) => entry.at > 9_000);
    expect(recent.length).toBeGreaterThanOrEqual(24);
    expect(recent.length).toBeLessThanOrEqual(26);
    // Magenta on the left, cyan on the right, as bright as the rear itself.
    const last = s.frames.at(-1)!.frame;
    expect(last[0]!).toBeGreaterThan(last[1]!);
    expect(last[119]!).toBeGreaterThan(last[117]!);
    expect(peak(last)).toBeLessThanOrEqual(solidPeak([255, 120, 0], 50) * 1.2);
    expect(s.decisions.at(-1)).toContain('music: vivid');
  });

  it('stops at once when the rear goes off and never turns it on', () => {
    const s = setup();
    s.setMusic(play());
    s.clock.advanceBy(2_000);
    s.state.lighting.devices[rear]!.observed.power = false;
    s.publish();
    const count = s.frames.length;
    s.clock.advanceBy(5_000);
    expect(s.frames.length).toBe(count);
    expect(s.decisions.at(-1)).toContain('rear light off');
  });

  it('settles to a dim still gradient while paused and moves again on play', () => {
    const s = setup();
    s.setMusic(play());
    s.clock.advanceBy(6_000);
    const playingPeak = peak(s.frames.at(-1)!.frame);
    s.setMusic({ ...play(), playback: 'paused' });
    s.clock.advanceBy(10_000);
    const a = s.frames.at(-1)!;
    s.clock.advanceBy(2_000);
    const b = s.frames.at(-1)!;
    expect(Array.from(b.frame)).toEqual(Array.from(a.frame));
    expect(peak(b.frame)).toBeLessThan(playingPeak * 0.6);
    // A still look is refreshed twice a second, inside the 2 s stream timeout.
    const still = s.frames.filter((entry) => entry.at > 16_000);
    expect(still.length).toBeGreaterThanOrEqual(3);
    expect(still.length).toBeLessThanOrEqual(5);
    s.setMusic(play());
    s.clock.advanceBy(4_000);
    expect(peak(s.frames.at(-1)!.frame)).toBeGreaterThan(playingPeak * 0.8);
  });

  it('keeps the look through a short track gap and hands back after it', () => {
    const s = setup();
    s.setMusic(play());
    s.clock.advanceBy(3_000);
    s.setMusic({ playback: 'none', key: null, light: null, resolved: false });
    s.clock.advanceBy(5_000);
    expect(s.decisions.at(-1)).toContain('music:');
    s.clock.advanceBy(10_000);
    // Faded back to exactly the solid colour, then the stream stops.
    const last = s.frames.at(-1)!.frame;
    const solid = rearSolidBytes([255, 120, 0], 50, 100).map(solidByteToLinear);
    expect(last[0]).toBeCloseTo(solid[0]!, 4);
    expect(last[118]).toBeCloseTo(solid[1]!, 4);
    const count = s.frames.length;
    s.clock.advanceBy(5_000);
    expect(s.frames.length).toBe(count);
  });

  it('cross-fades to a new track only once its artwork is read', () => {
    const s = setup();
    s.setMusic(play());
    s.clock.advanceBy(3_000);
    s.setMusic({
      playback: 'playing',
      key: 'track-2',
      light: null,
      resolved: false,
    });
    s.clock.advanceBy(1_000);
    expect(s.decisions.at(-1)).toContain('music: vivid');
    const next: ArtworkLight = {
      ...light,
      character: 'monochrome',
      evidence: 'monochrome: warm glow',
      scene: { ...light.scene, style: 'glow' },
    };
    s.setMusic({
      playback: 'playing',
      key: 'track-2',
      light: next,
      resolved: true,
    });
    s.clock.advanceBy(100);
    expect(s.decisions.at(-1)).toContain('monochrome');
  });

  it('steps aside for the Hub switch, an excluded scene, an empty room and a hand-set colour', () => {
    const s = setup();
    s.setMusic(play());
    s.clock.advanceBy(1_000);
    s.controller.setMusicEnabled(false);
    expect(s.decisions.at(-1)).toContain('switched off');
    s.controller.setMusicEnabled(true);
    s.state.lighting.currentScene = 'scene.film';
    s.publish();
    expect(s.decisions.at(-1)).toContain('scene.film');
    s.state.lighting.currentScene = 'scene.everyday';
    s.state.presence.state = 'confirmed_empty';
    s.publish();
    expect(s.decisions.at(-1)).toContain('room empty');

    const manual = setup({
      owner: {
        kind: 'override',
        actor: { type: 'user' },
        reason: 'Hub',
        createdAt: 0,
      },
    });
    manual.setMusic(play());
    manual.clock.advanceBy(1_000);
    expect(manual.frames).toEqual([]);
    expect(manual.decisions.at(-1)).toContain('colour set by hand');
  });

  it('leaves the rear to the screen ambilight while Lugn asks for it', () => {
    const ambilight = { preset: 'off' as 'off' | 'cinema' | 'gaming' };
    const s = setup({ ambilight });
    s.setMusic(play());
    s.clock.advanceBy(2_000);
    ambilight.preset = 'cinema';
    s.controller.update();
    const count = s.frames.length;
    s.clock.advanceBy(5_000);
    expect(s.frames.length).toBe(count);
    expect(s.decisions.at(-1)).toBe(
      'rear light plain (screen ambilight requested (cinema))',
    );
    ambilight.preset = 'off';
    s.controller.update();
    s.clock.advanceBy(1_000);
    expect(s.frames.length).toBeGreaterThan(count);
    expect(s.decisions.at(-1)).toContain('music: vivid');
  });

  it('stops when another sender takes the stream', () => {
    const s = setup();
    s.setMusic(play());
    s.clock.advanceBy(1_000);
    s.setReady(false);
    s.clock.advanceBy(1_000);
    const count = s.frames.length;
    s.clock.advanceBy(3_000);
    expect(s.frames.length).toBe(count);
  });

  it('spreads an automatic accent colour as a still gradient', () => {
    const dynamic: Ownership = {
      kind: 'override',
      actor: { type: 'automation', id: 'lugn.dynamic' },
      reason: 'Dynamic lighting',
      createdAt: 0,
    };
    const s = setup({ owner: dynamic, rgb: [35, 180, 255] });
    s.clock.advanceBy(3_000);
    expect(s.decisions.at(-1)).toContain('accent gradient');
    const last = s.frames.at(-1)!.frame;
    // Not one colour: the ends differ from each other.
    expect(Math.abs(last[0]! - last[117]!)).toBeGreaterThan(0.005);
    // Still: two refreshes a second.
    expect(
      s.frames.filter((entry) => entry.at > 2_000).length,
    ).toBeLessThanOrEqual(3);

    // A scene's own colour stays plain by default.
    const scene = setup({ owner: { kind: 'scene', revision: 1 } });
    scene.clock.advanceBy(3_000);
    expect(scene.frames).toEqual([]);
    const always = setup({
      owner: { kind: 'scene', revision: 1 },
      multiColour: 'always',
    });
    always.clock.advanceBy(3_000);
    expect(always.frames.length).toBeGreaterThan(0);
  });
});
