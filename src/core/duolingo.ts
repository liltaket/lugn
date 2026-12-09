/**
 * The Duolingo reminder: an optional add-on that notices when today's lesson
 * has not been done and, now and then in the evening, lets Duo peek in over
 * whatever the Hub shows (and, later in the evening, tints one lamp red for a
 * moment).
 *
 * Nothing here does I/O: the configuration, reading the lesson status, the
 * gate that decides whether a reminder may be shown now, and the words. The
 * service that runs it is src/application/duolingo-reminder.ts. See
 * docs/DUOLINGO.md.
 */
import { z } from 'zod';
import type { HomePresence, Presence } from './schemas.js';

const TimeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
/** The end of the evening may be midnight itself. */
const UntilSchema = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'HH:MM or 24:00');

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
        until: UntilSchema.default('24:00'),
      })
      .strict()
      .refine(
        (value) => minutesOf(value.from) < minutesOf(value.until),
        'window.from must be before window.until on the same day',
      )
      .default({ from: '18:00', until: '24:00' }),
    /**
     * When Duo's mood turns: stage 1 (friendly) starts with the window, then
     * wondering (2), disappointed (3), angry (4) and furious (5). Without it
     * the window is split as 18:00–24:00 is by default: 20:00, 21:30, 22:45
     * and 23:30.
     */
    stages: z
      .object({
        wondering: TimeOfDaySchema,
        disappointed: TimeOfDaySchema,
        angry: TimeOfDaySchema,
        furious: TimeOfDaySchema,
      })
      .strict()
      .optional(),
    /**
     * How often Duo looks in, in the first three stages. Angry Duo comes
     * twice as often and furious Duo four times as often (never more than
     * every five minutes), and each new stage is shown when it starts.
     */
    everyMinutes: z.number().int().min(10).max(240).default(40),
    /** Scenes during which Duo keeps quiet (a film, the lights off). */
    pauseDuringScenes: z
      .array(z.string().min(1).max(128))
      .max(16)
      .default(['scene.all_off', 'scene.movie_light']),
    hub: z
      .object({
        /** false: Duo never looks in on a Hub; the lamp still runs. */
        enabled: z.boolean().default(true),
        /** The Hubs (ids from display.hubs) Duo looks in on; all without it. */
        hubs: z.array(z.string().min(1).max(64)).min(1).max(8).optional(),
        /** How long Duo stays over the page before he slips away again. */
        peekSeconds: z.number().int().min(5).max(60).default(20),
      })
      .strict()
      .default({ enabled: true, peekSeconds: 20 }),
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
        /** The first stage of the evening (1–5) that tints the lamp. */
        fromStage: z.number().int().min(1).max(5).default(2),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((config, context) => {
    if (!config.stages) return;
    const { from, until } = config.window;
    const times = [
      from,
      config.stages.wondering,
      config.stages.disappointed,
      config.stages.angry,
      config.stages.furious,
      until,
    ].map(minutesOf);
    if (times.some((time, index) => index > 0 && time <= times[index - 1]!))
      context.addIssue({
        code: 'custom',
        path: ['stages'],
        message:
          'stages must follow each other inside the window: from < wondering < disappointed < angry < furious < until',
      });
  });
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

export const STAGES = [1, 2, 3, 4, 5] as const;
export type ReminderStage = (typeof STAGES)[number];

/** Whether these Stockholm wall-clock minutes are in the reminder window. */
export function inReminderWindow(
  minutes: number,
  window: DuolingoConfig['window'],
): boolean {
  return minutes >= minutesOf(window.from) && minutes < minutesOf(window.until);
}

/** Where 20:00, 21:30, 22:45 and 23:30 fall in an 18:00–24:00 evening. */
const DEFAULT_STAGE_SHARES = [1 / 3, 7 / 12, 19 / 24, 11 / 12];

/** The minute each stage starts, stage 1 first (the window's start). */
export function stageStarts(
  config: Pick<DuolingoConfig, 'window' | 'stages'>,
): number[] {
  const from = minutesOf(config.window.from);
  const { stages } = config;
  if (stages)
    return [
      from,
      ...[
        stages.wondering,
        stages.disappointed,
        stages.angry,
        stages.furious,
      ].map(minutesOf),
    ];
  const span = minutesOf(config.window.until) - from;
  return [
    from,
    ...DEFAULT_STAGE_SHARES.map((share) => from + Math.round(span * share)),
  ];
}

/**
 * How far into the evening it is, from a friendly first word (1) to furious
 * Duo at the very end (5).
 */
export function reminderStage(
  minutes: number,
  config: Pick<DuolingoConfig, 'window' | 'stages'>,
): ReminderStage {
  const started = stageStarts(config).filter((start) => minutes >= start);
  return Math.max(1, started.length) as ReminderStage;
}

/** How long Duo waits before he looks in again at this stage. */
export function peekIntervalMinutes(
  stage: ReminderStage,
  everyMinutes: number,
): number {
  const share = stage === 5 ? 0.25 : stage === 4 ? 0.5 : 1;
  return Math.max(5, Math.round(everyMinutes * share));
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
      'Hej! Bara jag. Med en liten lektion.',
      'Perfekt kväll för lite plugg, tycker jag.',
      'Jag har värmt upp. Har du?',
      'En lektion om dagen håller ugglan borta.',
    ],
  },
  2: {
    title: 'Duo undrar lite',
    lines: [
      'Jag ser att du hinner titta på den här skärmen.',
      'Fem minuter. Kortare än att välja en film.',
      'Din svit på {streak} dagar börjar se orolig ut.',
      'Jag säger inget. Jag bara står här.',
      'Har du glömt mig? Jag har inte glömt dig.',
      'Du har tid för allt annat, märker jag.',
      'Det här är min andra titt. Jag räknar.',
      'Jag hade hoppats slippa komma tillbaka.',
    ],
  },
  3: {
    title: 'Duo är besviken',
    lines: [
      'Jag är inte arg. Bara lite besviken.',
      'Jag har skrivit ner mina känslor. Listan är lång.',
      '{streak} dagar i rad. Än så länge.',
      'Jag har övat på min ledsna min. Vill du se?',
      'Jag trodde att vi hade något, du och jag.',
      'Andra ugglor har elever som gör sina lektioner.',
      'Jag sitter och tittar på din svit. Den darrar.',
      'Jag gråter inte. Det regnar. Inomhus.',
    ],
  },
  4: {
    title: 'Duo är arg',
    lines: [
      'Jag vet att du är hemma. Lampan skvallrar.',
      'Det vore synd om något hände din svit på {streak} dagar.',
      'Jag blinkar inte längre. Har du märkt det?',
      'Fint rum du har. Synd om det blev rött.',
      'Jag räknar till tio. Långsamt. På ett annat språk.',
      'Gör lektionen. Jag ber inte igen. Jo, om en stund.',
      'Jag har kartlagt dina vanor. Det här är en av dem.',
      'Lugn lyssnar på mig nu. Tänk på det.',
      'Jag var inte arg förut. Nu är jag det.',
      'Varje gång du ignorerar mig tappar jag en fjäder.',
    ],
  },
  5: {
    title: 'Duo ser dig',
    lines: [
      'Jag står bakom dig. Vänd dig inte om. Gör lektionen.',
      'Klockan tickar. Jag med.',
      'Vid midnatt tar jag din svit. Och kanske din kudde.',
      'Jag vet var du bor. Jag bor här också.',
      'Fem minuters lektion, eller en evighet med mig. Välj.',
      'Mitt tålamod är slut. Det finns ingen knapp för mer.',
      'Din svit på {streak} dagar har ett sista önskemål.',
      'Lamporna lyder mig nu.',
      'Jag sover inte. Det gör inte du heller, förrän lektionen är gjord.',
      'Jag har sett dig scrolla. Jag glömmer inte.',
      'Somnar du nu ses vi i drömmen.',
      'Det här är ingen påminnelse. Det är en varning.',
    ],
  },
};

/**
 * A line for this stage, drawn at random among those not yet `used` this
 * evening (all of them again once every line has been shown). `line` is the
 * line as written, for `used`.
 */
export function pickDuoLine(
  stage: ReminderStage,
  streak: number | null,
  random: () => number,
  used: ReadonlySet<string> = new Set(),
): DuoCopy & { line: string } {
  const { title, lines } = DUO_LINES[stage];
  const known = streak !== null && streak > 0;
  const usable = lines.filter((line) => known || !line.includes('{streak}'));
  const fresh = usable.filter((line) => !used.has(line));
  const pool = fresh.length > 0 ? fresh : usable;
  const index = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  const line = pool[Math.max(0, index)]!;
  return {
    title,
    message: line.replace('{streak}', known ? String(streak) : ''),
    line,
  };
}
