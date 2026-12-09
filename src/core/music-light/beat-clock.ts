import type { GridObservation } from './types.js';

/** Grid-locked layers fade in and out over this long with the confidence. */
export const GRID_FADE_MS = 2_000;
/** A grid that lost its place fades out this fast before it jumps. */
const RELOCK_FADE_MS = 250;
/** Phase corrections: at most this share of a beat per beat. */
export const MAX_SLEW = 0.08;
/** A phase error larger than this (beats) is a new grid, not drift. */
const RELOCK_BEATS = 0.5;
/** Under this beat confidence the grid is not trusted. */
export const MIN_BEAT_CONFIDENCE = 0.35;

const mod = (value: number, n: number) => ((value % n) + n) % n;

/**
 * The beat grid on one lamp's timeline: beat phase (beats since a reference,
 * fractional) and bar position, extrapolated between datagrams from the tempo
 * and the predicted next beat. Each new estimate is not jumped to but slewed
 * towards (at most `MAX_SLEW` of a beat per beat), so a flash that follows
 * the phase never stutters. `gridWeight` and `barWeight` (0..1) fade the
 * layers that lock to the grid in and out with its confidence.
 *
 * Feed it in time order: `advance(t)` to move, `observe(obs)` at `obs.at`.
 */
export class BeatClock {
  /** Beats since the reference, fractional. */
  phase = 0;
  /** Beats per ms the phase moves now (tempo plus the correction). */
  rate = 0;
  /** ms per beat of the last tempo; 0 before any. */
  periodMs = 0;
  gridWeight = 0;
  barWeight = 0;
  locked = false;
  private barShift = 0;
  private pendingBarShift: number | null = null;
  private time: number | null = null;
  private trusted = false;
  private barTrusted = false;
  private relocking = false;
  private target: {
    at: number;
    phase: number;
    periodMs: number;
    barShift: number;
  } | null = null;

  /** The time the clock stands at; null before the first call. */
  get now(): number | null {
    return this.time;
  }

  /** Position in the bar, 0..4 (0 = downbeat). */
  get barPosition(): number {
    return mod(this.phase + this.barShift, 4);
  }

  /** Bar position of a phase on this clock. */
  barPositionOf(phase: number): number {
    return mod(phase + this.barShift, 4);
  }

  /** The phase at `t`, extrapolated at the current rate. */
  phaseAt(t: number): number {
    return this.time === null ? 0 : this.phase + (t - this.time) * this.rate;
  }

  /** When the phase reaches `phase` at the current rate (Infinity if never). */
  timeOf(phase: number): number {
    if (this.time === null || this.rate <= 0) return Infinity;
    return this.time + (phase - this.phase) / this.rate;
  }

  advance(t: number): void {
    if (this.time === null) {
      this.time = t;
      return;
    }
    const dt = t - this.time;
    if (dt <= 0) return;
    this.time = t;
    this.phase += this.rate * dt;
    const gridTarget = this.relocking ? 0 : this.trusted ? 1 : 0;
    this.gridWeight = approachLinear(
      this.gridWeight,
      gridTarget,
      dt / (this.relocking ? RELOCK_FADE_MS : GRID_FADE_MS),
    );
    if (this.relocking && this.gridWeight === 0) this.jumpToTarget();
    const barTarget =
      this.pendingBarShift !== null || this.relocking
        ? 0
        : this.trusted && this.barTrusted
          ? 1
          : 0;
    this.barWeight = approachLinear(
      this.barWeight,
      barTarget,
      dt / (this.pendingBarShift !== null ? RELOCK_FADE_MS : GRID_FADE_MS),
    );
    if (this.pendingBarShift !== null && this.barWeight === 0) {
      this.barShift = this.pendingBarShift;
      this.pendingBarShift = null;
    }
  }

  /** Takes one datagram's view of the grid (advance to `obs.at` first). */
  observe(obs: GridObservation): void {
    this.advance(obs.at);
    this.trusted =
      obs.gridTrusted &&
      obs.periodMs > 0 &&
      obs.beatConfidence >= MIN_BEAT_CONFIDENCE;
    this.barTrusted = obs.barTrusted;
    if (obs.periodMs <= 0) return;
    this.periodMs = obs.periodMs;
    const ahead = (obs.nextBeatAt - obs.at) / obs.periodMs;
    let n = obs.beatCounter;
    if (this.locked) {
      const expected = this.phase + ahead;
      n += 65_536 * Math.round((expected - n) / 65_536);
    }
    const targetPhase = n - ahead;
    const shift = mod(obs.nextBeatIndex - n, 4);
    this.target = {
      at: obs.at,
      phase: targetPhase,
      periodMs: obs.periodMs,
      barShift: shift,
    };
    const error = targetPhase - this.phase;
    if (
      !this.locked ||
      (this.gridWeight === 0 && Math.abs(error) > RELOCK_BEATS)
    ) {
      this.jumpToTarget();
      return;
    }
    if (this.relocking) return;
    if (Math.abs(error) > RELOCK_BEATS) {
      // A new grid: fade out, then jump (in advance).
      this.relocking = true;
      this.rate = 1 / obs.periodMs;
      return;
    }
    this.rate =
      (1 + Math.max(-MAX_SLEW, Math.min(MAX_SLEW, error))) / obs.periodMs;
    if (shift !== this.barShift) {
      if (this.barWeight === 0) this.barShift = shift;
      else this.pendingBarShift = shift;
    } else this.pendingBarShift = null;
  }

  private jumpToTarget(): void {
    const target = this.target;
    this.relocking = false;
    if (!target || this.time === null) return;
    this.phase = target.phase + (this.time - target.at) / target.periodMs;
    this.rate = 1 / target.periodMs;
    this.locked = true;
    // Everything locked to the grid is faded out here, so the bar may move.
    this.barShift = target.barShift;
    this.pendingBarShift = null;
  }
}

function approachLinear(value: number, target: number, step: number): number {
  if (value < target) return Math.min(target, value + step);
  if (value > target) return Math.max(target, value - step);
  return value;
}
