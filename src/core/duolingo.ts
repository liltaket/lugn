/**
 * The Duolingo reminder: an optional add-on that notices when today's lesson
 * has not been done and, now and then in the evening, lets Duo look in on the
 * Hub (and, later in the evening, tints one lamp red for a moment).
 *
 * Nothing here does I/O: the configuration, reading the lesson status, the
 * gate that decides whether a reminder may be shown now, and the words. The
 * service that runs it is src/application/duolingo-reminder.ts. See
 * docs/DUOLINGO.md.
 */
import { z } from 'zod';
import type { HubRule } from './hub-rules.js';
import type { HomePresence, Presence } from './schemas.js';

const TimeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');

/** Duolingo usernames: letters, digits, dot, dash and underscore. */
const UsernameSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

export const DuolingoConfigSchema = z
  .object({
    /** false keeps the section written down without running anything. */
    enabled: z.boolean().default(true),
    /** Where "today's lesson is done" is read from. */
    source: z.discriminatedUnion('type', [
      /** Duolingo's public profile (unofficial; no login, no token). */
      z
        .object({ type: z.literal('duolingo'), username: UsernameSchema })
        .strict(),
      /**
       * A Home Assistant entity from an existing Duolingo integration that is
       * on while today's lesson is done (a "streak extended today" binary
       * sensor, or any on/off helper).
       */
      z
        .object({
          type: z.literal('homeAssistant'),
          entityId: z.string().regex(/^[a-z_]+\.[a-z0-9_]+$/),
        })
        .strict(),
    ]),
    /** How often the Duolingo profile is read in the evening. */
    pollMinutes: z.number().int().min(2).max(60).default(5),
    /**
     * The evening the reminders may be shown in (Europe/Stockholm). Outside
     * it, the quiet hours, nothing is shown and Duolingo is not asked.
     */
    window: z
      .object({
        from: TimeOfDaySchema.default('18:00'),
        until: TimeOfDaySchema.default('22:30'),
      })
      .strict()
      .refine(
        (value) => minutesOf(value.from) < minutesOf(value.until),
        'window.from must be before window.until on the same day',
      )
      .default({ from: '18:00', until: '22:30' }),
    /** A reminder is offered this often while the lesson is not done. */
    everyMinutes: z.number().int().min(10).max(240).default(45),
    /** How long one reminder stays on the Hub before it goes back. */
    showMinutes: z.number().int().min(1).max(15).default(3),
    /** Scenes during which Duo keeps quiet (a film, the lights off). */
    pauseDuringScenes: z
      .array(z.string().min(1).max(128))
      .max(16)
      .default(['scene.all_off', 'scene.movie_light']),
    hub: z
      .object({
        /** false: no Hub rule of Lugn's own; the lighting still runs. */
        enabled: z.boolean().default(true),
        priority: z.number().int().min(-100).max(100).default(0),
        hubs: z
          .object({
            id: z.string().min(1).max(64).optional(),
            role: z.enum(['bed', 'desk']).optional(),
          })
          .strict()
          .refine(
            (value) => value.id !== undefined || value.role !== undefined,
            'hubs needs id or role',
          )
          .optional(),
        /** Not taken over while someone has touched the Hub this recently. */
        idleSeconds: z.number().int().min(0).max(3600).default(60),
      })
      .strict()
      .default({ enabled: true, priority: 0, idleSeconds: 60 }),
    /** A short red tint on one lamp that is already on; optional. */
    lighting: z
      .object({
        target: z.string().min(1),
        rgb: z
          .tuple([
            z.number().int().min(0).max(255),
            z.number().int().min(0).max(255),
            z.number().int().min(0).max(255),
          ])
          .default([255, 40, 24]),
        /** Brightness while tinted; without it the lamp keeps its own. */
        brightness: z.number().int().min(1).max(100).optional(),
        seconds: z.number().int().min(5).max(120).default(20),
        /** The first stage of the evening (1–4) that tints the lamp. */
        fromStage: z.number().int().min(1).max(4).default(2),
      })
      .strict()
      .optional(),
  })
  .strict();
export type DuolingoConfig = z.output<typeof DuolingoConfigSchema>;

/** Whether today's lesson is done, as far as Lugn can tell. */
export type LessonStatus = 'done' | 'pending' | 'unknown';

export type LessonReading = {
  status: LessonStatus;
  /** The current streak in days, when the source tells. */
  streak: number | null;
  /** Why the status is unknown (a failed request, an unavailable entity). */
  error?: string;
};

// ── Reading the status ──────────────────────────────────────────────────

const ProfileSchema = z.object({
  users: z.array(
    z
      .object({
        streak: z.number().int().nonnegative().optional(),
        streakData: z
          .object({
            currentStreak: z
              .object({
                length: z.number().int().nonnegative(),
                endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
              })
              .nullable()
              .optional(),
          })
          .nullable()
          .optional(),
      })
      .passthrough(),
  ),
});

/**
 * Reads Duolingo's public profile answer
 * (`/2017-06-30/users?username=…&fields=users{streak,streakData}`). The
 * current streak ends today once today's lesson is done; it ends yesterday
 * (or there is none) until then. Anything else is unknown, never "pending".
 */
export function readDuolingoProfile(
  body: unknown,
  today: string,
): LessonReading {
  const parsed = ProfileSchema.safeParse(body);
  if (!parsed.success)
    return { status: 'unknown', streak: null, error: 'unexpected_answer' };
  const [user] = parsed.data.users;
  if (!user)
    return { status: 'unknown', streak: null, error: 'user_not_found' };
  if (user.streakData === undefined)
    return { status: 'unknown', streak: null, error: 'streak_not_public' };
  const current = user.streakData?.currentStreak ?? null;
  if (!current) return { status: 'pending', streak: 0 };
  if (current.endDate === today)
    return { status: 'done', streak: current.length };
  // A streak that ends after today means the clocks disagree: do not guess.
  if (current.endDate > today)
    return { status: 'unknown', streak: current.length, error: 'date_ahead' };
  return { status: 'pending', streak: current.length };
}

const DONE_STATES = new Set(['on', 'true', 'yes', 'done', 'completed']);
const PENDING_STATES = new Set(['off', 'false', 'no', 'pending']);

/** A Home Assistant state: on means done, off means not yet, else unknown. */
export function readLessonEntityState(state: unknown): LessonReading {
  const value = typeof state === 'string' ? state.trim().toLowerCase() : '';
  if (DONE_STATES.has(value)) return { status: 'done', streak: null };
  if (PENDING_STATES.has(value)) return { status: 'pending', streak: null };
  return {
    status: 'unknown',
    streak: null,
    error: value === '' ? 'no_state' : `entity_${value}`,
  };
}

// ── The evening ─────────────────────────────────────────────────────────

function minutesOf(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

export const STAGES = [1, 2, 3, 4] as const;
export type ReminderStage = (typeof STAGES)[number];

/** Whether these Stockholm wall-clock minutes are in the reminder window. */
export function inReminderWindow(
  minutes: number,
  window: DuolingoConfig['window'],
): boolean {
  return minutes >= minutesOf(window.from) && minutes < minutesOf(window.until);
}

/**
 * How far into the evening it is: the window in four equal parts, from a
 * friendly first word (1) to the last chance (4).
 */
export function reminderStage(
  minutes: number,
  window: DuolingoConfig['window'],
): ReminderStage {
  const from = minutesOf(window.from);
  const until = minutesOf(window.until);
  const share = (minutes - from) / (until - from);
  const stage = Math.floor(Math.min(Math.max(share, 0), 0.999) * 4) + 1;
  return stage as ReminderStage;
}

// ── May Duo be shown now? ───────────────────────────────────────────────

/**
 * Why no reminder is shown, or `ready` when one may be. The order is the order
 * of the checks, so the reason names the first thing that stands in the way.
 */
export type ReminderGateState =
  | 'off'
  | 'outside'
  | 'unknown'
  | 'done'
  | 'dismissed'
  | 'snoozed'
  | 'away'
  | 'room'
  | 'watching'
  | 'scene'
  | 'ready';

export type ReminderGateInput = {
  /** The add-on's switch (the Hub settings page). */
  enabled: boolean;
  status: LessonStatus;
  /** Stockholm wall-clock minutes after midnight. */
  minutes: number;
  window: DuolingoConfig['window'];
  dismissedToday: boolean;
  snoozed: boolean;
  home: HomePresence;
  room: Presence;
  /** A film, a video or a game in full screen; null when nothing reports. */
  watching: boolean | null;
  scene: string | null;
  pauseDuringScenes: readonly string[];
};

/**
 * Quiet unless everything is known to allow it: an unknown lesson status, an
 * unknown room or an unknown home never lead to a reminder.
 */
export function reminderGate(input: ReminderGateInput): ReminderGateState {
  if (!input.enabled) return 'off';
  if (!inReminderWindow(input.minutes, input.window)) return 'outside';
  if (input.status === 'unknown') return 'unknown';
  if (input.status === 'done') return 'done';
  if (input.dismissedToday) return 'dismissed';
  if (input.snoozed) return 'snoozed';
  if (input.home === 'away') return 'away';
  // Unknown presence is not empty, but it is not a person to remind either.
  if (input.room !== 'occupied') return 'room';
  if (input.watching === true) return 'watching';
  if (input.scene !== null && input.pauseDuringScenes.includes(input.scene))
    return 'scene';
  return 'ready';
}

// ── Words ───────────────────────────────────────────────────────────────

export type DuoCopy = { title: string; message: string };

/**
 * Duo's lines, one list per stage. `{streak}` is the streak in days; a line
 * that needs it is left out when the streak is not known.
 */
export const DUO_LINES: Record<
  ReminderStage,
  { title: string; lines: readonly string[] }
> = {
  1: {
    title: 'Hej, det är Duo',
    lines: [
      'En liten lektion innan kvällen tar fart?',
      'Dagens lektion väntar. Jag med. Tålmodigt.',
      'Fem minuter, sedan lämnar jag dig ifred.',
      'Din svit på {streak} dagar vill gärna bli en till.',
    ],
  },
  2: {
    title: 'Duo undrar lite',
    lines: [
      'Jag ser att du hinner titta på den här skärmen.',
      'Fem minuter. Kortare än att välja en film.',
      'Din svit på {streak} dagar börjar se orolig ut.',
      'Jag säger inget. Jag bara står här.',
    ],
  },
  3: {
    title: 'Duo är besviken',
    lines: [
      'Jag är inte arg. Bara lite besviken.',
      'Jag har skrivit ner mina känslor. Listan är lång.',
      '{streak} dagar i rad. Än så länge.',
      'Jag har övat på min ledsna min. Vill du se?',
    ],
  },
  4: {
    title: 'Sista chansen ikväll',
    lines: [
      'Din svit på {streak} dagar håller andan.',
      'Jag sitter här i mörkret och väntar.',
      'Gör lektionen nu, så låtsas vi att det här aldrig hände.',
      'Midnatt kommer. Jag med, om det behövs.',
    ],
  },
};

/**
 * One line for this stage. `turn` picks among them so the reminders of one
 * evening do not repeat; the same turn always gives the same line.
 */
export function duoCopy(
  stage: ReminderStage,
  turn: number,
  streak: number | null,
): DuoCopy {
  const { title, lines } = DUO_LINES[stage];
  const known = streak !== null && streak > 0;
  const usable = lines.filter((line) => known || !line.includes('{streak}'));
  const line = usable[Math.abs(Math.trunc(turn)) % usable.length]!;
  return {
    title,
    message: line.replace('{streak}', known ? String(streak) : ''),
  };
}

// ── The Hub ─────────────────────────────────────────────────────────────

export const DUOLINGO_HUB_RULE_ID = 'duolingo';

/**
 * The Hub rule the add-on brings when no configured rule already reads the
 * `duolingo` fact: while a reminder is on, the greeting page shows Duo. It
 * only takes the Hub over from a resting page nobody has just touched; a
 * missed chance leaves Duo one swipe away instead.
 */
export function duolingoHubRule(config: DuolingoConfig): HubRule {
  return {
    id: DUOLINGO_HUB_RULE_ID,
    description: 'Duolingo: Duo looks in while the lesson is not done',
    enabled: true,
    priority: config.hub.priority,
    ...(config.hub.hubs ? { hubs: config.hub.hubs } : {}),
    when: { duolingo: 'nudge' },
    then: {
      scene: 'duo',
      focus: {
        page: 'halsning',
        returnTo: 'home',
        fromPages: ['home', 'clock', 'foto'],
        idleSeconds: config.hub.idleSeconds,
      },
    },
    holdMinutes: 0,
  };
}
