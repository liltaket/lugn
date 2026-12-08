/**
 * Music-reactive light: how a lamp's music look follows the beat, as small
 * pure parts that can be tested without a clock or a lamp.
 *
 * The computer that plays the music measures it (band levels and onsets, see
 * `agents/linux/ambilight/src/audio.rs`); Lugn turns those numbers into light
 * on top of the look a lamp already has (the artwork gradient on the monitor
 * bar's rear, the accent colour on the LB100). A profile says how:
 *
 * | Profile | Look                                                               |
 * | ------- | ------------------------------------------------------------------ |
 * | `album` | the calm artwork look as it is; nothing follows the beat           |
 * | `pulse` | the same look, a little dimmer, swelling softly with the bass      |
 * | `beat`  | dimmer between beats, a short flash on every kick                  |
 * | `disco` | the artwork colours one at a time, the next one on a strong kick,   |
 * |         | flashes, and white sparkles on the hi-hats                         |
 * | `wave`  | the bar: every kick sends a light wave from the middle outwards;   |
 * |         | a one-zone lamp does `beat`                                        |
 *
 * Everything degrades to the plain look: while no fresh numbers arrive or the
 * music is silent, `liveness` falls to 0 over a second and every profile
 * becomes `album`.
 */
import { linearToOklab, oklabToLinear } from './rear-light.js';

export const MUSIC_PROFILES = [
  'album',
  'pulse',
  'beat',
  'disco',
  'wave',
] as const;
export type MusicProfile = (typeof MUSIC_PROFILES)[number];

/** Swedish names for a settings page. */
export const MUSIC_PROFILE_LABELS: Record<MusicProfile, string> = {
  album: 'Albumfärger',
  pulse: 'Mjuk bas',
  beat: 'Blink på bas',
  disco: 'Disco',
  wave: 'Våg',
};

/** One measurement from the computer (decoded datagram). */
export type MusicFeatures = {
  /** Lugn's monotonic time when it arrived, ms. */
  receivedAt: number;
  /** Bass, mid, high level 0..1 (relative to the music's own loudness). */
  level: [number, number, number];
  /** Bass, mid, high onset strength 0..1; 0 = no onset in this measurement. */
  onset: [number, number, number];
  loudDb: number;
  silent: boolean;
};

/** Numbers older than this count as no numbers. */
export const FEATURES_STALE_MS = 300;
/** How long `liveness` takes to fall from 1 to 0 (and to rise again). */
const LIVENESS_MS = 1_000;
const BASS_ATTACK_MS = 25;
const BASS_RELEASE_MS = 220;
/** Flash decay per profile. */
const FLASH_MS: Record<MusicProfile, number> = {
  album: 150,
  pulse: 260,
  beat: 170,
  disco: 140,
  wave: 170,
};
const SPARKLE_MS = 90;
/** Disco changes colour on an onset at least this strong, at most this often. */
const DISCO_STEP_ONSET = 0.3;
const DISCO_STEP_MS = 280;
/** A wave crosses half the bar in this long and fades over its lifetime. */
const WAVE_HALF_MS = 260;
const WAVE_LIFE_MS = 600;
const MAX_WAVES = 6;

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/**
 * The beat state of one lamp: envelopes driven by the measurements and decayed
 * by time. Feed it with `observe` and move it with `advance`.
 */
export class MusicReactor {
  /** Smoothed bass level 0..1. */
  bass = 0;
  /** Flash 0..1 from bass onsets. */
  flash = 0;
  /** Sparkle 0..1 from high onsets. */
  sparkle = 0;
  /** 0 (no fresh numbers, or silence) .. 1 (music measured now). */
  liveness = 0;
  /** Disco: index into the palette, and how many colour steps so far. */
  colourIndex = 0;
  steps = 0;
  /** Counts high onsets, so the sparkle lands on other LEDs each time. */
  sparkles = 0;
  /** Wave starts (ms) and strengths. */
  waves: Array<{ at: number; strength: number }> = [];
  private lastAt: number | null = null;
  private lastStepAt = -Infinity;
  private latest: MusicFeatures | null = null;

  constructor(public profile: MusicProfile = 'album') {}

  observe(features: MusicFeatures): void {
    this.advance(features.receivedAt);
    this.latest = features;
    if (features.silent) return;
    const target = features.level[0];
    // The bass level arrives every 10 ms: attack towards it, release slowly.
    const tau = target > this.bass ? BASS_ATTACK_MS : BASS_RELEASE_MS;
    this.bass += (target - this.bass) * (1 - Math.exp(-10 / tau));
    const kick = features.onset[0];
    if (kick > 0) {
      this.flash = Math.max(this.flash, 0.55 + 0.45 * kick);
      if (
        kick >= DISCO_STEP_ONSET &&
        features.receivedAt - this.lastStepAt >= DISCO_STEP_MS
      ) {
        this.steps += 1;
        this.colourIndex = this.steps;
        this.lastStepAt = features.receivedAt;
      }
      this.waves.push({ at: features.receivedAt, strength: 0.5 + 0.5 * kick });
      if (this.waves.length > MAX_WAVES) this.waves.shift();
    }
    if (features.onset[2] > 0) {
      this.sparkle = Math.max(this.sparkle, 0.4 + 0.6 * features.onset[2]);
      this.sparkles += 1;
    }
  }

  /** Decays the envelopes to `now` and updates `liveness`. */
  advance(now: number): void {
    const dt = this.lastAt === null ? 0 : Math.max(0, now - this.lastAt);
    this.lastAt = now;
    if (dt === 0) return;
    this.flash *= Math.exp(-dt / FLASH_MS[this.profile]);
    this.sparkle *= Math.exp(-dt / SPARKLE_MS);
    const latest = this.latest;
    const live =
      latest !== null &&
      !latest.silent &&
      now - latest.receivedAt <= FEATURES_STALE_MS;
    if (!live) this.bass *= Math.exp(-dt / BASS_RELEASE_MS);
    // Fading out starts when the numbers went stale (or silent), not before.
    const deadSince =
      latest === null || latest.silent
        ? now - dt
        : Math.max(now - dt, latest.receivedAt + FEATURES_STALE_MS);
    const step = (live ? dt : Math.max(0, now - deadSince)) / LIVENESS_MS;
    this.liveness = clamp01(this.liveness + (live ? step : -step));
    this.waves = this.waves.filter((wave) => now - wave.at < WAVE_LIFE_MS);
  }

  /** True while the look should be redrawn often (something moves). */
  get active(): boolean {
    return (
      this.liveness > 0 ||
      this.flash > 0.002 ||
      this.sparkle > 0.002 ||
      this.waves.length > 0
    );
  }
}

/** Light factor of a profile now: 1 = the plain look. */
export function levelFactor(profile: MusicProfile, r: MusicReactor): number {
  let factor = 1;
  switch (profile) {
    case 'album':
      return 1;
    case 'pulse':
      // A little dimmer at rest, swelling with the bass; a kick adds a touch.
      factor = 0.78 + 0.2 * r.bass + 0.12 * r.flash;
      break;
    case 'beat':
    case 'wave':
      factor = 0.55 + 0.75 * r.flash;
      break;
    case 'disco':
      factor = 0.35 + 0.95 * r.flash + 0.1 * r.bass;
      break;
  }
  return 1 + (factor - 1) * r.liveness;
}

/**
 * Scales a linear colour by `factor` without changing its hue: a channel that
 * would pass full light limits the whole colour instead.
 */
function scaleColour(
  r: number,
  g: number,
  b: number,
  factor: number,
  out: Float32Array | number[],
  offset: number,
): void {
  const peak = Math.max(r, g, b);
  const k = peak > 1e-6 ? Math.min(factor, 1 / peak) : 0;
  out[offset] = r * k;
  out[offset + 1] = g * k;
  out[offset + 2] = b * k;
}

/** Deterministic 0..1 noise for an LED and a counter. */
function hash01(a: number, b: number): number {
  let h = (a * 374761393 + b * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * The bar (several LEDs): `base` is the calm look already rendered for this
 * moment (linear light, 3 per LED), `positions` 0..1 along the bar, `palette`
 * the look's colours (linear, peak 1) for disco. Writes `out`.
 */
export function modulateBar(
  profile: MusicProfile,
  r: MusicReactor,
  base: Float32Array,
  positions: Float32Array,
  palette: ReadonlyArray<readonly [number, number, number]>,
  now: number,
  out: Float32Array,
): void {
  const leds = positions.length;
  const live = r.liveness;
  const factor = levelFactor(profile, r);
  if (profile === 'album' || live <= 0) {
    out.set(base);
    return;
  }
  // The look's own brightness: the brightest LED.
  let level = 0;
  for (let i = 0; i < base.length; i++) level = Math.max(level, base[i]!);
  for (let i = 0; i < leds; i++) {
    const o = i * 3;
    let red = base[o]!;
    let green = base[o + 1]!;
    let blue = base[o + 2]!;
    let f = factor;
    let whiten = 0;
    if (profile === 'disco' && palette.length > 0) {
      // Two neighbouring artwork colours across the bar, the pair moving on
      // with every strong kick.
      const a = palette[r.colourIndex % palette.length]!;
      const b = palette[(r.colourIndex + 1) % palette.length]!;
      const w = smooth((positions[i]! - 0.3) / 0.4);
      const mixed = mixLab(a, b, w);
      red += (mixed[0] * level - red) * live;
      green += (mixed[1] * level - green) * live;
      blue += (mixed[2] * level - blue) * live;
      // Sparkles: a few LEDs go white for a moment on a hi-hat.
      if (r.sparkle > 0.01 && hash01(i, r.sparkles) < 0.18)
        whiten = 0.7 * r.sparkle * live;
    } else if (profile === 'wave') {
      // Each wave is a bright band moving out from the middle both ways.
      const d = Math.abs(positions[i]! - 0.5);
      let bump = 0;
      for (const wave of r.waves) {
        const age = now - wave.at;
        const front = (0.5 * age) / WAVE_HALF_MS;
        const x = (d - front) / 0.07;
        bump += wave.strength * Math.exp(-x * x) * (1 - age / WAVE_LIFE_MS);
      }
      // Between waves the bar rests dimmer; the wave carries the light.
      f = 1 + (0.5 + 1.1 * Math.min(1.2, bump) - 1) * live;
      whiten = Math.min(0.35, 0.3 * bump) * live;
    }
    scaleColour(red, green, blue, f, out, o);
    if (whiten > 0) {
      const top = Math.max(level, 1e-3);
      for (let c = 0; c < 3; c++) {
        const v = out[o + c]!;
        out[o + c] = Math.min(1, v + (top - v) * whiten);
      }
    }
  }
}

/**
 * A one-zone lamp: `base` is its plain colour (linear light), `palette` the
 * artwork colours (linear, peak 1) for disco; `wave` behaves as `beat`.
 */
export function modulateZone(
  profile: MusicProfile,
  r: MusicReactor,
  base: readonly [number, number, number],
  palette: ReadonlyArray<readonly [number, number, number]>,
  out: number[],
): void {
  const live = r.liveness;
  if (profile === 'album' || live <= 0) {
    out[0] = base[0];
    out[1] = base[1];
    out[2] = base[2];
    return;
  }
  let [red, green, blue] = base;
  if (profile === 'disco' && palette.length > 0) {
    const level = Math.max(red, green, blue);
    const c = palette[r.colourIndex % palette.length]!;
    red += (c[0] * level - red) * live;
    green += (c[1] * level - green) * live;
    blue += (c[2] * level - blue) * live;
  }
  scaleColour(red, green, blue, levelFactor(profile, r), out, 0);
  if (profile === 'disco' && r.sparkle > 0.01) {
    const top = Math.max(out[0]!, out[1]!, out[2]!);
    const w = 0.35 * r.sparkle * live;
    for (let c = 0; c < 3; c++) out[c] = out[c]! + (top - out[c]!) * w;
  }
}

/**
 * The LB100's power supply steps up about 50 % in light when the summed
 * linear drive of its channels rises through `step` (about 0.135) and falls
 * back only well below. Pulses across that range would make the strip jump
 * at random beats. The guard keeps the strip on one side, with a wider
 * hysteresis of its own: while low the sum is capped under the step until the
 * wanted sum is well above it; while high it is held over the supply's
 * fall-back range until the wanted sum is well below. Hue is kept.
 */
export class SupplyStepGuard {
  high = false;
  static readonly LOW_CAP = 0.85;
  static readonly HIGH_FLOOR = 0.75;
  static readonly GO_HIGH = 1.2;
  static readonly GO_LOW = 0.45;

  constructor(private readonly step: number) {}

  apply(colour: number[]): void {
    if (this.step <= 0) return;
    const sum = colour[0]! + colour[1]! + colour[2]!;
    if (this.high) {
      if (sum < SupplyStepGuard.GO_LOW * this.step) this.high = false;
    } else if (sum > SupplyStepGuard.GO_HIGH * this.step) this.high = true;
    const target = this.high
      ? Math.max(sum, SupplyStepGuard.HIGH_FLOOR * this.step)
      : Math.min(sum, SupplyStepGuard.LOW_CAP * this.step);
    if (sum <= 1e-6) {
      if (this.high) colour.fill(target / 3, 0, 3);
      return;
    }
    const k = target / sum;
    for (let c = 0; c < 3; c++) colour[c] = colour[c]! * k;
  }
}

/** Where a profile choice comes from, most specific first. */
export type MusicProfileRules = {
  /** Per lamp when nothing more specific says otherwise. */
  defaults: Readonly<Record<string, MusicProfile>>;
  /** Per scene, per lamp. */
  scenes: Readonly<Record<string, Readonly<Record<string, MusicProfile>>>>;
  /** Under Dynamisk, per situation, per lamp. */
  situations: Readonly<Record<string, Readonly<Record<string, MusicProfile>>>>;
};

/**
 * The profile for `target`: a person's choice (`override`, from the Hub)
 * wins, then the Dynamisk situation, then the scene, then the lamp's default,
 * then `album`.
 */
export function resolveMusicProfile(
  rules: MusicProfileRules,
  target: string,
  context: {
    scene: string | null;
    situation: string | null;
    override: MusicProfile | null;
  },
): { profile: MusicProfile; from: string } {
  if (context.override) return { profile: context.override, from: 'hub' };
  if (context.situation) {
    const p = rules.situations[context.situation]?.[target];
    if (p) return { profile: p, from: `situation ${context.situation}` };
  }
  if (context.scene) {
    const p = rules.scenes[context.scene]?.[target];
    if (p) return { profile: p, from: `scene ${context.scene}` };
  }
  const p = rules.defaults[target];
  if (p) return { profile: p, from: 'default' };
  return { profile: 'album', from: 'none' };
}

/** Palette colours (linear, peak 1) from OKLab stops. */
export function paletteFromLab(
  stops: ReadonlyArray<{ lab: readonly [number, number, number] }>,
): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  const scratch = new Float32Array(3);
  for (const stop of stops) {
    oklabToLinear(stop.lab[0], stop.lab[1], stop.lab[2], scratch);
    const r = Math.max(0, scratch[0]!);
    const g = Math.max(0, scratch[1]!);
    const b = Math.max(0, scratch[2]!);
    const peak = Math.max(r, g, b);
    if (peak > 1e-4) out.push([r / peak, g / peak, b / peak]);
  }
  return out;
}

function smooth(value: number): number {
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
}

const mixScratch = new Float32Array(3);

/** Mixes two linear colours in OKLab (stays saturated between hues). */
function mixLab(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  if (t <= 0) return [a[0], a[1], a[2]];
  if (t >= 1) return [b[0], b[1], b[2]];
  const la = linearToOklab(a[0], a[1], a[2]);
  const lb = linearToOklab(b[0], b[1], b[2]);
  oklabToLinear(
    la[0] + (lb[0] - la[0]) * t,
    la[1] + (lb[1] - la[1]) * t,
    la[2] + (lb[2] - la[2]) * t,
    mixScratch,
  );
  const r = Math.max(0, mixScratch[0]!);
  const g = Math.max(0, mixScratch[1]!);
  const bl = Math.max(0, mixScratch[2]!);
  const peak = Math.max(r, g, bl, 1e-6);
  return [r / peak, g / peak, bl / peak];
}
