import { linearToOklab, oklabToLinear } from '../rear-light.js';
import { BeatClock } from './beat-clock.js';
import type { MusicFeed } from './feed.js';
import {
  GRID_TRIGGERS,
  resolveMode,
  type LayerTrigger,
  type ModeOverrides,
  type MusicLayer,
  type MusicMode,
  type MusicModeName,
} from './modes.js';
import { paletteAt, type Lab, type MusicPalette } from './palette.js';
import type { MusicEvent } from './types.js';

/** How one lamp plays the programs. */
export type LampTuning = {
  /**
   * The lamp shows the music this long after the computer's output: the
   * speaker's delay minus the lamp's own latency.
   */
  delayMs: number;
  /** Scales every layer's amount and the resting dip (0..2). */
  intensity: number;
  /** The light never rises more than this above the calm look (share). */
  maxBoost: number;
  /** ... and never falls under this share of it. */
  minLevel: number;
  /** Chroma and hue of the colours a program adds (not of the calm look). */
  saturation: number;
  hueShiftDeg: number;
  /**
   * Faster than this, the grid counts half time: `beat` layers fire on the
   * bar's 2 and 4 (the snares in drum and bass), and the beats between
   * become off-beats. 0 = never.
   */
  halfTimeAboveBpm: number;
  /** Replaces the rotate layers' turn: offset 0..1, direction, beats per turn. */
  rotation?: { offset?: number; direction?: 1 | -1; beatsPerTurn?: number };
  /** Overrides, applied in order (global first, then the lamp's). */
  modes?: ReadonlyArray<ModeOverrides>;
};

export const DEFAULT_LAMP_TUNING: LampTuning = {
  delayMs: 0,
  intensity: 1,
  maxBoost: 0.5,
  minLevel: 0.3,
  saturation: 1,
  hueShiftDeg: 0,
  halfTimeAboveBpm: 140,
};

/** `liveness` takes this long to go from 0 to 1 and back. */
export const LIVENESS_MS = 1_000;
/** The longest time step a fade takes per `advance`. */
const MAX_STEP_MS = 100;
/** Mode changes cross-fade over this long. */
const MODE_FADE_MS = 600;
/** Hits are prepared this long before they peak (covers every attack). */
const LEAD_MS = 120;
/** Hits of one layer closer than this are one hit. */
const MERGE_MS = 30;
/** An event this far behind the lamp's time is dropped. */
const LATE_DROP_MS = 1_000;
/** Without a tempo, a beat counts as this long. */
const FALLBACK_PERIOD_MS = 500;
/** Grid ticks in quarters of a beat. */
const TICKS_PER_BEAT = 4;
/** Band levels and loudness rise with this time constant ... */
const METER_ATTACK_MS = 30;
/** ... and fall with this one, so a meter moves smoothly, never flickers. */
const METER_RELEASE_MS = 250;
/** The loudness meter shows this many dB below its top. */
const LOUD_RANGE_DB = 30;
/** Its top follows a quieter passage at this many dB per second. */
const LOUD_TOP_FALL_DB_S = 2;
/** The peak marker falls this share of the meter per second. */
const PEAK_FALL_PER_S = 0.6;

type Hit = {
  start: number;
  attackMs: number;
  decayMs: number;
  strength: number;
  /** A grid hit fades with the grid's confidence. */
  grid: boolean;
  seed: number;
};

type Program = {
  name: MusicModeName;
  mode: MusicMode;
  weight: number;
  target: number;
  hits: Map<string, Hit[]>;
};

/** A one-zone lamp's light relative to its own colour. */
export type ZoneLight = {
  /** Level relative to the base (1 = as it is). */
  factor: number;
  /** Colour the program mixes in (linear, largest channel 1) and how much. */
  colour: [number, number, number];
  mix: number;
  /** Towards white (0..1). */
  whiten: number;
};

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (t: number) => {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
};
const frac = (v: number) => v - Math.floor(v);

/** Deterministic 0..1 noise for an LED and a hit. */
export function hash01(a: number, b: number): number {
  let h = (a * 374761393 + b * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Envelope of a hit at time `t`: rises to 1 at `start`, falls to 0 after. */
function envelope(hit: Hit, t: number, curve: 'soft' | 'sharp'): number {
  const u = t - hit.start;
  if (u < 0) {
    if (hit.attackMs <= 0 || u < -hit.attackMs) return 0;
    return smooth((u + hit.attackMs) / hit.attackMs);
  }
  if (u >= hit.decayMs) return 0;
  const x = u / hit.decayMs;
  return curve === 'soft' ? 1 - x * x * (3 - 2 * x) : (1 - x) ** 3;
}

/** Steps a phase: still for `step` of each beat, a smooth move in the rest. */
function steppedPhase(phase: number, step: number): number {
  const k = Math.floor(phase);
  const moving = Math.max(0.05, 1 - clamp01(step));
  const f = phase - k;
  return k + (f >= moving ? 1 : smooth(f / moving));
}

/**
 * One lamp's music light: its own beat clock (at its delay), the hits its
 * program's layers have scheduled, and how alive the music is. Pure: feed it
 * the shared `MusicFeed` and a time with `advance`, then render a frame with
 * `renderBar` (an LED bar over its calm look) or `renderZone` (one colour).
 */
export class MusicLamp {
  readonly clock = new BeatClock();
  /** 0 (no fresh numbers, or silence) .. 1 (music measured now). */
  liveness = 0;
  /** Smoothed section energy 0..1. */
  energy = 0;
  /** Band levels 0..1 at the lamp's time, smoothed (bass first). */
  readonly bands = new Float32Array(8);
  /** Loudness 0..1 at the lamp's time, smoothed, over its recent range. */
  loudness = 0;
  /** The level meter's falling peak, 0..1. */
  peak = 0;
  private loudTopDb = -60;
  /** The lamp's time: now − delay. */
  time = 0;
  private tuning: LampTuning;
  private programs: Program[] = [];
  private modeName: MusicModeName = 'album';
  private lastNow: number | null = null;
  private feedLive = false;
  private gridSerial = 0;
  private eventSerial = 0;
  private readonly queue: MusicEvent[] = [];
  private nextTick: number | null = null;
  private seeds = 0;
  /** Palette steps done, plus the steps still fading in. */
  private stepsDone = 0;
  private readonly steps: Array<{ start: number; fadeMs: number }> = [];
  private readonly lab = new Float32Array(3);
  /** The colours a frame mixes in so far (OKLab) and how much. */
  private readonly overlay = new Float32Array(3);
  private mix = 0;
  private readonly tmp = new Float32Array(3);

  constructor(tuning: Partial<LampTuning> = {}) {
    this.tuning = { ...DEFAULT_LAMP_TUNING, ...tuning };
  }

  get mode(): MusicModeName {
    return this.modeName;
  }

  get delayMs(): number {
    return this.tuning.delayMs;
  }

  setTuning(tuning: Partial<LampTuning>): void {
    this.tuning = { ...DEFAULT_LAMP_TUNING, ...tuning };
    for (const p of this.programs) p.mode = this.resolve(p.name);
  }

  /** Switches the program; the old one fades out as the new one fades in. */
  setMode(name: MusicModeName): void {
    if (name === this.modeName && this.programs.length > 0) return;
    this.modeName = name;
    for (const p of this.programs) p.target = 0;
    const existing = this.programs.find((p) => p.name === name);
    if (existing) existing.target = 1;
    else
      this.programs.push({
        name,
        mode: this.resolve(name),
        // The first program starts at full weight: liveness fades it in.
        weight: this.programs.length === 0 ? 1 : 0,
        target: 1,
        hits: new Map(),
      });
  }

  private resolve(name: MusicModeName): MusicMode {
    const mode = resolveMode(name, ...(this.tuning.modes ?? []));
    const rotation = this.tuning.rotation;
    if (!rotation) return mode;
    const layers: Record<string, MusicLayer> = {};
    for (const [id, layer] of Object.entries(mode.layers))
      layers[id] =
        layer.effect === 'rotate'
          ? {
              ...layer,
              ...(rotation.offset !== undefined
                ? { offset: rotation.offset }
                : {}),
              ...(rotation.direction !== undefined
                ? { direction: rotation.direction }
                : {}),
              ...(rotation.beatsPerTurn !== undefined
                ? { beatsPerTurn: rotation.beatsPerTurn }
                : {}),
            }
          : layer;
    return { rest: mode.rest, layers };
  }

  /**
   * True while the program changes the look (frames should keep coming).
   * Everything a program adds scales with `liveness`, so once the music
   * has faded out the look is the calm one exactly.
   */
  get active(): boolean {
    return this.liveness > 0 && this.programs.some(hasLook);
  }

  /** What the lamp's clock says now, for logs and a workbench. */
  snapshot(): {
    mode: MusicModeName;
    time: number;
    phase: number;
    barPosition: number;
    tempoBpm: number;
    gridWeight: number;
    barWeight: number;
    liveness: number;
    energy: number;
  } {
    return {
      mode: this.modeName,
      time: this.time,
      phase: this.clock.phase,
      barPosition: this.clock.barPosition,
      tempoBpm: this.clock.periodMs > 0 ? 60_000 / this.clock.periodMs : 0,
      gridWeight: this.clock.gridWeight,
      barWeight: this.clock.barWeight,
      liveness: this.liveness,
      energy: this.energy,
    };
  }

  /** Moves the lamp to `now` (Lugn monotonic ms) with what `feed` knows. */
  advance(feed: MusicFeed, now: number): void {
    // Fades take at most one frame's worth of time per call, so a lamp that
    // was not drawn for a while (another look on the rear) fades in again.
    const dt =
      this.lastNow === null
        ? 0
        : Math.min(MAX_STEP_MS, Math.max(0, now - this.lastNow));
    this.lastNow = now;
    const t = now - this.tuning.delayMs;
    this.time = t;
    const live = feed.live(now);
    this.feedLive = live;
    this.liveness = approach(this.liveness, live ? 1 : 0, dt / LIVENESS_MS);
    if (live)
      this.energy +=
        (feed.section.energy - this.energy) * (1 - Math.exp(-dt / 1_000));
    for (const p of this.programs)
      p.weight = approach(p.weight, p.target, dt / MODE_FADE_MS);
    this.programs = this.programs.filter((p) => p.weight > 0 || p.target > 0);

    // The grid, as each datagram saw it, when it is due on this lamp.
    for (const obs of feed.grid) {
      if (obs.serial <= this.gridSerial) continue;
      if (obs.at > t) break;
      this.clock.observe(obs);
      this.gridSerial = obs.serial;
    }
    this.clock.advance(t);
    this.meter(feed, t, live, dt);

    // Events wait in the queue until they are due.
    for (const event of feed.events)
      if (event.serial > this.eventSerial) {
        this.queue.push(event);
        this.eventSerial = event.serial;
      }
    for (let i = 0; i < this.queue.length;) {
      const event = this.queue[i]!;
      if (event.at > t + LEAD_MS) {
        i += 1;
        continue;
      }
      this.queue.splice(i, 1);
      if (event.at >= t - LATE_DROP_MS) this.onEvent(event);
    }

    this.gridTicks(t);
    this.prune(t);
  }

  /** Band levels and loudness as measured at the lamp's time, smoothed. */
  private meter(feed: MusicFeed, t: number, live: boolean, dt: number): void {
    const reading = live ? feed.meterAt(t) : null;
    const rise = 1 - Math.exp(-dt / METER_ATTACK_MS);
    const fall = 1 - Math.exp(-dt / METER_RELEASE_MS);
    const follow = (value: number, target: number) =>
      value + (target - value) * (target > value ? rise : fall);
    for (let i = 0; i < 8; i++)
      this.bands[i] = follow(this.bands[i]!, reading?.levels[i] ?? 0);
    let loud = 0;
    if (reading && reading.loudDb > -90) {
      this.loudTopDb = Math.max(
        -60,
        reading.loudDb,
        this.loudTopDb - (LOUD_TOP_FALL_DB_S * dt) / 1_000,
      );
      loud = clamp01(
        (reading.loudDb - (this.loudTopDb - LOUD_RANGE_DB)) / LOUD_RANGE_DB,
      );
    }
    this.loudness = follow(this.loudness, loud);
    this.peak = Math.max(
      this.loudness,
      this.peak - (PEAK_FALL_PER_S * dt) / 1_000,
    );
  }

  /** The smoothed band level at `x` (0 = lowest band .. 1 = highest). */
  private bandAt(x: number): number {
    const f = clamp01(x) * 7;
    const i = Math.min(6, Math.floor(f));
    const a = this.bands[i]!;
    return a + (this.bands[i + 1]! - a) * (f - i);
  }

  private gridTicks(t: number): void {
    const clock = this.clock;
    if (!clock.locked || clock.rate <= 0) return;
    // No fresh music: the clock runs on, but schedules nothing new.
    if (!this.feedLive) {
      this.nextTick = null;
      return;
    }
    const nowTick = clock.phaseAt(t) * TICKS_PER_BEAT;
    const leadTick = clock.phaseAt(t + LEAD_MS) * TICKS_PER_BEAT;
    if (
      this.nextTick === null ||
      this.nextTick < nowTick - 2 ||
      this.nextTick > leadTick + TICKS_PER_BEAT
    )
      this.nextTick = Math.ceil(nowTick);
    while (this.nextTick <= leadTick) {
      const k = this.nextTick;
      this.nextTick += 1;
      const at = clock.timeOf(k / TICKS_PER_BEAT);
      const half = this.halfTime();
      if (k % TICKS_PER_BEAT === 0) {
        const beat = k / TICKS_PER_BEAT;
        const bar = Math.round(clock.barPositionOf(beat)) % 4;
        if (half) {
          const strong = this.strongBeat(beat);
          this.onGrid(
            strong ? 'beat' : 'offbeat',
            beat,
            at,
            Math.floor(beat / 2),
          );
        } else this.onGrid('beat', beat, at, beat);
        if (bar === 0 && clock.barWeight >= 0.5)
          this.onGrid('downbeat', beat, at, beat);
      } else if (k % 2 === 0 && !half)
        this.onGrid('offbeat', k / TICKS_PER_BEAT, at, k / TICKS_PER_BEAT);
    }
  }

  /** Whether the grid counts half time now (see `halfTimeAboveBpm`). */
  private halfTime(): boolean {
    const limit = this.tuning.halfTimeAboveBpm;
    const period = this.clock.periodMs;
    return limit > 0 && period > 0 && 60_000 / period > limit;
  }

  /**
   * In half time, the beats that carry the pulse: the bar's 2 and 4 when the
   * bar is known, else every other beat. Off-grid (fractional) slots are not.
   */
  private strongBeat(beat: number): boolean {
    if (Math.abs(beat - Math.round(beat)) > 1e-6) return false;
    const clock = this.clock;
    if (clock.barWeight >= 0.5)
      return (Math.round(clock.barPositionOf(beat)) % 4) % 2 === 1;
    return Math.round(beat) % 2 === 1;
  }

  private onGrid(
    trigger: LayerTrigger,
    beat: number,
    at: number,
    count: number,
  ): void {
    for (const p of this.programs) {
      if (p.target === 0) continue;
      for (const [id, layer] of Object.entries(p.mode.layers)) {
        if (!layer.triggers?.includes(trigger)) continue;
        const every = Math.max(1, Math.round(layer.every ?? 1));
        if (
          trigger !== 'offbeat' &&
          every > 1 &&
          Math.round(count) % every !== 0
        )
          continue;
        if (layer.effect === 'step') {
          if (this.clock.gridWeight >= 0.5) this.addStep(layer, at);
          continue;
        }
        this.addHit(p, id, layer, at, 1, true);
      }
    }
  }

  private onEvent(event: MusicEvent): void {
    if (GRID_TRIGGERS.has(event.type as LayerTrigger)) return;
    const trigger = event.type as LayerTrigger;
    const clock = this.clock;
    const trusted = clock.locked && clock.gridWeight >= 0.5 && clock.rate > 0;
    for (const p of this.programs) {
      if (p.target === 0) continue;
      for (const [id, layer] of Object.entries(p.mode.layers)) {
        if (!layer.triggers?.includes(trigger)) continue;
        if (event.strength < (layer.minStrength ?? 0)) continue;
        let start = event.at;
        const q = layer.quantize ?? 0;
        if (q > 0 && trusted) {
          const phase = clock.phaseAt(event.at);
          const slot = Math.round(phase * q) / q;
          // Off the grid: a bass note, not a drum.
          if (Math.abs(phase - slot) * q > 0.3) continue;
          // In half time a layer that carries the pulse takes hits on its
          // strong beats only, so drums on every beat do not double it.
          if (
            this.halfTime() &&
            layer.triggers.includes('beat') &&
            !this.strongBeat(slot)
          )
            continue;
          start = clock.timeOf(slot);
        }
        if (layer.effect === 'step') {
          this.addStep(layer, start);
          continue;
        }
        const velocity = layer.velocity ?? 0;
        this.addHit(
          p,
          id,
          layer,
          start,
          1 - velocity + velocity * event.strength,
          false,
        );
      }
    }
  }

  private period(): number {
    return this.clock.periodMs > 0 ? this.clock.periodMs : FALLBACK_PERIOD_MS;
  }

  private addHit(
    program: Program,
    id: string,
    layer: MusicLayer,
    start: number,
    strength: number,
    grid: boolean,
  ): void {
    let hits = program.hits.get(id);
    if (!hits) {
      hits = [];
      program.hits.set(id, hits);
    }
    for (const hit of hits)
      if (Math.abs(hit.start - start) < MERGE_MS) {
        hit.strength = Math.max(hit.strength, strength);
        // A real drum on the beat stands even when the grid is unsure.
        hit.grid &&= grid;
        return;
      }
    const decayMs =
      layer.decayBeats !== undefined
        ? layer.decayBeats * this.period()
        : (layer.decayMs ?? 200);
    this.seeds += 1;
    hits.push({
      start,
      attackMs: layer.attackMs ?? 0,
      decayMs: Math.max(1, decayMs),
      strength,
      grid,
      seed: this.seeds,
    });
  }

  private addStep(layer: MusicLayer, start: number): void {
    for (const s of this.steps)
      if (Math.abs(s.start - start) < MERGE_MS) return;
    this.steps.push({
      start,
      fadeMs: Math.max(30, (layer.fadeBeats ?? 0.25) * this.period()),
    });
  }

  private prune(t: number): void {
    for (const p of this.programs)
      for (const [id, hits] of p.hits) {
        const kept = hits.filter((h) => t < h.start + h.decayMs);
        if (kept.length === 0) p.hits.delete(id);
        else if (kept.length !== hits.length) p.hits.set(id, kept);
      }
    for (let i = this.steps.length - 1; i >= 0; i--) {
      const s = this.steps[i]!;
      if (t >= s.start + s.fadeMs) {
        this.stepsDone += 1;
        this.steps.splice(i, 1);
      }
    }
  }

  /** The palette position the step layers have reached. */
  private shift(t: number): number {
    let shift = this.stepsDone;
    for (const s of this.steps) shift += smooth((t - s.start) / s.fadeMs);
    return shift;
  }

  /**
   * A layer's amount now: tuning, liveness, mode fade, section energy,
   * loudness.
   */
  private amount(p: Program, layer: MusicLayer): number {
    const energy = layer.energy ?? 0;
    const loudness = layer.loudness ?? 0;
    return (
      layer.amount *
      this.tuning.intensity *
      this.liveness *
      p.weight *
      (1 - energy + energy * this.energy) *
      (1 - loudness + loudness * this.loudness)
    );
  }

  /** A display layer's colour share: its tint, faded like the program. */
  private tint(p: Program, layer: MusicLayer): number {
    return clamp01(layer.tint ?? 0) * this.liveness * p.weight;
  }

  /** Sum of a layer's hits at the lamp's time. */
  private hitLevel(p: Program, id: string, layer: MusicLayer): number {
    const hits = p.hits.get(id);
    if (!hits) return 0;
    let sum = 0;
    const curve = layer.curve ?? 'sharp';
    for (const hit of hits)
      sum +=
        envelope(hit, this.time, curve) *
        hit.strength *
        (hit.grid ? this.clock.gridWeight : 1);
    return Math.min(1.5, sum);
  }

  private colourOf(
    palette: MusicPalette,
    colour: MusicLayer['colour'],
    shift: number,
    out: Float32Array,
  ): void {
    let lab: Lab;
    switch (colour) {
      case 'warm':
        lab = palette.warm;
        break;
      case 'white':
        lab = palette.white;
        break;
      case 'next':
        paletteAt(palette, shift + 1, out);
        return;
      default:
        lab = palette.accent;
    }
    out[0] = lab[0];
    out[1] = lab[1];
    out[2] = lab[2];
  }

  private addOverlay(lab: ArrayLike<number>, m: number): void {
    if (m <= 1e-4) return;
    const o = this.overlay;
    if (this.mix === 0) {
      o[0] = lab[0]!;
      o[1] = lab[1]!;
      o[2] = lab[2]!;
      this.mix = m;
      return;
    }
    const total = 1 - (1 - this.mix) * (1 - m);
    const k = m / total;
    o[0] = o[0]! + (lab[0]! - o[0]!) * k;
    o[1] = o[1]! + (lab[1]! - o[1]!) * k;
    o[2] = o[2]! + (lab[2]! - o[2]!) * k;
    this.mix = total;
  }

  /** Level, dips and the program's resting level, common to every LED. */
  private globals(): { rest: number; dip: number; swell: number } {
    const intensity = this.tuning.intensity;
    let rest = 1;
    let dip = 0;
    let swell = 0;
    const clock = this.clock;
    for (const p of this.programs) {
      rest -= (1 - p.mode.rest) * intensity * this.liveness * p.weight;
      for (const [id, layer] of Object.entries(p.mode.layers)) {
        if (layer.effect === 'swell')
          swell += this.amount(p, layer) * this.hitLevel(p, id, layer);
        else if (layer.effect === 'breathe') {
          const before =
            clock.barPosition >= 3
              ? (layer.downbeat ?? 0) * clock.barWeight
              : 0;
          dip +=
            this.amount(p, layer) *
            clock.gridWeight *
            (1 + before) *
            0.5 *
            (1 - Math.cos(2 * Math.PI * frac(clock.phase)));
        }
      }
    }
    return { rest: Math.max(0, rest), dip: Math.min(0.9, dip), swell };
  }

  /**
   * The bar: `calm` is the look already rendered for this moment (linear
   * light, 3 per LED), `positions` 0..1 along the bar, `palette` the
   * artwork's colours. Writes `out`; with `album`, or no music, `out` is
   * `calm` exactly.
   */
  renderBar(
    calm: Float32Array,
    positions: Float32Array,
    palette: MusicPalette,
    out: Float32Array,
  ): void {
    if (!this.active) {
      out.set(calm);
      return;
    }
    const { rest, dip, swell } = this.globals();
    const t = this.time;
    const clock = this.clock;
    const shift = this.shift(t);
    const { maxBoost, minLevel } = this.tuning;
    const n = palette.stops.length;
    for (let i = 0; i < positions.length; i++) {
      const o = i * 3;
      const r = calm[o]!;
      const g = calm[o + 1]!;
      const b = calm[o + 2]!;
      const level = Math.max(r, g, b);
      if (level <= 1e-6) {
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
        continue;
      }
      const pos = positions[i]!;
      let spatial = 0;
      let whiten = 0;
      this.mix = 0;
      for (const p of this.programs)
        for (const [id, layer] of Object.entries(p.mode.layers)) {
          switch (layer.effect) {
            case 'wave': {
              const hits = p.hits.get(id);
              if (!hits) break;
              const amount = this.amount(p, layer);
              const width = layer.width ?? 0.12;
              const travel = (layer.travelBeats ?? 0.5) * this.period();
              const d =
                layer.from === 'centre'
                  ? Math.abs(pos - 0.5)
                  : Math.min(pos, 1 - pos);
              for (const hit of hits) {
                const env = envelope(hit, t, layer.curve ?? 'sharp');
                if (env <= 0) continue;
                const front = 0.5 * clamp01((t - hit.start) / travel);
                const x = (d - front) / width;
                spatial +=
                  amount *
                  env *
                  hit.strength *
                  (hit.grid ? clock.gridWeight : 1) *
                  Math.exp(-x * x);
              }
              break;
            }
            case 'chase': {
              const amount = this.amount(p, layer) * clock.gridWeight;
              if (amount <= 0) break;
              const s = frac(
                (layer.offset ?? 0) +
                  ((layer.direction ?? 1) * clock.phase) /
                    Math.max(0.25, layer.beatsPerTurn ?? 2),
              );
              let dd = Math.abs(pos - s);
              dd = Math.min(dd, 1 - dd);
              const x = dd / (layer.width ?? 0.1);
              spatial += amount * Math.exp(-x * x);
              break;
            }
            case 'sparkle': {
              const hits = p.hits.get(id);
              if (!hits) break;
              const amount = this.amount(p, layer);
              for (const hit of hits)
                if (hash01(i, hit.seed) < (layer.density ?? 0.1))
                  whiten +=
                    amount *
                    envelope(hit, t, layer.curve ?? 'sharp') *
                    hit.strength *
                    (hit.grid ? clock.gridWeight : 1);
              break;
            }
            case 'accent': {
              const m = this.amount(p, layer) * this.hitLevel(p, id, layer);
              if (m <= 1e-4) break;
              const width = layer.width;
              const region =
                width === undefined
                  ? 1
                  : Math.exp(-(((pos - 0.5) / width) ** 2));
              this.colourOf(palette, layer.colour, shift, this.tmp);
              this.addOverlay(this.tmp, m * region);
              break;
            }
            case 'step': {
              const m = this.amount(p, layer);
              if (m <= 1e-4) break;
              paletteAt(palette, shift + 0.5 * pos, this.tmp);
              this.addOverlay(this.tmp, m);
              break;
            }
            case 'rotate': {
              const m = this.amount(p, layer) * clock.gridWeight;
              if (m <= 1e-4) break;
              const turn =
                (layer.offset ?? 0) +
                ((layer.direction ?? 1) *
                  steppedPhase(clock.phase, layer.step ?? 0)) /
                  Math.max(0.25, layer.beatsPerTurn ?? 8);
              paletteAt(palette, frac(pos + turn) * n + shift, this.tmp);
              this.addOverlay(this.tmp, m);
              break;
            }
            case 'spectrum': {
              // 0 at `from` (the bass) .. 1 at the far side (the highs).
              const d =
                layer.from === 'ends'
                  ? 1 - 2 * Math.abs(pos - 0.5)
                  : 2 * Math.abs(pos - 0.5);
              spatial += this.amount(p, layer) * this.bandAt(d);
              const m = this.tint(p, layer);
              if (m > 1e-4) {
                paletteAt(palette, shift + d * (n - 1), this.tmp);
                this.addOverlay(this.tmp, m);
              }
              break;
            }
            case 'level': {
              const d =
                layer.from === 'ends'
                  ? 1 - 2 * Math.abs(pos - 0.5)
                  : 2 * Math.abs(pos - 0.5);
              // A soft edge `width` wide; full loudness reaches the far end.
              const edge = Math.max(0.01, layer.width ?? 0.08);
              spatial +=
                this.amount(p, layer) *
                smooth((this.loudness * (1 + edge) - d) / edge);
              const mark = layer.peak ?? 0;
              if (mark > 0 && this.peak > 0.05) {
                const x = (d - this.peak * (1 + edge) + 0.5 * edge) / edge;
                whiten += mark * this.liveness * p.weight * Math.exp(-x * x);
              }
              const m = this.tint(p, layer);
              if (m > 1e-4) {
                paletteAt(palette, shift + d * (n - 1), this.tmp);
                this.addOverlay(this.tmp, m);
              }
              break;
            }
            default:
              break;
          }
        }
      let factor = rest * (1 - dip) * (1 + swell + spatial);
      factor = Math.min(1 + maxBoost, Math.max(minLevel, factor));
      let dr = r / level;
      let dg = g / level;
      let db = b / level;
      const overlay = this.overlay;
      if (this.mix > 0) {
        const lab = linearToOklab(dr, dg, db);
        const m = clamp01(this.mix);
        oklabToLinear(
          lab[0] + (overlay[0]! - lab[0]) * m,
          lab[1] + (overlay[1]! - lab[1]) * m,
          lab[2] + (overlay[2]! - lab[2]) * m,
          this.lab,
        );
        dr = Math.max(0, this.lab[0]!);
        dg = Math.max(0, this.lab[1]!);
        db = Math.max(0, this.lab[2]!);
        const peak = Math.max(dr, dg, db, 1e-6);
        dr /= peak;
        dg /= peak;
        db /= peak;
      }
      if (whiten > 0) {
        const w = clamp01(whiten);
        dr += (1 - dr) * w;
        dg += (1 - dg) * w;
        db += (1 - db) * w;
      }
      const v = level * factor;
      // Past full light the whole colour is limited, so the hue stays.
      const k = Math.min(v, 1 / Math.max(dr, dg, db, 1e-6));
      out[o] = dr * k;
      out[o + 1] = dg * k;
      out[o + 2] = db * k;
    }
  }

  /**
   * A one-zone lamp: the same program with the spatial effects collapsed
   * (a wave or chase becomes level, a turn becomes a colour moving through
   * the palette). Apply it to an RGB colour with `applyZone`.
   */
  renderZone(palette: MusicPalette): ZoneLight {
    const result: ZoneLight = {
      factor: 1,
      colour: [1, 1, 1],
      mix: 0,
      whiten: 0,
    };
    if (!this.active) return result;
    const { rest, dip, swell } = this.globals();
    const t = this.time;
    const clock = this.clock;
    const shift = this.shift(t);
    let level = 0;
    let whiten = 0;
    this.mix = 0;
    for (const p of this.programs)
      for (const [id, layer] of Object.entries(p.mode.layers)) {
        switch (layer.effect) {
          case 'wave':
            level += 0.6 * this.amount(p, layer) * this.hitLevel(p, id, layer);
            break;
          case 'sparkle':
            whiten +=
              0.5 *
              Math.min(1, 3 * (layer.density ?? 0.1)) *
              this.amount(p, layer) *
              this.hitLevel(p, id, layer);
            break;
          case 'accent': {
            const m =
              this.amount(p, layer) *
              this.hitLevel(p, id, layer) *
              (layer.width === undefined ? 1 : 0.7);
            this.colourOf(palette, layer.colour, shift, this.tmp);
            this.addOverlay(this.tmp, m);
            break;
          }
          case 'step': {
            paletteAt(palette, shift, this.tmp);
            this.addOverlay(this.tmp, this.amount(p, layer));
            break;
          }
          case 'rotate': {
            const m = this.amount(p, layer) * clock.gridWeight;
            const turn =
              (layer.offset ?? 0) +
              ((layer.direction ?? 1) *
                steppedPhase(clock.phase, layer.step ?? 0)) /
                Math.max(0.25, layer.beatsPerTurn ?? 8);
            paletteAt(
              palette,
              frac(turn) * palette.stops.length + shift,
              this.tmp,
            );
            this.addOverlay(this.tmp, m);
            break;
          }
          case 'spectrum': {
            // One colour: the bass level, coloured by where the sound sits.
            const b = this.bands;
            level += (this.amount(p, layer) * (b[0]! + b[1]! + b[2]!)) / 3;
            const m = this.tint(p, layer);
            let sum = 0;
            let at = 0;
            for (let i = 0; i < 8; i++) {
              sum += b[i]!;
              at += b[i]! * i;
            }
            if (m > 1e-4 && sum > 1e-3) {
              paletteAt(
                palette,
                shift + (at / sum / 7) * (palette.stops.length - 1),
                this.tmp,
              );
              this.addOverlay(this.tmp, m);
            }
            break;
          }
          case 'level': {
            level += this.amount(p, layer) * this.loudness;
            const m = this.tint(p, layer) * this.loudness;
            if (m > 1e-4) {
              paletteAt(
                palette,
                shift + this.loudness * (palette.stops.length - 1),
                this.tmp,
              );
              this.addOverlay(this.tmp, m);
            }
            break;
          }
          default:
            break;
        }
      }
    const factor = rest * (1 - dip) * (1 + swell + level);
    result.factor = Math.min(
      1 + this.tuning.maxBoost,
      Math.max(this.tuning.minLevel, factor),
    );
    const overlay = this.overlay;
    if (this.mix > 0) {
      oklabToLinear(overlay[0]!, overlay[1]!, overlay[2]!, this.lab);
      const r = Math.max(0, this.lab[0]!);
      const g = Math.max(0, this.lab[1]!);
      const b = Math.max(0, this.lab[2]!);
      const peak = Math.max(r, g, b, 1e-6);
      result.colour = [r / peak, g / peak, b / peak];
      result.mix = clamp01(this.mix);
    }
    result.whiten = clamp01(whiten);
    return result;
  }
}

/**
 * A zone light over an RGB base colour (linear): the colour mixed in OKLab,
 * scaled, whitened, hue kept past full light. Writes `out` (3 values).
 */
export function applyZone(
  base: readonly [number, number, number],
  zone: ZoneLight,
  out: number[] | Float32Array,
): void {
  const level = Math.max(base[0], base[1], base[2]);
  if (level <= 1e-6) {
    out[0] = base[0];
    out[1] = base[1];
    out[2] = base[2];
    return;
  }
  let r = base[0] / level;
  let g = base[1] / level;
  let b = base[2] / level;
  if (zone.mix > 0) {
    const a = linearToOklab(r, g, b);
    const c = linearToOklab(zone.colour[0], zone.colour[1], zone.colour[2]);
    const m = zone.mix;
    const lin = new Float32Array(3);
    oklabToLinear(
      a[0] + (c[0] - a[0]) * m,
      a[1] + (c[1] - a[1]) * m,
      a[2] + (c[2] - a[2]) * m,
      lin,
    );
    r = Math.max(0, lin[0]!);
    g = Math.max(0, lin[1]!);
    b = Math.max(0, lin[2]!);
    const peak = Math.max(r, g, b, 1e-6);
    r /= peak;
    g /= peak;
    b /= peak;
  }
  if (zone.whiten > 0) {
    r += (1 - r) * zone.whiten;
    g += (1 - g) * zone.whiten;
    b += (1 - b) * zone.whiten;
  }
  const k = Math.min(level * zone.factor, 1 / Math.max(r, g, b, 1e-6));
  out[0] = r * k;
  out[1] = g * k;
  out[2] = b * k;
}

function hasLook(p: Program): boolean {
  return Object.keys(p.mode.layers).length > 0 || p.mode.rest !== 1;
}

function approach(value: number, target: number, step: number): number {
  if (value < target) return Math.min(target, value + step);
  if (value > target) return Math.max(target, value - step);
  return value;
}
