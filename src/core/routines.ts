import { z } from 'zod';
import { SemanticLightingIdSchema, SemanticMusicIdSchema } from './schemas.js';
import {
  civilDay,
  stockholmInstant,
  stockholmParts,
} from './stockholm-time.js';
import { WakeSettingsSchema, type WakeSettings } from './wake.js';
import { StatusError } from './status-error.js';

export class RoutineError extends StatusError {}

export const MAX_ROUTINES = 50;
export const MAX_ROUTINE_STEPS = 32;
export const MAX_ROUTINE_DURATION_MS = 6 * 60 * 60_000;
/** Most bedtime retry receipts kept in the document. */
export const MAX_BEDTIME_RECEIPTS = 1024;
/**
 * How long a committed bedtime request id stays protected against a retry
 * restarting its night or morning. Older receipts are pruned to make room.
 */
export const BEDTIME_RECEIPT_RETENTION_MS = 24 * 60 * 60_000;
const Id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const Duration = z
  .number()
  .int()
  .min(0)
  .max(60 * 60_000);
export const RoutineStepSchema = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('scene'), sceneId: z.string().min(1).max(100) })
    .strict(),
  z
    .object({
      type: z.literal('light'),
      targets: z
        .array(SemanticLightingIdSchema)
        .min(1)
        .max(32)
        .refine((v) => new Set(v).size === v.length),
      brightness: z.number().int().min(0).max(100),
      durationMs: Duration,
      colorTemperature: z.number().int().min(1000).max(10000).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('volume'),
      target: SemanticMusicIdSchema,
      volume: z.number().min(0).max(1),
      durationMs: z
        .number()
        .int()
        .min(0)
        .max(120_000)
        .refine((v) => v === 0 || v >= 1_000),
    })
    .strict(),
  z
    .object({
      type: z.literal('playback'),
      target: SemanticMusicIdSchema,
      state: z.enum(['playing', 'paused']),
    })
    .strict(),
  z
    .object({
      type: z.literal('source'),
      target: SemanticMusicIdSchema,
      source: z.string().trim().min(1).max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal('preset'),
      target: SemanticMusicIdSchema,
      preset: z.enum(['spotify_dj', 'optical']),
    })
    .strict(),
  z.object({ type: z.literal('delay'), durationMs: Duration }).strict(),
  z
    .object({
      type: z.literal('condition'),
      condition: z.enum(['occupied', 'home', 'music_idle']),
      target: SemanticMusicIdSchema.optional(),
    })
    .strict()
    .refine((v) => v.condition !== 'music_idle' || v.target !== undefined),
]);
export type RoutineStep = z.infer<typeof RoutineStepSchema>;
export const RoutineDefinitionSchema = z
  .object({
    id: Id,
    name: z.string().trim().min(1).max(80),
    kind: z.enum(['good_night', 'good_morning', 'custom']),
    enabled: z.boolean(),
    schedule: z
      .object({
        time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
        weekdays: z
          .array(z.number().int().min(1).max(7))
          .min(1)
          .max(7)
          .refine((v) => new Set(v).size === v.length),
      })
      .strict()
      .nullable(),
    steps: z.array(RoutineStepSchema).min(1).max(MAX_ROUTINE_STEPS),
    bedtime: z
      .object({
        owner: z.literal('bedtime'),
        role: z.enum(['night', 'morning']),
        plan: z
          .object({
            at: z.number().int().positive(),
            time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
            mode: z.enum(['auto', 'button']),
            music: z.boolean(),
            /** The wake time as an instant; `at` is earlier when light reaches full at it. */
            wakeAt: z.number().int().positive().optional(),
            /** `once` comes from Godnatt; `schedule` from the recurring alarm. */
            source: z.enum(['once', 'schedule']).optional(),
            // Last: consumption appends it, and comparisons use serialized order.
            consumedAt: z.number().int().nonnegative().optional(),
          })
          .strict()
          .nullable(),
        /** Scheduled presence gate while running: `home` only cancels when away. */
        gate: z.enum(['occupied', 'home']).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.steps.reduce(
        (sum, s) => sum + ('durationMs' in s ? s.durationMs : 0),
        0,
      ) <= MAX_ROUTINE_DURATION_MS,
    'Routine exceeds six hours',
  );
export type RoutineDefinition = z.infer<typeof RoutineDefinitionSchema>;
export const RoutineDocumentSchema = z
  .object({
    version: z.literal(1),
    generation: z.uuid(),
    bedtimeReceipts: z
      .array(
        z
          .object({
            requestId: z.string().min(1).max(128),
            fingerprint: z.string().max(2048),
            /** Commit time; receipts from before it was recorded count as expired. */
            at: z.number().int().nonnegative().optional(),
          })
          .strict(),
      )
      .max(MAX_BEDTIME_RECEIPTS)
      .optional(),
    wake: WakeSettingsSchema.optional(),
    definitions: z
      .array(RoutineDefinitionSchema)
      .max(MAX_ROUTINES)
      .refine((v) => new Set(v.map((d) => d.id)).size === v.length),
  })
  .strict();
export type RoutineDocument = z.infer<typeof RoutineDocumentSchema>;
export type RoutineRun = {
  id: string;
  routineId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  stepIndex: number;
  startedAt: number;
  updatedAt: number;
  reason: string | null;
  warnings?: string[];
};
export type RoutineOccurrence = { routineId: string; at: number };
export type BedtimeProjection = {
  nightRoutineId: string;
  morningRoutineId: string;
  nightAvailable: boolean;
  morningAvailable: boolean;
  musicAvailable: boolean;
  plan: NonNullable<NonNullable<RoutineDefinition['bedtime']>['plan']> | null;
  ready: { until: number; music: boolean } | null;
  skippedTargets: string[];
  /** Effective wake settings, saved or default. */
  settings: WakeSettings;
  /** Configured evening lights, used when settings name no targets. */
  defaultTargets: string[];
  /** Lighting targets a wake may use. */
  lightChoices: string[];
  /** The next scheduled alarm after the current plan, when the schedule is on. */
  upcoming: { at: number; wakeAt: number; time: string; date: string } | null;
  /** Outcome of the latest morning run in this process. */
  lastWake: {
    startedAt: number;
    status: RoutineRun['status'];
    reason: string | null;
    warnings: string[];
  } | null;
};
export type RoutineSnapshot = RoutineDocument & {
  runs: RoutineRun[];
  next: RoutineOccurrence[];
  bedtime?: BedtimeProjection;
};
export const RoutineActionSchema = z
  .object({
    id: Id,
    action: z.enum(['start', 'cancel', 'snooze', 'skip']),
    requestId: z.string().min(1).max(128).optional(),
    minutes: z.number().int().min(1).max(120).optional(),
  })
  .strict();
export type RoutineAction = z.infer<typeof RoutineActionSchema>;

/** Gaps are skipped; folds run once, at their first instant. Strictly future. */
export function nextRoutineOccurrence(
  definition: RoutineDefinition,
  after: number,
): RoutineOccurrence | null {
  if (!definition.enabled) return null;
  if (definition.bedtime) {
    const plan = definition.bedtime.plan;
    return plan && plan.consumedAt === undefined && plan.at > after
      ? { routineId: definition.id, at: plan.at }
      : null;
  }
  if (!definition.schedule) return null;
  const today = stockholmParts(after);
  for (let offset = 0; offset < 16; offset++) {
    const day = civilDay(today, offset);
    if (!definition.schedule.weekdays.includes(day.weekday || 7)) continue;
    const at = stockholmInstant(day, definition.schedule.time);
    if (at !== undefined && at > after) return { routineId: definition.id, at };
  }
  return null;
}

export function previewRoutine(input: unknown): {
  timeline: { atMs: number; label: string }[];
  durationMs: number;
  warnings: string[];
} {
  const definition = RoutineDefinitionSchema.parse(input);
  let durationMs = 0;
  const timeline = definition.steps.map((step) => {
    const atMs = durationMs;
    if ('durationMs' in step) durationMs += step.durationMs;
    const label =
      step.type === 'scene'
        ? `Scene: ${step.sceneId}`
        : step.type === 'light'
          ? `Light: ${step.targets.join(', ')} → ${step.brightness}%`
          : step.type === 'volume'
            ? `Volume: ${step.target} → ${Math.round(step.volume * 100)}%`
            : step.type === 'delay'
              ? 'Wait'
              : step.type === 'condition'
                ? `Require ${step.condition}`
                : step.type === 'playback'
                  ? `${step.target}: ${step.state}`
                  : step.type === 'source'
                    ? `${step.target}: ${step.source}`
                    : `${step.target}: ${step.preset}`;
    return { atMs, label };
  });
  return {
    timeline,
    durationMs,
    warnings: [
      ...(!definition.enabled
        ? ['Routine is disabled; enable it explicitly before starting.']
        : []),
      ...(definition.schedule
        ? [
            'Europe/Stockholm: missing DST times are skipped; repeated times run once.',
          ]
        : []),
      'Preview shows requested timing, not device confirmation. Policy and availability are rechecked during execution.',
    ],
  };
}

/** Supply configured semantic targets. Templates never enable scheduling or jump to a bright scene. */
export function createRoutineTemplates(
  options: { lightTargets?: string[]; musicTarget?: string } = {},
): RoutineDefinition[] {
  const lights = options.lightTargets ?? [];
  const music = options.musicTarget;
  return [
    {
      id: 'good-night',
      name: 'God natt',
      kind: 'good_night',
      enabled: false,
      schedule: null,
      steps: [
        ...(lights.length
          ? [
              {
                type: 'light' as const,
                targets: lights,
                brightness: 0,
                durationMs: 15 * 60_000,
              },
            ]
          : [{ type: 'delay' as const, durationMs: 0 }]),
        ...(music
          ? [
              {
                type: 'volume' as const,
                target: music,
                volume: 0,
                durationMs: 120_000,
              },
              {
                type: 'playback' as const,
                target: music,
                state: 'paused' as const,
              },
            ]
          : []),
      ],
    },
    {
      id: 'good-morning',
      name: 'God morgon',
      kind: 'good_morning',
      enabled: false,
      schedule: null,
      steps: [
        { type: 'condition', condition: 'home' },
        { type: 'condition', condition: 'occupied' },
        ...(lights.length
          ? [
              {
                type: 'light' as const,
                targets: lights,
                brightness: 40,
                durationMs: 20 * 60_000,
              },
            ]
          : [{ type: 'delay' as const, durationMs: 0 }]),
      ],
    },
  ].map((definition) => RoutineDefinitionSchema.parse(definition));
}

/** Coming morning before 06:00, otherwise the next civil date. Gaps reject; folds use the first instant. */
export function tomorrowStockholm(time: string, now: number): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new RoutineError(400, 'bedtime_time_invalid');
  const p = stockholmParts(now);
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const comingMorning =
    p.hour < 6 && hour * 60 + minute > p.hour * 60 + p.minute;
  const at = stockholmInstant(civilDay(p, comingMorning ? 0 : 1), time);
  if (at === undefined || at <= now)
    throw new RoutineError(400, 'bedtime_time_missing');
  return at;
}
