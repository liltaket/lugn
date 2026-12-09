import { linearToOklab, oklabToLinear, shiftLab } from '../rear-light.js';

export type Lab = readonly [number, number, number];

/**
 * The colours a program may use, prepared once per artwork and lamp: each
 * stop as a full-strength colour (largest channel 1) in OKLab, the lamp's
 * saturation and hue shift applied. The calm look itself is never changed by
 * the tuning; only what the program adds.
 */
export type MusicPalette = {
  /** Stops in bar order (at least one). */
  stops: Lab[];
  /** The stop that stands out most (snare accents). */
  accent: Lab;
  warm: Lab;
  white: Lab;
};

const scratch = new Float32Array(3);

/** A colour's direction (largest channel 1) in OKLab. */
export function fullStrengthLab(lab: Lab): [number, number, number] {
  oklabToLinear(lab[0], lab[1], lab[2], scratch);
  const r = Math.max(0, scratch[0]!);
  const g = Math.max(0, scratch[1]!);
  const b = Math.max(0, scratch[2]!);
  const peak = Math.max(r, g, b);
  if (peak <= 1e-6) return [1, 0, 0];
  return linearToOklab(r / peak, g / peak, b / peak);
}

/**
 * `labs`: the artwork's OKLab stops; when there are none, `fallback` (a
 * linear colour, e.g. the lamp's own) and two neighbouring hues stand in.
 */
export function preparePalette(
  labs: ReadonlyArray<Lab>,
  tuning: { saturation?: number; hueShiftDeg?: number } = {},
  fallback: readonly [number, number, number] = [1, 0.62, 0.32],
): MusicPalette {
  const saturation = tuning.saturation ?? 1;
  const hue = tuning.hueShiftDeg ?? 0;
  let source: Lab[] = labs.map((lab) => fullStrengthLab(lab));
  if (source.length === 0) {
    const peak = Math.max(fallback[0], fallback[1], fallback[2], 1e-6);
    const base = linearToOklab(
      fallback[0] / peak,
      fallback[1] / peak,
      fallback[2] / peak,
    );
    source = [base, shiftLab(base, 35), shiftLab(base, -35)];
  }
  const stops = source.map((lab) =>
    fullStrengthLab(shiftLab(lab, hue, saturation)),
  );
  // The accent: far from the palette's mean colour, and colourful.
  let meanA = 0;
  let meanB = 0;
  for (const s of stops) {
    meanA += s[1] / stops.length;
    meanB += s[2] / stops.length;
  }
  let accent = stops[0]!;
  let best = -1;
  for (const s of stops) {
    const chroma = Math.hypot(s[1], s[2]);
    const score = chroma * (0.5 + Math.hypot(s[1] - meanA, s[2] - meanB));
    if (score > best) {
      best = score;
      accent = s;
    }
  }
  if (stops.length === 1) accent = fullStrengthLab(shiftLab(accent, 40));
  return {
    stops,
    accent,
    warm: fullStrengthLab(linearToOklab(1, 0.55, 0.22)),
    white: linearToOklab(1, 1, 1),
  };
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/**
 * The palette as a closed loop: `x` in stops (any real number; 0 = the first
 * stop, 1 = the second, n = the first again), mixed smoothly in OKLab.
 */
export function paletteAt(
  palette: MusicPalette,
  x: number,
  out: number[] | Float32Array,
): void {
  const n = palette.stops.length;
  const p = ((x % n) + n) % n;
  const i = Math.floor(p);
  const a = palette.stops[i]!;
  const b = palette.stops[(i + 1) % n]!;
  const t = smooth(p - i);
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
}
