import { describe, expect, it } from 'vitest';
import {
  AudioFeaturesReceiver,
  decodeAudioFeatures,
} from '../src/adapters/audio-features.js';
import { FakeClock } from '../src/core/clock.js';
import { underDeskAnswer } from '../src/core/lamp15-ambilight.js';
import {
  levelFactor,
  modulateBar,
  modulateZone,
  MusicReactor,
  paletteFromLab,
  resolveMusicProfile,
  SupplyStepGuard,
  type MusicFeatures,
} from '../src/core/music-reactive.js';
import { rgbToOklab } from '../src/core/rear-light.js';

const quiet = (at: number, bass = 0.3): MusicFeatures => ({
  receivedAt: at,
  level: [bass, 0.3, 0.2],
  onset: [0, 0, 0],
  loudDb: -20,
  silent: false,
});
const kick = (at: number, strength = 0.8): MusicFeatures => ({
  ...quiet(at, 0.9),
  onset: [strength, 0, 0],
});

/** Feeds 10 ms measurements from `from` to `to`, a kick every `beatMs`. */
function play(r: MusicReactor, from: number, to: number, beatMs = 500): void {
  for (let at = from; at < to; at += 10)
    r.observe((at - from) % beatMs === 0 ? kick(at) : quiet(at));
}

describe('music reactor', () => {
  it('comes alive over a second of music and fades out when it stops', () => {
    const r = new MusicReactor('beat');
    play(r, 0, 500);
    expect(r.liveness).toBeGreaterThan(0.4);
    expect(r.liveness).toBeLessThan(0.6);
    play(r, 500, 1_500);
    expect(r.liveness).toBe(1);
    // Nothing arrives any more: stale after 300 ms, then a second down to 0.
    r.advance(1_780);
    expect(r.liveness).toBe(1);
    r.advance(2_300);
    expect(r.liveness).toBeGreaterThan(0);
    r.advance(3_000);
    expect(r.liveness).toBe(0);
    expect(levelFactor('beat', r)).toBe(1);
  });

  it('silence counts as no music', () => {
    const r = new MusicReactor('pulse');
    play(r, 0, 2_000);
    for (let at = 2_000; at < 4_000; at += 500)
      r.observe({ ...quiet(at), silent: true });
    expect(r.liveness).toBe(0);
  });

  it('beat: dim between kicks, a flash on each that is gone before the next', () => {
    const r = new MusicReactor('beat');
    play(r, 0, 2_000);
    r.observe(kick(2_000));
    const flash = levelFactor('beat', r);
    for (let at = 2_010; at <= 2_450; at += 10) r.observe(quiet(at));
    const before = levelFactor('beat', r);
    expect(flash).toBeGreaterThan(1.1);
    expect(before).toBeLessThan(0.65);
  });

  it('pulse stays discreet: within a quarter of the plain look', () => {
    const r = new MusicReactor('pulse');
    const seen: number[] = [];
    for (let at = 0; at < 4_000; at += 10) {
      r.observe(at % 500 === 0 ? kick(at) : quiet(at, (at % 500) / 500));
      seen.push(levelFactor('pulse', r));
    }
    expect(Math.min(...seen)).toBeGreaterThan(0.75);
    expect(Math.max(...seen)).toBeLessThan(1.15);
  });

  it('disco steps through the colours on strong kicks, not faster than 280 ms', () => {
    const r = new MusicReactor('disco');
    play(r, 0, 2_000, 500);
    expect(r.colourIndex).toBe(4);
    // Kicks 100 ms apart: only every third one steps (2.0 s and 2.3 s).
    for (let at = 2_000; at < 2_600; at += 100) r.observe(kick(at));
    expect(r.colourIndex).toBe(6);
    // A weak kick flashes but keeps the colour.
    r.observe(kick(3_000, 0.1));
    expect(r.colourIndex).toBe(6);
  });

  it('album never changes the look', () => {
    const r = new MusicReactor('album');
    play(r, 0, 2_000);
    const base = new Float32Array([0.2, 0.1, 0, 0.1, 0.3, 0.2]);
    const out = new Float32Array(6);
    modulateBar('album', r, base, new Float32Array([0, 1]), [], 2_000, out);
    expect(Array.from(out)).toEqual(Array.from(base));
    const zone = [0, 0, 0];
    modulateZone('album', r, [0.2, 0.1, 0], [], zone);
    expect(zone).toEqual([0.2, 0.1, 0]);
  });
});

describe('modulating a look', () => {
  const positions = Float32Array.from({ length: 40 }, (_, i) => i / 39);
  const base = new Float32Array(120);
  for (let i = 0; i < 40; i++) base.set([0.4, 0.1, 0.05], i * 3);

  it('keeps hue when a flash would pass full light', () => {
    const r = new MusicReactor('beat');
    play(r, 0, 2_000);
    r.observe(kick(2_000, 1));
    const out = new Float32Array(120);
    const bright = new Float32Array(120).fill(0.9);
    for (let i = 0; i < 40; i++) bright.set([0.9, 0.3, 0.1], i * 3);
    modulateBar('beat', r, bright, positions, [], 2_000, out);
    expect(out[0]!).toBeCloseTo(1, 5);
    expect(out[1]! / out[0]!).toBeCloseTo(0.3 / 0.9, 4);
  });

  it('a wave starts in the middle and reaches the ends later', () => {
    const r = new MusicReactor('wave');
    play(r, 0, 2_000, 10_000);
    r.observe(kick(2_000, 1));
    const at = (now: number) => {
      r.advance(now);
      const out = new Float32Array(120);
      modulateBar('wave', r, base, positions, [], now, out);
      return { middle: out[20 * 3]!, end: out[0]! };
    };
    const start = at(2_010);
    const later = at(2_250);
    expect(start.middle).toBeGreaterThan(start.end);
    expect(later.end).toBeGreaterThan(later.middle);
  });

  it('disco on the bar shows the artwork colours, not the look underneath', () => {
    const r = new MusicReactor('disco');
    play(r, 0, 2_000);
    const palette = paletteFromLab([
      { lab: rgbToOklab([0, 0, 255]) },
      { lab: rgbToOklab([0, 255, 0]) },
    ]);
    const out = new Float32Array(120);
    modulateBar('disco', r, base, positions, palette, 2_000, out);
    // The base is orange; disco paints blue and green.
    expect(out[2]! + out[1]!).toBeGreaterThan(out[0]! * 3);
  });
});

describe('profile choice', () => {
  const rules = {
    defaults: { 'lighting.bar': 'pulse' as const },
    scenes: { 'scene.music': { 'lighting.bar': 'disco' as const } },
    situations: { desk: { 'lighting.bar': 'beat' as const } },
  };
  it('the Hub wins, then the situation, the scene, the default, album', () => {
    const at = (
      scene: string | null,
      situation: string | null,
      override: 'wave' | null = null,
    ) =>
      resolveMusicProfile(rules, 'lighting.bar', { scene, situation, override })
        .profile;
    expect(at('scene.music', 'desk', 'wave')).toBe('wave');
    expect(at('scene.music', 'desk')).toBe('beat');
    expect(at('scene.music', 'lounge')).toBe('disco');
    expect(at('scene.other', null)).toBe('pulse');
    expect(
      resolveMusicProfile(rules, 'lighting.other', {
        scene: null,
        situation: null,
        override: null,
      }).profile,
    ).toBe('album');
  });
});

describe('LB100 supply step guard', () => {
  it('never rests in the range where the supply might jump, one switch each way', () => {
    const guard = new SupplyStepGuard(0.135);
    let switches = 0;
    let high = guard.high;
    const sweep = [
      ...Array.from({ length: 101 }, (_, i) => i / 100),
      ...Array.from({ length: 101 }, (_, i) => 1 - i / 100),
    ];
    for (const x of sweep) {
      const v = (x * 0.3) / 3;
      const c = [v, v, v];
      guard.apply(c);
      const sum = c[0]! + c[1]! + c[2]!;
      if (guard.high !== high) switches += 1;
      high = guard.high;
      if (guard.high) expect(sum).toBeGreaterThanOrEqual(0.75 * 0.135 - 1e-9);
      else expect(sum).toBeLessThanOrEqual(0.85 * 0.135 + 1e-9);
    }
    expect(switches).toBe(2);
  });

  it('beat pulses on a dim strip stay under the step', () => {
    const guard = new SupplyStepGuard(0.135);
    const r = new MusicReactor('beat');
    const out = [0, 0, 0];
    let maxSum = 0;
    for (let at = 0; at < 4_000; at += 10) {
      r.observe(at % 500 === 0 ? kick(at, 1) : quiet(at));
      modulateZone('beat', r, [0.06, 0.02, 0], [], out);
      guard.apply(out);
      maxSum = Math.max(maxSum, out[0]! + out[1]! + out[2]!);
    }
    expect(guard.high).toBe(false);
    expect(maxSum).toBeLessThanOrEqual(0.85 * 0.135 + 1e-9);
  });
});

function datagram(
  seq: number,
  options: { flags?: number; bass?: number; onset?: number } = {},
): Uint8Array {
  const p = new Uint8Array(24);
  p.set([0x4c, 0x47, 0x41, 0x55, 1, options.flags ?? 0]);
  new DataView(p.buffer).setUint16(6, seq, true);
  new DataView(p.buffer).setUint32(8, 1234, true);
  p[12] = options.bass ?? 255;
  p[13] = 128;
  p[15] = 175;
  p[16] = options.onset ?? 204;
  p[19] = 50;
  return p;
}

describe('music measurements over UDP', () => {
  it('decodes the computer datagram', () => {
    const d = decodeAudioFeatures(datagram(7, { flags: 0b0010 }))!;
    expect(d.seq).toBe(7);
    expect(d.senderMs).toBe(1234);
    expect(d.level[0]).toBe(1);
    expect(d.level[1]).toBeCloseTo(0.502, 3);
    expect(d.onset).toEqual([0.8, 0, 0]);
    expect(d.loudDb).toBe(-20);
    expect(d.silent).toBe(false);
    // A strength without its flag is no onset.
    expect(decodeAudioFeatures(datagram(7))!.onset[0]).toBe(0);
    expect(decodeAudioFeatures(datagram(7).subarray(0, 23))).toBeNull();
    const wrong = datagram(7);
    wrong[0] = 0x47;
    expect(decodeAudioFeatures(wrong)).toBeNull();
  });

  it('drops reordered and foreign datagrams, and takes a restarted sender', () => {
    const clock = new FakeClock(0);
    let deliver: (b: Uint8Array, a: string) => void = () => undefined;
    const receiver = new AudioFeaturesReceiver({
      clock,
      port: 21330,
      senders: ['192.0.2.5'],
      transport: {
        listen(_port, listener) {
          deliver = listener;
          return () => undefined;
        },
      },
    });
    const got: number[] = [];
    receiver.subscribe((f) => got.push(f.receivedAt));
    receiver.start();
    deliver(datagram(10), '192.0.2.5');
    clock.advanceBy(10);
    deliver(datagram(9), '192.0.2.5');
    deliver(datagram(11), '192.0.2.9');
    deliver(datagram(11), '192.0.2.5');
    // Wraps around.
    deliver(datagram(0xffff), '192.0.2.5');
    expect(got).toEqual([0, 10]);
    clock.advanceBy(3_000);
    deliver(datagram(1), '192.0.2.5');
    expect(got).toEqual([0, 10, 3_010]);
    expect(receiver.counts).toEqual({
      taken: 3,
      malformed: 0,
      foreign: 1,
      reordered: 2,
    });
  });
});

describe('the strip under the desk in the ambilight answer', () => {
  const modes = { cinema: 'bottom' as const, gaming: 'off' as const };
  const base = {
    modes,
    stripOn: true,
    stripHeldByHand: false,
    host: '192.0.2.137',
  };
  it('follows the preset, the strip and its address', () => {
    expect(underDeskAnswer({ ...base, preset: 'cinema' })).toEqual({
      mode: 'bottom',
      host: '192.0.2.137',
    });
    expect(underDeskAnswer({ ...base, preset: 'gaming' })).toBeNull();
    expect(underDeskAnswer({ ...base, preset: 'off' })).toBeNull();
    expect(
      underDeskAnswer({ ...base, preset: 'cinema', stripOn: false }),
    ).toBeNull();
    expect(
      underDeskAnswer({ ...base, preset: 'cinema', stripHeldByHand: true }),
    ).toBeNull();
    expect(
      underDeskAnswer({ ...base, preset: 'cinema', host: null }),
    ).toBeNull();
  });
});
