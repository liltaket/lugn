import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AudioFeaturesReceiver } from '../src/adapters/audio-features.js';
import { decodeLgau, encodeLgau, LGAU_BYTES } from '../src/adapters/lgau.js';
import { FakeClock } from '../src/core/clock.js';
import { underDeskAnswer } from '../src/core/lamp15-ambilight.js';
import {
  applyZone,
  BeatClock,
  ClockMap,
  MUSIC_MODES,
  MusicFeed,
  MusicLamp,
  resolveMode,
  resolveMusicProfile,
  SupplyStepGuard,
  type GridObservation,
  type MusicDatagram,
  type MusicModeName,
} from '../src/core/music-light/index.js';
import {
  calm,
  jitter,
  levelOf,
  palette,
  positions,
  run,
  simulate,
  LEDS,
  type Frame,
} from './support/music-light-sim.js';

/** A hand-built LGAU v2 datagram, byte by byte as the table says. */
function handBuilt(gap = true): Uint8Array {
  const b = new Uint8Array(72);
  const v = new DataView(b.buffer);
  b.set([0x4c, 0x47, 0x41, 0x55, 2]);
  b[5] = 0b110; // grid and bar trusted, not silent
  v.setUint16(6, 513, true);
  v.setUint32(8, 4_294_967_000, true);
  v.setUint16(12, 12_350, true); // 123.5 BPM
  b[14] = 204;
  b[15] = 51;
  v.setUint16(16, 237, true);
  b[18] = 3;
  b[19] = 175; // -20 dBFS
  v.setUint16(20, 65_535, true);
  // Events, newest first: a kick, a snare, (an empty slot,) a drop.
  b.set([1, 255], 24);
  v.setUint16(26, 12, true);
  v.setUint16(28, 4_242, true);
  b.set([2, 102], 30);
  v.setUint16(32, 260, true);
  v.setUint16(34, 4_241, true);
  const drop = gap ? 42 : 36;
  b.set([5, 128], drop);
  v.setUint16(drop + 2, 3_000, true);
  v.setUint16(drop + 4, 4_100, true);
  b[48] = 153;
  b[49] = 26;
  b.set([200, 100, 50], 50);
  b[53] = 255; // 10 kHz
  b[54] = 9 | 0x10 | (7 << 5); // A minor, fully tonal
  b[55] = 77;
  b.set([10, 20, 30, 40, 50, 60, 70, 255], 56);
  b.set([255, 204, 153, 102, 51, 0, 17, 34], 64);
  return b;
}

describe('LGAU v2 datagram', () => {
  it('decodes every field of the table', () => {
    const d = decodeLgau(handBuilt())!;
    expect(d.seq).toBe(513);
    expect(d.senderMs).toBe(4_294_967_000);
    expect(d.silent).toBe(false);
    expect(d.gridTrusted).toBe(true);
    expect(d.barTrusted).toBe(true);
    expect(d.tempoBpm).toBe(123.5);
    expect(d.beatConfidence).toBeCloseTo(0.8, 6);
    expect(d.barConfidence).toBeCloseTo(0.2, 6);
    expect(d.nextBeatMs).toBe(237);
    expect(d.nextBeatIndex).toBe(3);
    expect(d.loudDb).toBe(-20);
    expect(d.beatCounter).toBe(65_535);
    expect(d.events).toEqual([
      { type: 'kick', strength: 1, ageMs: 12, id: 4_242 },
      { type: 'snare', strength: 0.4, ageMs: 260, id: 4_241 },
      { type: 'drop', strength: 128 / 255, ageMs: 3_000, id: 4_100 },
    ]);
    expect(d.energy).toBeCloseTo(0.6, 6);
    expect(d.build).toBeCloseTo(26 / 255, 6);
    expect(d.bands).toEqual([200 / 255, 100 / 255, 50 / 255]);
    expect(d.centroidHz).toBeCloseTo(10_000, 3);
    expect(d.key).toEqual({ pitchClass: 9, minor: true, tonal: 1 });
    expect(d.percussiveness).toBeCloseTo(77 / 255, 6);
    expect(d.flux.at(-1)).toBe(1);
    expect(d.flux[0]).toBeCloseTo(10 / 255, 6);
    expect(d.levels).toEqual(
      [255, 204, 153, 102, 51, 0, 17, 34].map((v) => v / 255),
    );
  });

  it('round-trips through the encoder byte for byte', () => {
    // The encoder packs the events, so the hand-built one has no gap.
    const bytes = handBuilt(false);
    expect(decodeLgau(bytes)).toEqual(decodeLgau(handBuilt()));
    expect(Array.from(encodeLgau(decodeLgau(bytes)!))).toEqual(
      Array.from(bytes),
    );
  });

  it('decodes what the Rust analyser sends (agents/linux/protocol/lgau-v2.example.hex)', () => {
    // Written by the analyser's own test after 10 s of a 120 BPM pattern.
    const hex = readFileSync(
      new URL('../agents/linux/protocol/lgau-v2.example.hex', import.meta.url),
      'utf8',
    ).trim();
    const bytes = Uint8Array.from(
      hex.match(/../g)!.map((pair) => parseInt(pair, 16)),
    );
    const d = decodeLgau(bytes)!;
    expect(d).not.toBeNull();
    expect(d.seq).toBe(7);
    expect(d.senderMs).toBe(10_000);
    expect(d.silent).toBe(false);
    expect(d.gridTrusted).toBe(true);
    expect(Math.abs(d.tempoBpm - 120)).toBeLessThan(2);
    expect(d.nextBeatMs).toBeLessThanOrEqual(500);
    expect(d.nextBeatIndex).toBeGreaterThanOrEqual(0);
    expect(d.events.length).toBe(4);
    const ages = d.events.map((event) => event.ageMs);
    expect([...ages].sort((a, b) => a - b)).toEqual(ages);
    expect(d.events.map((event) => event.type)).toContain('beat');
    expect(d.loudDb).toBeGreaterThan(-60);
    expect(Array.from(encodeLgau(d))).toEqual(Array.from(bytes));
  });

  it('rejects a wrong length, magic or version', () => {
    expect(decodeLgau(handBuilt().subarray(0, LGAU_BYTES - 1))).toBeNull();
    const v1 = handBuilt();
    v1[4] = 1;
    expect(decodeLgau(v1)).toBeNull();
    const magic = handBuilt();
    magic[0] = 0x47;
    expect(decodeLgau(magic)).toBeNull();
    expect(decodeLgau(new Uint8Array(24))).toBeNull();
  });
});

describe('the receiver', () => {
  const datagram = (seq: number, senderMs: number) => {
    const d = decodeLgau(handBuilt())!;
    return encodeLgau({ ...d, seq, senderMs, events: [] });
  };

  it('drops reordered and foreign datagrams, takes a restarted sender, and feeds the feed', () => {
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
    receiver.subscribe((_d, at) => got.push(at));
    receiver.start();
    deliver(datagram(10, 50_000), '192.0.2.5');
    clock.advanceBy(10);
    deliver(datagram(9, 49_990), '192.0.2.5');
    deliver(datagram(11, 50_010), '192.0.2.9');
    deliver(datagram(11, 50_010), '192.0.2.5');
    // Wraps around.
    deliver(datagram(0xffff, 50_000), '192.0.2.5');
    expect(got).toEqual([0, 10]);
    // The program restarted (its clock went back): a new sequence at once.
    clock.advanceBy(10);
    deliver(datagram(3, 400), '192.0.2.5');
    // A long pause starts afresh too.
    clock.advanceBy(3_000);
    deliver(datagram(1, 3_400), '192.0.2.5');
    expect(got).toEqual([0, 10, 20, 3_020]);
    expect(receiver.counts).toEqual({
      taken: 4,
      malformed: 0,
      foreign: 1,
      reordered: 2,
    });
    expect(receiver.feed.lastReceivedAt).toBe(3_020);
    expect(receiver.feed.clock.resets).toBe(1);
  });
});

describe('clock map', () => {
  it('takes the fastest datagram over 5 s, so jitter never moves events', () => {
    const map = new ClockMap();
    const jitter = [7, 3, 0, 5, 8, 1, 6];
    for (let i = 0; i < 70; i++)
      map.observe(10_000 + i * 10, 1_000 + i * 10 + 500 + jitter[i % 7]!);
    expect(map.offset).toBe(1_000 + 500 - 10_000);
    expect(map.toLocal(10_700)).toBe(2_200);
    expect(map.resets).toBe(0);
  });

  it('follows the sender clock through the u32 wrap', () => {
    const map = new ClockMap();
    const start = 2 ** 32 - 30;
    let last = 0;
    for (let i = 0; i < 10; i++) {
      const raw = (start + i * 10) >>> 0;
      const r = map.observe(raw, 100 + i * 10);
      expect(r.reset).toBe(false);
      last = r.senderMs;
    }
    expect(last).toBe(start + 90);
    expect(map.toLocal(last)).toBe(190);
  });

  it('starts afresh on a restart and on a jump, not on a short delay spike', () => {
    const map = new ClockMap();
    for (let i = 0; i < 20; i++) map.observe(50_000 + i * 10, i * 10);
    // A delay spike of 120 ms for 200 ms: jitter, not a jump.
    for (let i = 20; i < 40; i++)
      map.observe(50_000 + i * 10, i * 10 + (i < 40 ? 120 : 0));
    for (let i = 40; i < 50; i++) map.observe(50_000 + i * 10, i * 10);
    expect(map.resets).toBe(0);
    expect(map.offset).toBe(-50_000);
    // The sender restarted: its clock went back.
    expect(map.observe(100, 510).reset).toBe(true);
    expect(map.offset).toBe(410);
    // The sender's clock jumped forward by 200 ms: at once.
    expect(map.observe(310, 520).reset).toBe(true);
    expect(map.offset).toBe(210);
    // Behind by 80 ms and staying there: after 0.5 s.
    let resets = map.resets;
    for (let i = 1; i <= 60; i++) map.observe(310 + i * 10, 520 + i * 10 + 80);
    expect(map.resets).toBe(resets + 1);
    expect(map.offset).toBe(290);
    resets = map.resets;
    map.observe(1_000, 1_290);
    expect(map.resets).toBe(resets);
  });
});

describe('music feed', () => {
  it('places each event once, on Lugn time, however often it is sent', () => {
    const feed = new MusicFeed();
    const base = decodeLgau(handBuilt())!;
    const at = (senderMs: number, events: MusicDatagram['events']) => ({
      ...base,
      senderMs,
      events,
    });
    const kick = { type: 'kick' as const, strength: 0.9, id: 7 };
    feed.ingest(at(20_000, []), 5_003);
    feed.ingest(at(20_010, [{ ...kick, ageMs: 15 }]), 5_015);
    feed.ingest(at(20_020, [{ ...kick, ageMs: 25 }]), 5_026);
    feed.ingest(
      at(20_030, [
        { type: 'snare', strength: 0.5, ageMs: 4, id: 8 },
        { ...kick, ageMs: 35 },
      ]),
      5_034,
    );
    expect(feed.events.map((e) => [e.type, e.at, e.serial])).toEqual([
      // senderMs − age + offset, offset = min(arrival − senderMs) = −14 997
      ['kick', 20_010 - 15 - 14_997, 1],
      ['snare', 20_030 - 4 - 14_997, 2],
    ]);
    expect(feed.grid).toHaveLength(4);
    expect(feed.live(5_300)).toBe(true);
    expect(feed.live(5_400)).toBe(false);
  });
});

/** One grid observation: `nextBeatAt` and the beat's number and bar index. */
function obs(
  at: number,
  bpm: number,
  nextBeatAt: number,
  counter: number,
  options: { trusted?: boolean; index?: number } = {},
): GridObservation {
  return {
    at,
    serial: 0,
    periodMs: 60_000 / bpm,
    nextBeatAt,
    beatCounter: counter & 0xffff,
    nextBeatIndex: options.index ?? counter % 4,
    gridTrusted: options.trusted ?? true,
    barTrusted: options.trusted ?? true,
    beatConfidence: options.trusted === false ? 0.1 : 0.9,
    barConfidence: 0.9,
  };
}

/** Observations every 10 ms of a grid with beats at `first + k·period`. */
function feedGrid(
  clock: BeatClock,
  from: number,
  to: number,
  bpm: number,
  first: number,
  options: { trusted?: boolean; onStep?: (t: number) => void } = {},
): void {
  const period = 60_000 / bpm;
  for (let t = from; t < to; t += 10) {
    const k = Math.ceil((t - first) / period - 1e-9);
    clock.observe(
      obs(t, bpm, first + k * period, k, {
        ...(options.trusted !== undefined ? { trusted: options.trusted } : {}),
      }),
    );
    options.onStep?.(t);
  }
}

describe('beat clock', () => {
  it('extrapolates the phase and the bar between datagrams', () => {
    const c = new BeatClock();
    c.observe(obs(0, 120, 100, 10, { index: 2 }));
    expect(c.phase).toBeCloseTo(9.8, 9);
    c.advance(100);
    expect(c.phase).toBeCloseTo(10, 9);
    expect(c.barPosition).toBeCloseTo(2, 9);
    c.advance(1_350);
    expect(c.phase).toBeCloseTo(12.5, 9);
    expect(c.barPosition).toBeCloseTo(0.5, 9);
    expect(c.timeOf(13)).toBeCloseTo(1_600, 6);
  });

  it('slews towards a moved grid, at most 8 % of a beat per beat, never jumps', () => {
    const c = new BeatClock();
    feedGrid(c, 0, 2_000, 120, 0);
    expect(c.phase).toBeCloseTo(2_000 / 500 - 0.02, 6);
    // The grid moves 60 ms later (0.12 beats).
    let last = c.phase;
    let lastT = 1_990;
    const errors: number[] = [];
    feedGrid(c, 2_000, 8_000, 120, 60, {
      onStep: (t) => {
        const step = c.phase - last;
        const nominal = (t - lastT) / 500;
        // Never faster or slower than 8 % of the beat's own speed.
        expect(Math.abs(step - nominal)).toBeLessThanOrEqual(
          0.08 * nominal + 1e-9,
        );
        last = c.phase;
        lastT = t;
        errors.push(c.phase - (t - 60) / 500);
      },
    });
    // At most 0.08 corrected in the first beat: still behind after it.
    expect(Math.abs(errors[49]!)).toBeGreaterThan(0.03);
    expect(Math.abs(errors.at(-1)!)).toBeLessThan(0.002);
  });

  it('follows a tempo change without a jump', () => {
    const c = new BeatClock();
    feedGrid(c, 0, 3_000, 120, 0);
    const phaseAtChange = c.phase;
    // From 3 s on 126 BPM, the beat at 3 s stays the reference.
    const period = 60_000 / 126;
    let last = c.phase;
    for (let t = 3_000; t < 9_000; t += 10) {
      const k = Math.ceil((t - 3_000) / period - 1e-9);
      c.observe(obs(t, 126, 3_000 + k * period, 6 + k));
      expect(c.phase - last).toBeLessThan((10 / period) * 1.09);
      last = c.phase;
    }
    expect(phaseAtChange).toBeCloseTo(5.98, 6);
    expect(c.phase).toBeCloseTo(6 + (8_990 - 3_000) / period, 2);
    expect(c.gridWeight).toBe(1);
  });

  it('fades the grid in and out with its confidence over 2 s', () => {
    const c = new BeatClock();
    const weights: Array<[number, number]> = [];
    feedGrid(c, 0, 3_000, 120, 0, {
      onStep: (t) => weights.push([t, c.gridWeight]),
    });
    feedGrid(c, 3_000, 6_000, 120, 0, {
      trusted: false,
      onStep: (t) => weights.push([t, c.gridWeight]),
    });
    const at = (t: number) => weights.find(([w]) => w === t)![1];
    expect(at(1_000)).toBeCloseTo(0.5, 2);
    expect(at(2_500)).toBe(1);
    expect(at(4_000)).toBeCloseTo(0.5, 2);
    expect(at(5_500)).toBe(0);
    for (let i = 1; i < weights.length; i++)
      expect(Math.abs(weights[i]![1] - weights[i - 1]![1])).toBeLessThanOrEqual(
        10 / 2_000 + 1e-9,
      );
  });

  it('a new grid (half a beat off) fades out, jumps, and fades back in', () => {
    const c = new BeatClock();
    feedGrid(c, 0, 3_000, 120, 0);
    let jumpedAt: number | null = null;
    let last = c.phase;
    // 0.56 beats later: a new grid, not drift.
    feedGrid(c, 3_000, 7_000, 120, 280, {
      onStep: (t) => {
        if (Math.abs(c.phase - last - 0.02) > 0.2 && jumpedAt === null) {
          jumpedAt = t;
          expect(c.gridWeight).toBe(0);
        }
        last = c.phase;
      },
    });
    expect(jumpedAt).not.toBeNull();
    expect(jumpedAt!).toBeLessThanOrEqual(3_260);
    expect(c.phase).toBeCloseTo((6_990 - 280) / 500, 6);
    expect(c.gridWeight).toBeGreaterThan(0.85);
  });
});

const DELAY = 80;

/** A groove for 12 s, with off-grid bass notes, an unsure passage at 6-8.5 s. */
function groove(bassNotes: boolean) {
  return simulate({
    durationMs: 12_000,
    bassNotes,
    senderOffset: 2 ** 32 - 3_000,
    lowConfidence: [6_000, 8_500],
  });
}

/** For each beat in [from, to): how far the brightest nearby frame is from beat + delay. */
function peakOffsets(
  frames: readonly Frame[],
  beats: readonly number[],
  from: number,
  to: number,
  levelOfFrame: (f: Frame) => number = (f) => f.level,
): number[] {
  const out: number[] = [];
  for (const beat of beats) {
    if (beat < from || beat >= to) continue;
    const want = beat + DELAY;
    const near = frames.filter((f) => Math.abs(f.at - want) < 200);
    const top = near.reduce((a, f) =>
      levelOfFrame(f) > levelOfFrame(a) ? f : a,
    );
    out.push(top.at - want);
  }
  return out;
}

const calmLevel = levelOf(calm);
const sameFrames = (a: readonly Frame[], b: readonly Frame[]) =>
  a.every((f, i) => f.leds.every((v, j) => v === b[i]!.leds[j]));

describe('light programs at 120 BPM', () => {
  const clean = groove(false);
  const bass = groove(true);
  const runs = new Map<MusicModeName, { frames: Frame[]; withBass: Frame[] }>();
  for (const mode of MUSIC_MODES)
    runs.set(mode, {
      frames: run(clean.datagrams, {
        mode,
        tuning: { delayMs: DELAY },
        from: 5,
        to: 12_000,
      }).frames,
      withBass: run(bass.datagrams, {
        mode,
        tuning: { delayMs: DELAY },
        from: 5,
        to: 12_000,
      }).frames,
    });
  /** Every moment the music gives a reason to move, at the lamp. */
  const reasons = [...clean.beats, ...clean.events.map((e) => e.at)].map(
    (t) => t + DELAY,
  );

  it('album leaves the calm look untouched, frame for frame', () => {
    for (const f of runs.get('album')!.withBass)
      expect(Array.from(f.leds)).toEqual(Array.from(calm));
  });

  it('flashes and breaths peak on the beat plus the lamp delay (±10 ms)', () => {
    for (const mode of ['andas', 'puls', 'fest'] as const) {
      const offsets = peakOffsets(
        runs.get(mode)!.frames,
        clean.beats,
        2_500,
        5_900,
      );
      expect(offsets.length).toBeGreaterThanOrEqual(6);
      for (const o of offsets) expect(Math.abs(o)).toBeLessThanOrEqual(10);
    }
    // Trummor: the kick starts at the bar's ends.
    const ends = (f: Frame) => Math.max(f.leds[0]!, f.leds[1]!, f.leds[2]!);
    const offsets = peakOffsets(
      runs.get('trummor')!.frames,
      clean.beats,
      2_500,
      5_900,
      ends,
    );
    for (const o of offsets) expect(Math.abs(o)).toBeLessThanOrEqual(10);
    // The rhythm keeps its place after the unsure passage.
    for (const mode of ['puls', 'fest'] as const)
      for (const o of peakOffsets(
        runs.get(mode)!.frames,
        clean.beats,
        10_000,
        11_800,
      ))
        expect(Math.abs(o)).toBeLessThanOrEqual(10);
  });

  it('never jitters between the beats and events', () => {
    // A level that followed a 10 ms band level (±3 %) would score about this.
    const shimmer: Frame[] = Array.from({ length: 1_000 }, (_, i) => ({
      at: 100_000 + i * 10,
      leds: calm,
      level: calmLevel * (1 + 0.03 * Math.sin(i * 1.7) * Math.sin(i * 0.31)),
    }));
    const shimmerScore = jitter(shimmer, []);
    expect(shimmerScore).toBeGreaterThan(5);
    for (const mode of MUSIC_MODES) {
      const frames = runs.get(mode)!.frames.filter((f) => f.at > 1_500);
      const seconds = (frames.at(-1)!.at - frames[0]!.at) / 1_000;
      // Less than 1/300 of the shimmer, through the unsure passage too.
      expect(jitter(frames, reasons) / seconds).toBeLessThan(0.02);
    }
  });

  it('weak off-grid bass notes change nothing', () => {
    for (const mode of MUSIC_MODES) {
      const r = runs.get(mode)!;
      expect(sameFrames(r.frames, r.withBass)).toBe(true);
    }
  });

  it('keeps andas subdued: dips at most 12 %, deepest before the downbeat', () => {
    const frames = runs
      .get('andas')!
      .frames.filter((f) => f.at > 3_000 && f.at < 6_000);
    const levels = frames.map((f) => f.level / calmLevel);
    expect(Math.max(...levels)).toBeCloseTo(1, 3);
    expect(Math.min(...levels)).toBeGreaterThanOrEqual(0.879);
    expect(Math.min(...levels)).toBeLessThan(0.89);
    const puls = runs
      .get('puls')!
      .frames.filter((f) => f.at > 3_000 && f.at < 6_000);
    const top = Math.max(...puls.map((f) => f.level / calmLevel));
    const rest = Math.min(...puls.map((f) => f.level / calmLevel));
    expect(top / rest).toBeLessThanOrEqual(1.3);
  });

  it('fades the grid-locked layers out while the grid is unsure, and back', () => {
    const frames = runs.get('andas')!.frames;
    const swing = (from: number, to: number) => {
      const l = frames
        .filter((f) => f.at >= from && f.at < to)
        .map((f) => f.level);
      return (Math.max(...l) - Math.min(...l)) / calmLevel;
    };
    expect(swing(5_000, 6_000)).toBeGreaterThan(0.1);
    // Unsure from 6 s (sent), seen from 6.08 s: gone 2 s later, until the
    // grid is trusted again at 8.58 s.
    expect(swing(8_100, 8_550)).toBe(0);
    expect(swing(11_000, 12_000)).toBeGreaterThan(0.1);
    // No frame steps by more than a breath would.
    for (let i = 1; i < frames.length; i++)
      expect(Math.abs(frames[i]!.level - frames[i - 1]!.level)).toBeLessThan(
        0.01,
      );
  });

  it('snurr turns the gradient in a short step on each beat, still in between', () => {
    const frames = runs.get('snurr')!.frames;
    const lamp = run(clean.datagrams, {
      mode: 'snurr',
      tuning: { delayMs: DELAY },
      from: 5,
      to: 5_000,
    }).lamp;
    expect(lamp.snapshot().gridWeight).toBe(1);
    let moving = 0;
    let still = 0;
    for (let i = 1; i < frames.length; i++) {
      const f = frames[i]!;
      if (f.at < 3_000 || f.at > 5_900) continue;
      const phase = ((f.at - DELAY - 5 - 3) / 500) % 1;
      let d = 0;
      for (let j = 0; j < f.leds.length; j++)
        d += Math.abs(f.leds[j]! - frames[i - 1]!.leds[j]!);
      if (phase > 0.45 && phase < 0.95) still += d;
      else moving += d;
    }
    expect(moving).toBeGreaterThan(1);
    expect(still).toBeLessThan(1e-6);
    // A rotation never changes the light, only where the colours are.
    for (const f of frames.filter((f) => f.at > 3_000 && f.at < 5_000))
      expect(f.level).toBeCloseTo(calmLevel, 6);
  });

  it('fades back to the calm look when the numbers stop or go silent', () => {
    const stopped = simulate({ durationMs: 4_000 });
    const silent = simulate({ durationMs: 6_000, silentFrom: 4_000 });
    for (const mode of MUSIC_MODES)
      for (const sim of [stopped, silent]) {
        const { frames, lamp } = run(sim.datagrams, {
          mode,
          tuning: { delayMs: DELAY },
          from: 5,
          to: 6_500,
        });
        // Still moving 0.3 s after the end, plain 1.3 s after it (plus the delay).
        const at = (t: number) => frames.find((f) => f.at >= t)!;
        if (mode !== 'album' && mode !== 'snurr')
          expect(Math.abs(at(4_250).level - calmLevel)).toBeGreaterThan(1e-4);
        expect(Array.from(at(5_500).leds)).toEqual(Array.from(calm));
        expect(lamp.active).toBe(false);
        // On the way the light only fades: no flash once the numbers stop.
        const fading = frames.filter((f) => f.at > 4_400 && f.at < 5_500);
        for (let i = 1; i < fading.length; i++)
          expect(
            Math.abs(fading[i]!.level - fading[i - 1]!.level),
          ).toBeLessThan(0.005);
      }
  });

  it('holds the caps, even at double intensity', () => {
    for (const mode of MUSIC_MODES) {
      const { frames } = run(clean.datagrams, {
        mode,
        tuning: { delayMs: DELAY, intensity: 2, maxBoost: 0.1, minLevel: 0.95 },
        from: 5,
        to: 8_000,
      });
      let low = Infinity;
      let high = -Infinity;
      for (const f of frames)
        for (let i = 0; i < LEDS; i++) {
          const o = i * 3;
          const base = Math.max(calm[o]!, calm[o + 1]!, calm[o + 2]!);
          const v = Math.max(f.leds[o]!, f.leds[o + 1]!, f.leds[o + 2]!);
          low = Math.min(low, v / base);
          high = Math.max(high, v / base);
        }
      expect(low).toBeGreaterThanOrEqual(0.95 - 1e-5);
      expect(high).toBeLessThanOrEqual(1.1 + 1e-5);
    }
  });

  it('a lamp with more delay shows the same beat later', () => {
    const late = run(clean.datagrams, {
      mode: 'puls',
      tuning: { delayMs: DELAY + 120 },
      from: 5,
      to: 6_000,
    }).frames;
    const offsets = peakOffsets(late, clean.beats, 3_000, 5_000).map(
      (o) => o - 120,
    );
    for (const o of offsets) expect(Math.abs(o)).toBeLessThanOrEqual(10);
  });

  it('cross-fades a mode change instead of jumping', () => {
    const feed = new MusicFeed();
    const lamp = new MusicLamp({ delayMs: DELAY });
    lamp.setMode('puls');
    const out = new Float32Array(LEDS * 3);
    let next = 0;
    let last: number | null = null;
    let largest = 0;
    for (let t = 5; t < 6_000; t += 10) {
      while (next < clean.datagrams.length && clean.datagrams[next]!.at <= t) {
        feed.ingest(
          decodeLgau(clean.datagrams[next]!.bytes)!,
          clean.datagrams[next]!.at,
        );
        next += 1;
      }
      if (t === 3_255) lamp.setMode('andas');
      lamp.advance(feed, t);
      lamp.renderBar(calm, positions, palette, out);
      const level = levelOf(out);
      if (t > 3_255 && t < 3_900 && last !== null)
        largest = Math.max(largest, Math.abs(level - last));
      last = level;
    }
    // Under a 30 ms swell decay step: nothing snaps.
    expect(largest).toBeLessThan(0.012);
    expect(lamp.mode).toBe('andas');
  });
});

describe('one-zone lamps', () => {
  const sim = simulate({ durationMs: 6_000 });
  /** The zone light every 10 ms. */
  const zone = (mode: MusicModeName) => {
    const feed = new MusicFeed();
    const lamp = new MusicLamp({ delayMs: DELAY });
    lamp.setMode(mode);
    const out: Array<{ at: number; rgb: number[]; mix: number }> = [];
    let next = 0;
    for (let t = 5; t < 6_000; t += 10) {
      while (next < sim.datagrams.length && sim.datagrams[next]!.at <= t) {
        feed.ingest(
          decodeLgau(sim.datagrams[next]!.bytes)!,
          sim.datagrams[next]!.at,
        );
        next += 1;
      }
      lamp.advance(feed, t);
      const z = lamp.renderZone(palette);
      const rgb = [0, 0, 0];
      applyZone([0.4, 0.1, 0.02], z, rgb);
      out.push({ at: t, rgb, mix: z.mix });
    }
    return out;
  };

  it('puls swells the colour on the beat; the snare only warms it a little', () => {
    const frames = zone('puls').filter((f) => f.at > 3_000 && f.at < 5_000);
    for (const beat of sim.beats.filter((b) => b > 3_100 && b < 4_800)) {
      const near = frames.filter((f) => Math.abs(f.at - beat - DELAY) < 200);
      const top = near.reduce((a, f) => (f.rgb[0]! > a.rgb[0]! ? f : a));
      expect(Math.abs(top.at - beat - DELAY)).toBeLessThanOrEqual(10);
    }
    for (const f of frames) {
      expect(Math.abs(f.rgb[1]! / f.rgb[0]! - 0.25)).toBeLessThan(0.05);
      expect(f.rgb[0]!).toBeLessThanOrEqual(0.4 * 1.13);
    }
  });

  it('fest steps through the palette colours on the beat', () => {
    const frames = zone('fest').filter((f) => f.at > 3_000 && f.at < 5_000);
    expect(Math.min(...frames.map((f) => f.mix))).toBeGreaterThan(0.3);
    const hues = new Set(
      frames.map((f) =>
        f.rgb.map((v) => Math.round((v / Math.max(...f.rgb)) * 4)).join(','),
      ),
    );
    expect(hues.size).toBeGreaterThanOrEqual(3);
  });

  it('album leaves the colour as it is', () => {
    for (const f of zone('album')) {
      expect(f.rgb).toEqual([0.4, 0.1, 0.02].map((v) => expect.closeTo(v, 6)));
      expect(f.mix).toBe(0);
    }
  });
});

describe('modes as data', () => {
  it('overrides apply by layer name, global first, then the lamp', () => {
    const mode = resolveMode(
      'puls',
      {
        puls: { rest: 0.95, layers: { swell: { amount: 0.1, decayBeats: 1 } } },
      },
      { puls: { layers: { swell: { amount: 0.2 } } } },
    );
    expect(mode.rest).toBe(0.95);
    expect(mode.layers['swell']).toMatchObject({ amount: 0.2, decayBeats: 1 });
    // The built-in stays as it was.
    expect(resolveMode('puls').layers['swell']!.amount).toBe(0.25);
  });

  it('intensity scales the program; a rotation offset moves the colours', () => {
    const sim = simulate({ durationMs: 5_000 });
    const swing = (intensity: number) => {
      const levels = run(sim.datagrams, {
        mode: 'andas',
        tuning: { delayMs: DELAY, intensity },
        from: 5,
        to: 5_000,
      })
        .frames.filter((f) => f.at > 3_000)
        .map((f) => f.level);
      return Math.max(...levels) - Math.min(...levels);
    };
    expect(swing(0.5) / swing(1)).toBeCloseTo(0.5, 2);
    const at = (offset: number) =>
      run(sim.datagrams, {
        mode: 'snurr',
        tuning: { delayMs: DELAY, rotation: { offset } },
        from: 5,
        to: 4_000,
      }).frames.at(-1)!.leds;
    expect(Array.from(at(0.25))).not.toEqual(Array.from(at(0)));
  });
});

describe('mode choice', () => {
  const rules = {
    defaults: { 'lighting.bar': 'puls' as const },
    scenes: { 'scene.music': { 'lighting.bar': 'fest' as const } },
    situations: { desk: { 'lighting.bar': 'andas' as const } },
  };
  it('the Hub wins, then the situation, the scene, the default, album', () => {
    const at = (
      scene: string | null,
      situation: string | null,
      override: 'snurr' | null = null,
    ) =>
      resolveMusicProfile(rules, 'lighting.bar', { scene, situation, override })
        .profile;
    expect(at('scene.music', 'desk', 'snurr')).toBe('snurr');
    expect(at('scene.music', 'desk')).toBe('andas');
    expect(at('scene.music', 'lounge')).toBe('fest');
    expect(at('scene.other', null)).toBe('puls');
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

describe('half time', () => {
  /** Local maxima of the level well above the calm look, in [from, to). */
  const peaks = (frames: readonly Frame[], from: number, to: number) =>
    frames.filter(
      (f, i) =>
        f.at >= from &&
        f.at < to &&
        i > 0 &&
        i < frames.length - 1 &&
        f.level > frames[i - 1]!.level &&
        f.level >= frames[i + 1]!.level &&
        f.level > calmLevel * 1.08,
    ).length;
  const dnb = simulate({ bpm: 174, durationMs: 9_000 });

  it('puls at 174 BPM pulses on every other beat, at 120 on every beat', () => {
    const half = run(dnb.datagrams, { mode: 'puls', from: 5, to: 9_000 });
    const full = run(dnb.datagrams, {
      mode: 'puls',
      tuning: { halfTimeAboveBpm: 0 },
      from: 5,
      to: 9_000,
    });
    const beats = dnb.beats.filter((b) => b >= 3_000 && b < 8_000).length;
    expect(peaks(full.frames, 3_000, 8_000)).toBeGreaterThanOrEqual(beats - 1);
    const n = peaks(half.frames, 3_000, 8_000);
    expect(n).toBeGreaterThanOrEqual(Math.floor(beats / 2) - 1);
    expect(n).toBeLessThanOrEqual(Math.ceil(beats / 2) + 1);
  });
});

describe('display modes and flexible layers', () => {
  /** The simulated groove with its band levels and loudness replaced. */
  const metered = (
    durationMs: number,
    meter: (t: number) => { levels: number[]; loudDb: number },
  ) =>
    simulate({ durationMs }).datagrams.map((g) => {
      const d = decodeLgau(g.bytes)!;
      return { at: g.at, bytes: encodeLgau({ ...d, ...meter(g.at) }) };
    });
  /** LED `i` of a frame over the calm look (1 = as it is). */
  const ratio = (f: Frame, i: number) =>
    Math.max(f.leds[i * 3]!, f.leds[i * 3 + 1]!, f.leds[i * 3 + 2]!) /
    Math.max(calm[i * 3]!, calm[i * 3 + 1]!, calm[i * 3 + 2]!);
  const frameAt = (frames: readonly Frame[], t: number) =>
    frames.find((f) => f.at >= t)!;
  const BASS = [1, 1, 0.8, 0.4, 0.2, 0.1, 0, 0];
  const HIGHS = [0, 0, 0.1, 0.2, 0.4, 0.8, 1, 1];

  it('spektrum puts the bass in the middle and the highs at the ends, smoothly', () => {
    const switchAt = 4_000;
    const datagrams = metered(7_000, (t) => ({
      levels: t < switchAt ? BASS : HIGHS,
      loudDb: -20,
    }));
    const { frames } = run(datagrams, {
      mode: 'spektrum',
      tuning: { delayMs: DELAY },
      from: 5,
      to: 7_000,
    });
    const before = frameAt(frames, switchAt + DELAY - 20);
    expect(ratio(before, 20)).toBeGreaterThan(0.9);
    expect(ratio(before, 0)).toBeLessThan(0.55);
    const after = frameAt(frames, switchAt + DELAY + 1_500);
    expect(ratio(after, 0)).toBeGreaterThan(0.9);
    expect(ratio(after, 20)).toBeLessThan(0.55);
    // Up within about 100 ms, down over about half a second: no flicker.
    expect(ratio(frameAt(frames, switchAt + DELAY + 120), 0)).toBeGreaterThan(
      0.85,
    );
    expect(ratio(frameAt(frames, switchAt + DELAY + 120), 20)).toBeGreaterThan(
      0.7,
    );
    for (let i = 1; i < frames.length; i++)
      for (const led of [0, 10, 20])
        expect(
          Math.abs(ratio(frames[i]!, led) - ratio(frames[i - 1]!, led)),
        ).toBeLessThan(0.2);
  });

  it('niva fills from the middle outwards with the loudness', () => {
    const quietFrom = 4_000;
    const datagrams = metered(7_000, (t) => ({
      levels: BASS,
      loudDb: t < quietFrom ? -10 : -25,
    }));
    const { frames, lamp } = run(datagrams, {
      mode: 'niva',
      tuning: { delayMs: DELAY },
      from: 5,
      to: 7_000,
    });
    const loud = frameAt(frames, quietFrom + DELAY - 20);
    expect(ratio(loud, 20)).toBeGreaterThan(0.9);
    expect(ratio(loud, 0)).toBeGreaterThan(0.9);
    // 15 dB under the top: lit half way out, the ends at rest.
    const quiet = frameAt(frames, quietFrom + DELAY + 1_000);
    expect(ratio(quiet, 20)).toBeGreaterThan(0.9);
    expect(ratio(quiet, 10)).toBeGreaterThan(0.8);
    expect(ratio(quiet, 2)).toBeLessThan(0.55);
    expect(lamp.loudness).toBeGreaterThan(0.45);
    expect(lamp.loudness).toBeLessThan(0.7);
    expect(lamp.peak).toBeGreaterThanOrEqual(lamp.loudness);
  });

  it('hihat sparkles only with the hi-hats', () => {
    const sim = simulate({ durationMs: 6_000 });
    const { frames } = run(sim.datagrams, {
      mode: 'hihat',
      tuning: { delayMs: DELAY },
      from: 5,
      to: 6_000,
    });
    const hats = sim.events.filter((e) => e.type === 'hat').map((e) => e.at);
    /** How far an LED went towards white from its calm colour. */
    const whiteness = (f: Frame, i: number) => {
      const o = i * 3;
      const min = (a: ArrayLike<number>) =>
        Math.min(a[o]!, a[o + 1]!, a[o + 2]!) /
        Math.max(a[o]!, a[o + 1]!, a[o + 2]!);
      return min(f.leds) - min(calm);
    };
    let sparkling = 0;
    for (const f of frames.filter((f) => f.at > 2_000)) {
      if (![...Array(LEDS).keys()].some((i) => whiteness(f, i) > 0.05))
        continue;
      sparkling += 1;
      const t = f.at - DELAY;
      expect(hats.some((h) => t >= h - 10 && t <= h + 130)).toBe(true);
    }
    expect(sparkling).toBeGreaterThan(50);
  });

  it('a layer takes other triggers, a new layer joins, loudness scales one', () => {
    const mode = resolveMode('puls', {
      puls: {
        layers: {
          swell: { triggers: ['hat'], loudness: 1 },
          meter: { effect: 'level', amount: 0.3, from: 'ends' },
          nothing: { amount: 0.3 },
        },
      },
    });
    expect(mode.layers['swell']).toMatchObject({
      effect: 'swell',
      triggers: ['hat'],
      loudness: 1,
    });
    expect(mode.layers['meter']).toEqual({
      effect: 'level',
      amount: 0.3,
      from: 'ends',
    });
    expect(mode.layers['nothing']).toBeUndefined();
    // With `loudness`, the same swell is smaller in a quiet passage.
    const quietFrom = 4_000;
    const datagrams = metered(8_000, (t) => ({
      levels: BASS,
      loudDb: t < quietFrom ? -10 : -28,
    }));
    const overrides = { puls: { layers: { swell: { loudness: 1 } } } };
    const { frames } = run(datagrams, {
      mode: 'puls',
      tuning: { delayMs: DELAY, modes: [overrides] },
      from: 5,
      to: 8_000,
    });
    const swing = (from: number, to: number) => {
      const levels = frames
        .filter((f) => f.at >= from && f.at < to)
        .map((f) => f.level);
      return Math.max(...levels) / Math.min(...levels);
    };
    expect(swing(5_500, 7_500) - 1).toBeLessThan(
      0.7 * (swing(2_000, 4_000) - 1),
    );
  });
});
