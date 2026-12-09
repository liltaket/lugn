/**
 * A synthetic music sender for the music-light tests: LGAU v2 datagrams every
 * 10 ms for a 4/4 groove (kick on every beat, snare on 2 and 4, hats on the
 * eighths), optional off-grid bass notes (weak kicks), a passage where the
 * grid is not trusted, network jitter and a sender clock that wraps.
 */
import { decodeLgau } from '../../src/adapters/lgau.js';
import {
  MusicFeed,
  MusicLamp,
  preparePalette,
  type LampTuning,
  type MusicModeName,
} from '../../src/core/music-light/index.js';
import { linearToOklab } from '../../src/core/rear-light.js';
import { encodeLgau } from '../../src/adapters/lgau.js';
import type {
  MusicDatagram,
  MusicEventType,
  SentMusicEvent,
} from '../../src/core/music-light/types.js';

export type SimOptions = {
  bpm?: number;
  /** Lugn ms of the first datagram. */
  startAt?: number;
  durationMs: number;
  /** Lugn ms of the first beat. */
  firstBeatAt?: number;
  /** Sender ms = Lugn ms + this (u32 wraps). */
  senderOffset?: number;
  /** Network delay: 2 ms plus up to this much jitter. */
  jitterMs?: number;
  bassNotes?: boolean;
  /** Lugn ms range where the grid is not trusted. */
  lowConfidence?: readonly [number, number];
  /** Lugn ms from which the sender says silent. */
  silentFrom?: number;
  /** The sender's detection delay for events. */
  detectMs?: number;
  seed?: number;
};

export type SimDatagram = { at: number; bytes: Uint8Array };
export type SimEvent = { type: MusicEventType; at: number; strength: number };

/** Deterministic 0..1 noise. */
export function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

export function simulate(options: SimOptions): {
  datagrams: SimDatagram[];
  events: SimEvent[];
  beats: number[];
} {
  const bpm = options.bpm ?? 120;
  const period = 60_000 / bpm;
  const start = options.startAt ?? 0;
  const end = start + options.durationMs;
  const firstBeat = options.firstBeatAt ?? start + 3;
  const senderOffset = options.senderOffset ?? 0;
  const detect = options.detectMs ?? 15;
  const random = prng(options.seed ?? 7);
  // Its own noise, so bass notes leave the network jitter as it was.
  const network = prng((options.seed ?? 7) + 1);
  const beats: number[] = [];
  const events: SimEvent[] = [];
  for (let k = 0; firstBeat + k * period < end + period; k++) {
    const at = firstBeat + k * period;
    beats.push(at);
    events.push({ type: 'kick', at, strength: 0.85 });
    if (k % 4 === 1 || k % 4 === 3)
      events.push({ type: 'snare', at: at + 1, strength: 0.7 });
    events.push({ type: 'hat', at: at + 2, strength: 0.5 });
    events.push({ type: 'hat', at: at + period / 2, strength: 0.45 });
    if (options.bassNotes && k % 2 === 0) {
      // Off the grid: 30-45 % into the beat, weak.
      const x = 0.3 + 0.15 * random();
      events.push({
        type: 'kick',
        at: at + x * period,
        strength: 0.18 + 0.12 * random(),
      });
    }
  }
  events.sort((a, b) => a.at - b.at);
  const ids = new Map<SimEvent, number>();
  events.forEach((e, i) => ids.set(e, (i + 60_000) & 0xffff));
  const datagrams: SimDatagram[] = [];
  let seq = 65_530;
  for (let t = start; t < end; t += 10) {
    const k = Math.max(0, Math.ceil((t - firstBeat) / period - 1e-9));
    const nextBeat = firstBeat + k * period;
    const low =
      options.lowConfidence !== undefined &&
      t >= options.lowConfidence[0] &&
      t < options.lowConfidence[1];
    const silent = options.silentFrom !== undefined && t >= options.silentFrom;
    const known = events.filter((e) => e.at + detect <= t);
    const sent: SentMusicEvent[] = silent
      ? []
      : known
          .slice(-4)
          .reverse()
          .map((e) => ({
            type: e.type,
            strength: e.strength,
            ageMs: Math.round(t - e.at),
            id: ids.get(e)!,
          }));
    // The kick lifts the bass bands and the loudness, fading over 150 ms.
    const sinceBeat = t - (nextBeat - period);
    const kick = sinceBeat >= 0 ? Math.exp(-sinceBeat / 150) : 0;
    const d: MusicDatagram = {
      seq: seq & 0xffff,
      senderMs: (t + senderOffset) >>> 0,
      silent,
      gridTrusted: !low && !silent,
      barTrusted: !low && !silent,
      tempoBpm: silent ? 0 : bpm,
      beatConfidence: low ? 0.2 : 0.8,
      barConfidence: low ? 0.2 : 0.7,
      nextBeatMs: Math.round(nextBeat - t),
      nextBeatIndex: k % 4,
      loudDb: -24 + 6 * kick,
      beatCounter: (k + 65_534) & 0xffff,
      events: sent,
      energy: 0.7,
      build: 0.2,
      bands: [0.5, 0.4, 0.3],
      centroidHz: 1_500,
      key: { pitchClass: 9, minor: true, tonal: 5 / 7 },
      percussiveness: 0.6,
      flux: [0, 0, 0, 0, 0, 0, 0, 0],
      levels: [
        0.6 + 0.4 * kick,
        0.7 + 0.3 * kick,
        0.5,
        0.45,
        0.4,
        0.35,
        0.3,
        0.2,
      ],
    };
    seq += 1;
    const jitter = (options.jitterMs ?? 6) * network();
    datagrams.push({ at: t + 2 + jitter, bytes: encodeLgau(d) });
  }
  datagrams.sort((a, b) => a.at - b.at);
  return { datagrams, events, beats };
}

export const LEDS = 40;
export const positions = Float32Array.from(
  { length: LEDS },
  (_, i) => i / (LEDS - 1),
);
/** A still calm look: magenta to cyan at half light. */
export const calm = (() => {
  const frame = new Float32Array(LEDS * 3);
  for (let i = 0; i < LEDS; i++) {
    const t = i / (LEDS - 1);
    frame[i * 3] = 0.5 * (1 - t) + 0.02;
    frame[i * 3 + 1] = 0.05 + 0.35 * t;
    frame[i * 3 + 2] = 0.3 + 0.2 * t;
  }
  return frame;
})();
export const palette = preparePalette([
  linearToOklab(1, 0, 0.5),
  linearToOklab(0, 0.8, 1),
  linearToOklab(1, 0.7, 0),
]);

export type Frame = { at: number; leds: Float32Array; level: number };

/** Mean of the LEDs' largest channel (light, whatever the colour). */
export function levelOf(leds: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < leds.length; i += 3)
    sum += Math.max(leds[i]!, leds[i + 1]!, leds[i + 2]!);
  return sum / (leds.length / 3);
}

/**
 * Plays `datagrams` into a feed and renders the lamp every `frameMs` from
 * `from` to `to` (frames half-way between datagrams).
 */
export function run(
  datagrams: readonly SimDatagram[],
  options: {
    mode: MusicModeName;
    tuning?: Partial<LampTuning>;
    from: number;
    to: number;
    frameMs?: number;
  },
): { frames: Frame[]; lamp: MusicLamp; feed: MusicFeed } {
  const feed = new MusicFeed();
  const lamp = new MusicLamp(options.tuning);
  lamp.setMode(options.mode);
  const frames: Frame[] = [];
  const step = options.frameMs ?? 10;
  let next = 0;
  for (let t = options.from; t <= options.to; t += step) {
    while (next < datagrams.length && datagrams[next]!.at <= t) {
      feed.ingest(decodeLgau(datagrams[next]!.bytes)!, datagrams[next]!.at);
      next += 1;
    }
    lamp.advance(feed, t);
    const leds = new Float32Array(LEDS * 3);
    lamp.renderBar(calm, positions, palette, leds);
    frames.push({ at: t, leds, level: levelOf(leds) });
  }
  return { frames, lamp, feed };
}

/**
 * Frame-to-frame jitter away from the music: the sum of |second difference|
 * of the level over frames further than `windowMs` from every `times`.
 * A smooth swell or breath scores near 0; shimmer scores high.
 */
export function jitter(
  frames: readonly Frame[],
  times: readonly number[],
  windowMs = 60,
): number {
  let sum = 0;
  const sorted = [...times].sort((a, b) => a - b);
  let j = 0;
  for (let i = 1; i < frames.length - 1; i++) {
    const at = frames[i]!.at;
    while (j < sorted.length && sorted[j]! < at - windowMs) j += 1;
    if (j < sorted.length && Math.abs(sorted[j]! - at) <= windowMs) continue;
    const d2 =
      frames[i + 1]!.level - 2 * frames[i]!.level + frames[i - 1]!.level;
    sum += Math.abs(d2);
  }
  return sum;
}

/**
 * Delivers `datagrams` on a FakeClock-like clock: each at its time, into
 * `feed`, then `notify()` (as the receiver does).
 */
export function deliver(
  clock: { monotonicNow(): number; advanceBy(ms: number): void },
  feed: MusicFeed,
  datagrams: readonly SimDatagram[],
  notify: () => void,
): void {
  for (const d of datagrams) {
    const wait = d.at - clock.monotonicNow();
    if (wait > 0) clock.advanceBy(wait);
    feed.ingest(decodeLgau(d.bytes)!, clock.monotonicNow());
    notify();
  }
}
