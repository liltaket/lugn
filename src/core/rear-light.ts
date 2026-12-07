/**
 * Multi-colour looks for a per-pixel light bar, as small pure functions.
 *
 * A look (`RearScene`) is a handful of colour stops along the bar plus a
 * motion style. `renderRearScene` turns it into one frame of linear light per
 * LED; the frame depends only on the scene, the motion time and the motion
 * amount, so the same inputs always give the same frame and it can be tested
 * without a clock. Colours mix in OKLab so a gradient between two saturated
 * colours stays saturated instead of passing through grey.
 *
 * Everything is calm by construction: the fastest motion is a slow shimmer
 * with a period of seconds, and no term follows the beat.
 */
import type { Rgb } from './lamp15.js';

export type RearStyle =
  /** Slow drifting gradient: soft or many-coloured artwork. */
  | 'drift'
  /** Two colours that breathe against each other: duotone artwork. */
  | 'poles'
  /** A gradient with soft travelling glints: vivid, high-contrast artwork. */
  | 'glints'
  /** A calm, nearly still glow: monochrome artwork. */
  | 'glow';

/** A colour at a position along the bar (0 = left end, 1 = right end). */
export type RearStop = {
  pos: number;
  /** OKLab colour; its lightness only matters through `gain`. */
  lab: [number, number, number];
  /** Relative brightness of this colour, 0.5..1. */
  gain: number;
};

export type RearScene = {
  style: RearStyle;
  /** Sorted by `pos`, at least one. */
  stops: RearStop[];
  /** Phase offset in radians so different artwork moves differently. */
  phase: number;
};

const TAU = Math.PI * 2;
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const smoothstep = (value: number) => {
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
};

export function srgbToLinear(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(linear: number): number {
  const c = clamp01(linear);
  return Math.round(
    (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255,
  );
}

export function linearToOklab(
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab to linear sRGB, written into `out` at `offset` (may leave gamut). */
export function oklabToLinear(
  L: number,
  a: number,
  b: number,
  out: Float32Array | number[],
  offset = 0,
): void {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  out[offset] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  out[offset + 1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  out[offset + 2] = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
}

export function rgbToOklab(rgb: Rgb): [number, number, number] {
  return linearToOklab(
    srgbToLinear(rgb[0]),
    srgbToLinear(rgb[1]),
    srgbToLinear(rgb[2]),
  );
}

/** Rotates an OKLab colour's hue by `degrees` and scales its chroma. */
export function shiftLab(
  lab: readonly [number, number, number],
  degrees: number,
  chromaScale = 1,
  lightnessDelta = 0,
): [number, number, number] {
  const angle = (degrees * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [
    lab[0] + lightnessDelta,
    (lab[1] * cos - lab[2] * sin) * chromaScale,
    (lab[1] * sin + lab[2] * cos) * chromaScale,
  ];
}

/**
 * A gentle three-tone gradient around one accent colour: the colour in the
 * middle, its hue turned a little each way towards the ends. A near-white
 * colour stays plain.
 */
export function accentScene(rgb: Rgb): RearScene {
  const lab = rgbToOklab(rgb);
  const chroma = Math.hypot(lab[1], lab[2]);
  const turn = chroma < 0.03 ? 0 : 20;
  return {
    style: 'drift',
    phase: 0,
    stops: [
      { pos: 0.08, lab: shiftLab(lab, -turn, 1.05), gain: 0.85 },
      { pos: 0.5, lab, gain: 1 },
      { pos: 0.92, lab: shiftLab(lab, turn, 0.95), gain: 0.92 },
    ],
  };
}

const scratch = new Float32Array(3);

/**
 * The gradient's colour at `q` (clamped to the end stops) in full-drive
 * linear light (peak channel 1) times the stops' gain, into `out`.
 */
function sampleGradient(
  stops: readonly RearStop[],
  q: number,
  out: Float32Array,
  offset: number,
): void {
  let index = 0;
  while (index < stops.length - 2 && stops[index + 1]!.pos < q) index++;
  const from = stops[index]!;
  const to = stops[Math.min(index + 1, stops.length - 1)]!;
  const span = to.pos - from.pos;
  // Flat beyond the end stops; eased between neighbours.
  const t = span > 0 ? smoothstep((q - from.pos) / span) : 0;
  const L = from.lab[0] + (to.lab[0] - from.lab[0]) * t;
  const a = from.lab[1] + (to.lab[1] - from.lab[1]) * t;
  const b = from.lab[2] + (to.lab[2] - from.lab[2]) * t;
  const gain = from.gain + (to.gain - from.gain) * t;
  oklabToLinear(L, a, b, scratch);
  const r = Math.max(0, scratch[0]!);
  const g = Math.max(0, scratch[1]!);
  const bl = Math.max(0, scratch[2]!);
  const peak = Math.max(r, g, bl);
  const scale = peak > 1e-6 ? gain / peak : 0;
  out[offset] = r * scale;
  out[offset + 1] = g * scale;
  out[offset + 2] = bl * scale;
}

/** A stable pseudo-random phase per LED for the shimmer, in [0, 1). */
const ledPhase = (index: number) => (index * 0.6180339887) % 1;

/**
 * One frame of `scene` into `out` (three linear values per LED, left to
 * right). `motionMs` is the scene's own clock (the caller slows or stops it);
 * `amount` (0..1) scales every movement, so 0 is the still gradient; `level`
 * is the light of a full-drive colour (1 = wire 255). Allocates nothing.
 */
export function renderRearScene(
  scene: RearScene,
  motionMs: number,
  amount: number,
  level: number,
  positions: Float32Array,
  out: Float32Array,
): void {
  const t = motionMs / 1000;
  const phase = scene.phase;
  const stops = scene.stops;
  const leds = positions.length;
  // Shared terms, once per frame.
  const drift =
    amount *
    (0.1 * Math.sin((TAU * t) / 23 + phase) +
      0.04 * Math.sin((TAU * t) / 37 + 2.1 * phase));
  const breathe = Math.sin((TAU * t) / 9 + phase);
  const boundary = 0.5 + amount * 0.08 * Math.sin((TAU * t) / 19 + phase);
  // Two glints crossing in opposite directions, entering and leaving off the ends.
  const glintA = (((t / 26 + phase / TAU) % 1) + 1) % 1;
  const glintB = 1 - ((((t / 34 + 0.5 + phase / TAU) % 1) + 1) % 1);
  for (let index = 0; index < leds; index++) {
    const p = positions[index]!;
    const offset = index * 3;
    let brightness = 1;
    let whiten = 0;
    switch (scene.style) {
      case 'drift':
        sampleGradient(stops, p - drift, out, offset);
        brightness =
          1 + amount * 0.06 * Math.sin((TAU * t) / 17 + phase + 3 * p);
        break;
      case 'poles': {
        const w = smoothstep((p - (boundary - 0.25)) / 0.5);
        const first = stops[0]!;
        const last = stops[stops.length - 1]!;
        const L = first.lab[0] + (last.lab[0] - first.lab[0]) * w;
        const a = first.lab[1] + (last.lab[1] - first.lab[1]) * w;
        const b = first.lab[2] + (last.lab[2] - first.lab[2]) * w;
        oklabToLinear(L, a, b, scratch);
        const r = Math.max(0, scratch[0]!);
        const g = Math.max(0, scratch[1]!);
        const bl = Math.max(0, scratch[2]!);
        const peak = Math.max(r, g, bl);
        const gain = first.gain + (last.gain - first.gain) * w;
        const scale = peak > 1e-6 ? gain / peak : 0;
        out[offset] = r * scale;
        out[offset + 1] = g * scale;
        out[offset + 2] = bl * scale;
        // The poles breathe against each other.
        brightness = 1 + amount * 0.1 * breathe * (1 - 2 * w);
        break;
      }
      case 'glints': {
        sampleGradient(stops, p - drift * 0.6, out, offset);
        const da = (p - (glintA * 1.3 - 0.15)) / 0.07;
        const db = (p - (glintB * 1.3 - 0.15)) / 0.07;
        const bump = amount * 0.35 * (Math.exp(-da * da) + Math.exp(-db * db));
        const shimmer =
          amount * 0.03 * Math.sin(TAU * (t / 2.7 + ledPhase(index)));
        brightness = 0.85 * (1 + bump + shimmer);
        whiten = Math.min(0.4, bump * 0.6);
        break;
      }
      case 'glow':
        sampleGradient(stops, p, out, offset);
        brightness =
          (0.9 + 0.1 * Math.cos(Math.PI * (p - 0.5))) *
          (1 + amount * 0.07 * Math.sin((TAU * t) / 14 + phase));
        break;
    }
    const scale = level * brightness;
    for (let channel = 0; channel < 3; channel++) {
      const value = out[offset + channel]!;
      out[offset + channel] = Math.min(
        1,
        Math.max(0, (value + (1 - value) * whiten) * scale),
      );
    }
  }
}

/** Fills `out` with one colour (linear light) for every LED. */
export function fillFrame(
  r: number,
  g: number,
  b: number,
  out: Float32Array,
): void {
  for (let offset = 0; offset < out.length; offset += 3) {
    out[offset] = r;
    out[offset + 1] = g;
    out[offset + 2] = b;
  }
}

/** `out = from + (to - from) * t`, per value. */
export function mixFrames(
  from: Float32Array,
  to: Float32Array,
  t: number,
  out: Float32Array,
): void {
  for (let index = 0; index < out.length; index++)
    out[index] = from[index]! + (to[index]! - from[index]!) * t;
}
