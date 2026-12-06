import type { LightingValues } from './schemas.js';

/**
 * A glide is a continuous path from one lamp setting to another over a fixed
 * time. It is a pure function of time, so the controller can sample it at any
 * moment, and a new glide can start from the sampled point of the old one:
 * reversing a half-finished fade never jumps.
 *
 * Brightness moves in a perceptual (gamma 2.2) space so that a fade from 65 %
 * to 6 % looks even instead of lingering bright and then dropping. White moves
 * in mired (a million over Kelvin), which is uniform to the eye, and RGB moves
 * per channel. A change between white and RGB cannot be interpolated, so it dips
 * through a dim point: the old colour fades down, the new colour fades up.
 */
export type Glide = {
  from: LightingValues;
  to: LightingValues;
  /** Clock time (monotonic ms) at which the glide began. */
  startedAt: number;
  durationMs: number;
};

const GAMMA = 2.2;
/** Share of the lower brightness at which a white/RGB change happens. */
const DIP_SHARE = 0.2;

/**
 * Ease in and out, but gently: a lamp is changed in steps, so the steepest part
 * of a full smoothstep would make single steps large.
 */
const smooth = (p: number) => 0.65 * p + 0.35 * (p * p * (3 - 2 * p));
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const toPerceptual = (brightness: number) =>
  Math.pow(Math.max(0, brightness) / 100, 1 / GAMMA);
const fromPerceptual = (level: number) => Math.pow(level, GAMMA) * 100;

type Frame = {
  brightness: number;
  mired: number | null;
  rgb: readonly [number, number, number] | null;
};

function frameOf(values: LightingValues, fallback: Frame): Frame {
  const brightness =
    values.power === false ? 0 : (values.brightness ?? fallback.brightness);
  if (values.rgb) return { brightness, mired: null, rgb: values.rgb };
  if (values.colorTemperature)
    return {
      brightness,
      mired: 1_000_000 / values.colorTemperature,
      rgb: null,
    };
  return { brightness, mired: fallback.mired, rgb: fallback.rgb };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function brightnessAt(from: number, to: number, t: number): number {
  return fromPerceptual(lerp(toPerceptual(from), toPerceptual(to), t));
}

/** The setting `glide` has reached at `now`. */
export function glideValueAt(glide: Glide, now: number): LightingValues {
  const raw =
    glide.durationMs <= 0 ? 1 : (now - glide.startedAt) / glide.durationMs;
  if (raw >= 1) return { ...glide.to };
  const t = smooth(clamp01(raw));
  const target = frameOf(glide.to, { brightness: 0, mired: null, rgb: null });
  const origin = frameOf(glide.from, target);
  const wasOn = glide.from.power !== false && origin.brightness > 0;
  const willBeOn = glide.to.power !== false && target.brightness > 0;
  const sameMode = (origin.rgb === null) === (target.rgb === null);

  let brightness: number;
  let colour: Pick<Frame, 'mired' | 'rgb'>;
  if (!wasOn) {
    // Switching on: the new colour is there from the start and brightness rises.
    brightness = brightnessAt(0, target.brightness, t);
    colour = target;
  } else if (!willBeOn) {
    brightness = brightnessAt(origin.brightness, 0, t);
    colour = origin;
  } else if (sameMode) {
    brightness = brightnessAt(origin.brightness, target.brightness, t);
    colour =
      origin.rgb && target.rgb
        ? {
            mired: null,
            rgb: [
              Math.round(lerp(origin.rgb[0], target.rgb[0], t)),
              Math.round(lerp(origin.rgb[1], target.rgb[1], t)),
              Math.round(lerp(origin.rgb[2], target.rgb[2], t)),
            ],
          }
        : {
            mired:
              origin.mired !== null && target.mired !== null
                ? lerp(origin.mired, target.mired, t)
                : (target.mired ?? origin.mired),
            rgb: null,
          };
  } else {
    // Dip through a dim point; the colour changes at the bottom of the dip.
    const low = Math.max(
      1,
      Math.min(origin.brightness, target.brightness) * DIP_SHARE,
    );
    if (t < 0.5) {
      brightness = brightnessAt(origin.brightness, low, t * 2);
      colour = origin;
    } else {
      brightness = brightnessAt(low, target.brightness, (t - 0.5) * 2);
      colour = target;
    }
  }

  const rounded = Math.max(1, Math.round(brightness));
  const out: LightingValues = { power: true, brightness: rounded };
  if (colour.rgb) out.rgb = [...colour.rgb];
  else if (colour.mired !== null)
    // Kelvin moves in steps of 50, as the lamps resolve no finer.
    out.colorTemperature = Math.round(1_000_000 / colour.mired / 50) * 50;
  return out;
}

export function glideFinished(glide: Glide, now: number): boolean {
  return glide.durationMs <= 0 || now - glide.startedAt >= glide.durationMs;
}

/**
 * The glide from `current` (the lamp as it is now) to `target`, or null when
 * there is nothing to glide: the lamp's state is not known, or both ends are
 * the same. A null result means "set it directly".
 */
export function makeGlide(
  current: LightingValues | undefined,
  target: LightingValues,
  durationMs: number,
  now: number,
): Glide | null {
  if (!current || durationMs <= 0) return null;
  const currentOn = current.power !== false;
  const targetOn = target.power !== false;
  if (!currentOn && !targetOn) return null;
  // A lit lamp without a known brightness cannot be faded from or to.
  if (currentOn && current.brightness === undefined) return null;
  if (targetOn && target.brightness === undefined) return null;
  return {
    from: { ...current },
    to: { ...target },
    startedAt: now,
    durationMs,
  };
}

export type GlideTimes = {
  darkenMs: number;
  brightenMs: number;
  quickMs: number;
  colorMs: number;
};

/**
 * How long a lamp takes to go from `current` to `target`. Going darker takes
 * the longest because that is the change that must feel like the room settling;
 * a quick brightening is for when the person has plainly started something else.
 * A colour change on its own is short.
 */
export function glideDuration(
  current: LightingValues | undefined,
  target: LightingValues,
  times: GlideTimes,
  quick: boolean,
): number {
  const before =
    !current || current.power === false ? 0 : (current.brightness ?? 0);
  const after = target.power === false ? 0 : (target.brightness ?? 0);
  if (after < before - 4) return times.darkenMs;
  if (after > before + 4) return quick ? times.quickMs : times.brightenMs;
  return times.colorMs;
}
