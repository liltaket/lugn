import { z } from 'zod';
import { SemanticLightingIdSchema, SemanticSwitchIdSchema } from './schemas.js';

/** A brighter level while the sky is still light, fading into the dark level. */
const WindowTwilightSchema = z
  .object({
    brightness: z.number().int().min(1).max(100),
    /** At or above this sun elevation the twilight brightness applies. */
    brightElevation: z.number().min(-18).max(30).default(0),
    /** At or below this sun elevation the ordinary brightness applies. */
    darkElevation: z.number().min(-18).max(30).default(-8),
  })
  .strict()
  .refine(
    (twilight) => twilight.darkElevation < twilight.brightElevation,
    'darkElevation must be below brightElevation',
  );

const MonthDaySchema = z
  .string()
  .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'Use MM-DD');

/**
 * A yearly period in which an app-effect loop replaces the scene's colour and
 * on/off decorations follow the window light's schedule.
 */
const WindowSeasonSchema = z
  .object({
    from: MonthDaySchema,
    /** Inclusive; an earlier date than `from` wraps over the new year. */
    to: MonthDaySchema,
    effects: z
      .array(z.string().min(1).max(255))
      .min(2)
      .max(16)
      .refine((effects) => new Set(effects).size === effects.length),
    intervalSeconds: z.number().int().min(15).max(3600).default(60),
    /** Replaces the window's own dark level during the season. */
    brightness: z.number().int().min(1).max(100).optional(),
    /** Replaces the window's own twilight level during the season. */
    twilight: WindowTwilightSchema.optional(),
    /** Switches that are on whenever the window schedule permits light. */
    switches: z
      .array(SemanticSwitchIdSchema)
      .max(8)
      .refine((ids) => new Set(ids).size === ids.length)
      .default([]),
  })
  .strict();
export type WindowSeason = z.infer<typeof WindowSeasonSchema>;

/** An outward-facing light takes its colour from the room scene or the season. */
export const WindowLightingSchema = z
  .object({
    target: SemanticLightingIdSchema,
    presenceMode: z.enum(['room', 'home', 'always']).default('home'),
    brightness: z.number().int().min(1).max(100).default(55),
    maxSunElevation: z.number().min(-18).max(30).default(0),
    twilight: WindowTwilightSchema.optional(),
    seasonal: WindowSeasonSchema.optional(),
  })
  .strict();
export type WindowLighting = z.infer<typeof WindowLightingSchema>;

const brightnessStep = 5;

/**
 * The window's own brightness for a sun elevation, using the season's levels
 * when `at` falls inside it. Between the two twilight elevations it moves in
 * steps, so a slowly sinking sun causes few writes.
 */
export function windowBrightnessAt(
  settings: Pick<WindowLighting, 'brightness' | 'twilight' | 'seasonal'>,
  sunElevation: number | undefined,
  at?: number,
): number {
  const season =
    at !== undefined && settings.seasonal && seasonActive(settings.seasonal, at)
      ? settings.seasonal
      : undefined;
  const dark = season?.brightness ?? settings.brightness;
  const twilight = season?.twilight ?? settings.twilight;
  if (!twilight || sunElevation === undefined) return dark;
  if (sunElevation >= twilight.brightElevation) return twilight.brightness;
  if (sunElevation <= twilight.darkElevation) return dark;
  const light =
    (sunElevation - twilight.darkElevation) /
    (twilight.brightElevation - twilight.darkElevation);
  const level = dark + light * (twilight.brightness - dark);
  const stepped = Math.round(level / brightnessStep) * brightnessStep;
  return Math.max(
    Math.min(dark, twilight.brightness),
    Math.min(Math.max(dark, twilight.brightness), stepped),
  );
}

const monthDay = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Stockholm',
  month: '2-digit',
  day: '2-digit',
});

/** Whether the Europe/Stockholm calendar date of `at` falls inside the season. */
export function seasonActive(
  season: Pick<WindowSeason, 'from' | 'to'>,
  at: number,
): boolean {
  const parts = monthDay.formatToParts(at);
  const part = (type: 'month' | 'day') =>
    parts.find((entry) => entry.type === type)!.value;
  const today = `${part('month')}-${part('day')}`;
  return season.from <= season.to
    ? today >= season.from && today <= season.to
    : today >= season.from || today <= season.to;
}
