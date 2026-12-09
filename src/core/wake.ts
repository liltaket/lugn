import { z } from 'zod';
import { SemanticLightingIdSchema } from './schemas.js';

/**
 * Wake settings: the recurring alarm plus what a morning does. Owned by the
 * bedtime controller and stored in the routine sidecar; every Hub and the web
 * panel edit the same document. See docs/BEDTIME.md.
 */
const Time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const CivilDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const WakeSettingsSchema = z
  .object({
    /** Recurring alarm. `days[0]` is Monday; null means no alarm that day. */
    schedule: z
      .object({
        enabled: z.boolean(),
        days: z.array(Time.nullable()).length(7),
      })
      .strict(),
    /** `auto` runs the light; `button` only offers God morgon for an hour. */
    mode: z.enum(['auto', 'button']),
    light: z
      .object({
        /** Null uses the configured evening lights (Mysljus). */
        targets: z
          .array(SemanticLightingIdSchema)
          .min(1)
          .max(32)
          .refine((v) => new Set(v).size === v.length)
          .nullable(),
        brightness: z.number().int().min(1).max(100),
        colorTemperature: z.number().int().min(2000).max(6500),
        sunriseMinutes: z.number().int().min(0).max(60),
        /** `reach`: full light at the wake time. `start`: the fade starts then. */
        timing: z.enum(['reach', 'start']),
      })
      .strict(),
    music: z
      .object({
        enabled: z.boolean(),
        /** `sunrise`: when the light starts. `wake`: at the wake time plus offset. */
        at: z.enum(['sunrise', 'wake']),
        offsetMinutes: z.number().int().min(0).max(30),
        /** Null keeps the player's volume. */
        volume: z.number().min(0.02).max(1).nullable(),
      })
      .strict(),
    rules: z
      .object({
        /** Require room presence at the start; home/away always applies. */
        requireOccupied: z.boolean(),
        /** A start delayed by a restart or a stall still runs this many minutes late. */
        graceMinutes: z.number().int().min(0).max(30),
      })
      .strict(),
    /** After the wake time the room goes back to Dynamisk; older saves default to on. */
    after: z
      .object({
        enabled: z.boolean(),
        /** Minutes after the wake time (or the end of the light and music, if later). */
        minutes: z.number().int().min(0).max(120),
      })
      .strict()
      .default({ enabled: true, minutes: 30 }),
    night: z.object({ fadeMinutes: z.number().int().min(0).max(60) }).strict(),
    /** Stockholm dates whose scheduled alarm is skipped or replaced by a one-off. */
    skipDates: z.array(CivilDate).max(14),
  })
  .strict();
export type WakeSettings = z.infer<typeof WakeSettingsSchema>;

/** The scene a morning hands the room back to. */
export const WAKE_RETURN_SCENE_ID = 'scene.dynamic';

/** Recommended defaults: no schedule until chosen, light full at the wake time. */
export const defaultWakeSettings: WakeSettings = {
  schedule: {
    enabled: false,
    days: [null, null, null, null, null, null, null],
  },
  mode: 'auto',
  light: {
    targets: null,
    brightness: 40,
    colorTemperature: 3000,
    sunriseMinutes: 20,
    timing: 'reach',
  },
  music: { enabled: false, at: 'wake', offsetMinutes: 0, volume: null },
  rules: { requireOccupied: true, graceMinutes: 10 },
  after: { enabled: true, minutes: 30 },
  night: { fadeMinutes: 15 },
  skipDates: [],
};

const stockholm = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function parts(at: number): Record<string, number> {
  const result: Record<string, number> = {};
  for (const p of stockholm.formatToParts(at))
    if (p.type !== 'literal') result[p.type] = Number(p.value);
  return result;
}
/** The Stockholm civil date of an instant, as YYYY-MM-DD. */
export function stockholmDate(at: number): string {
  const p = parts(at);
  return `${p['year']}-${String(p['month']).padStart(2, '0')}-${String(p['day']).padStart(2, '0')}`;
}
/** First instant of a Stockholm civil time; undefined inside a DST gap. */
export function stockholmInstant(
  date: { year: number; month: number; day: number },
  time: string,
): number | undefined {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const civil = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  return [civil - 7_200_000, civil - 3_600_000].find((at) => {
    const local = parts(at);
    return (
      local['year'] === date.year &&
      local['month'] === date.month &&
      local['day'] === date.day &&
      local['hour'] === hour &&
      local['minute'] === minute
    );
  });
}

export type ScheduledWake = {
  /** When the routine starts (the light fade begins). */
  at: number;
  /** The chosen wake time as an instant. */
  wakeAt: number;
  time: string;
  date: string;
};

/** Lead time between the routine start and the wake time. */
export function wakeLeadMs(settings: WakeSettings): number {
  return settings.mode === 'auto' && settings.light.timing === 'reach'
    ? settings.light.sunriseMinutes * 60_000
    : 0;
}

/** Next scheduled wake whose start is strictly after `after`, honoring skipped dates. */
export function nextScheduledWake(
  settings: WakeSettings,
  after: number,
): ScheduledWake | null {
  if (!settings.schedule.enabled) return null;
  const lead = wakeLeadMs(settings);
  const p = parts(after);
  for (let offset = 0; offset < 9; offset++) {
    const day = new Date(
      Date.UTC(p['year']!, p['month']! - 1, p['day']! + offset),
    );
    const time = settings.schedule.days[(day.getUTCDay() + 6) % 7];
    if (!time) continue;
    const civil = {
      year: day.getUTCFullYear(),
      month: day.getUTCMonth() + 1,
      day: day.getUTCDate(),
    };
    const wakeAt = stockholmInstant(civil, time);
    if (wakeAt === undefined) continue;
    const date = stockholmDate(wakeAt);
    if (settings.skipDates.includes(date)) continue;
    if (wakeAt - lead > after) return { at: wakeAt - lead, wakeAt, time, date };
  }
  return null;
}
