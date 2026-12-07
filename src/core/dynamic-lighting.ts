import { z } from 'zod';
import { rgbToHsv, type Rgb } from './artwork-palette.js';
import { ComputerDeviceIdSchema } from './computer.js';
import {
  DynamicViewingConfigSchema,
  isTiledCinema,
  type DynamicFront,
  type DynamicMediaCoverage,
  type DynamicViewingConfig,
} from './dynamic-context.js';
import { stockholmClock } from './hub-rules.js';
import { SemanticLightingIdSchema, type LightingValues } from './schemas.js';

/**
 * What a lamp is for. Roles are the only thing the dynamic modes need to know
 * about the room, and they are configured rather than guessed from names.
 *
 * - `main`: a large white light that is on only while working at the desk.
 * - `desk`: task light over the desk; on only while working there.
 * - `front`: everyday functional light, on except while watching.
 * - `accent`: colour-capable lamps that follow the music.
 * - `decor`: white-only decoration; it dims and warms but never takes colour.
 * - `backlight`: bias light behind the monitor.
 */
export const DynamicRoleSchema = z.enum([
  'main',
  'desk',
  'front',
  'accent',
  'decor',
  'backlight',
]);
export type DynamicRole = z.infer<typeof DynamicRoleSchema>;

const ClockTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/**
 * One point of the day curve: how far Dynamisk is toned down at a Stockholm
 * wall-clock time, from 0 (the usual look) to 1 (the deepest, night look).
 */
const DayCurvePointSchema = z
  .object({
    at: ClockTimeSchema,
    depth: z.number().min(0).max(1),
  })
  .strict();

/** Night and early morning are deepest; the working day is the usual look. */
const defaultDayCurvePoints = [
  { at: '00:00', depth: 1 },
  { at: '05:30', depth: 1 },
  { at: '07:00', depth: 0.75 },
  { at: '09:00', depth: 0.4 },
  { at: '11:00', depth: 0 },
  { at: '17:00', depth: 0 },
  { at: '20:00', depth: 0.25 },
  { at: '22:00', depth: 0.65 },
] as const;

/**
 * Dynamisk follows the time of day: dimmer towards night and in the early
 * morning, with only a slight warming of the whites, so that desk white and
 * evening white stay clearly different. The curve moves smoothly between its
 * points and wraps over midnight.
 */
const DynamicDayCurveSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Share of the usual brightness at depth 1. */
    minBrightness: z.number().min(0.05).max(1).default(0.4),
    /**
     * Warming of whites at depth 1, in mired (a million over the Kelvin value).
     * 25 mired is about 350 K at 4000 K and 180 K at 2700 K.
     */
    warmMired: z.number().min(0).max(100).default(25),
    points: z
      .array(DayCurvePointSchema)
      .min(2)
      .max(24)
      .default(() => defaultDayCurvePoints.map((point) => ({ ...point })))
      .refine(
        (points) =>
          points.every((point, i) => i === 0 || points[i - 1]!.at < point.at),
        { message: 'The points must be in strictly increasing time order' },
      ),
    /** Lamps with a lowest brightness share of their own instead of `minBrightness`. */
    targets: z
      .record(SemanticLightingIdSchema, z.number().min(0.05).max(1))
      .default({}),
  })
  .strict();
export type DynamicDayCurve = z.output<typeof DynamicDayCurveSchema>;

/**
 * The earlier morning-only setting. Its window and Kelvin ceiling no longer
 * exist (the day curve covers the morning), but `enabled: false` and per-lamp
 * `targets` still mean what they did, so existing configuration keeps loading.
 */
const LegacyMorningSchema = z
  .object({
    enabled: z.boolean().optional(),
    from: ClockTimeSchema.optional(),
    to: ClockTimeSchema.optional(),
    fadeOutMinutes: z.number().int().min(0).max(240).optional(),
    brightness: z.number().min(0.05).max(1).optional(),
    maxKelvin: z.number().int().min(2200).max(6500).optional(),
    targets: z
      .record(SemanticLightingIdSchema, z.number().min(0.05).max(1))
      .optional(),
  })
  .strict();

/**
 * How lamps travel between two looks. A fade is a path over time that can be
 * left half way and reversed without a jump, so a lamp never snaps.
 */
const DynamicGlideSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Going darker: the room settling for a film. */
    darkenMs: z.number().int().min(0).max(60_000).default(6_000),
    /** Going brighter in the ordinary way. */
    brightenMs: z.number().int().min(0).max(60_000).default(4_000),
    /** Going brighter because something else has plainly begun. */
    quickMs: z.number().int().min(0).max(30_000).default(1_800),
    /** A change of colour on its own, such as a new cover. */
    colorMs: z.number().int().min(0).max(30_000).default(2_000),
    /** Shortest spacing of the steps sent to one lamp while it fades (a fade has about a dozen). */
    stepMs: z.number().int().min(250).max(10_000).default(400),
    /**
     * Lamps that go straight to a new look instead of fading, for bulbs that
     * answer too slowly to follow a path. They are also commanded first.
     */
    instant: z.array(SemanticLightingIdSchema).default([]),
  })
  .strict();
export type DynamicGlideConfig = z.output<typeof DynamicGlideSchema>;

export const DynamicLightingConfigSchema = z
  .object({
    targets: z
      .record(SemanticLightingIdSchema, DynamicRoleSchema)
      .refine((targets) => Object.keys(targets).length > 0, {
        message: 'At least one lighting target needs a role',
      }),
    /** Computer whose activity drives the adaptive mode; default: the only one configured. */
    computerDeviceId: ComputerDeviceIdSchema.optional(),
    /** Computer idle time before the adaptive mode treats the desk as empty. */
    idleAfterMs: z.number().int().min(30_000).max(3_600_000).default(300_000),
    /** A new situation must hold this long before lamps follow it. */
    settleMs: z.number().int().min(0).max(60_000).default(4_000),
    /** Settle time when the new situation is a film or game; default: `settleMs`. */
    cinemaSettleMs: z.number().int().min(0).max(60_000).optional(),
    /** Accent brightness while a full-screen video or game is showing. */
    cinemaBrightness: z.number().int().min(1).max(30).default(6),
    /** Lamps with a film and game brightness of their own. */
    cinemaLevels: z
      .record(SemanticLightingIdSchema, z.number().int().min(1).max(30))
      .default({}),
    /** Accent brightness while music colours are the main light. */
    musicBrightness: z.number().int().min(10).max(100).default(70),
    /** Lowest spacing between two commands to the same lamp. */
    minChangeIntervalMs: z.number().int().min(1_000).max(60_000).default(5_000),
    /**
     * Let a Steam game's cover colour the accent lamps in the adaptive mode.
     * Lugn fetches the public cover image from Steam's CDN, once per game.
     */
    gameCovers: z.boolean().default(true),
    /**
     * A fixed accent colour for games that have no Steam cover, by window class
     * (case-insensitive), for example `{ "velocidrone.x86_64": "#ffa600" }`.
     * Used only when `gameCovers` is on and the game has no Steam id.
     */
    gameColors: z
      .record(
        z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
        z.string().regex(/^#[0-9a-fA-F]{6}$/),
      )
      .default({}),
    dayCurve: DynamicDayCurveSchema.prefault({}),
    /** How long the room stays dark in each context; see docs/DYNAMIC-LIGHTING.md. */
    viewing: DynamicViewingConfigSchema.prefault({}),
    glide: DynamicGlideSchema.prefault({}),
    /** Deprecated: see `dayCurve`. */
    morning: LegacyMorningSchema.optional(),
  })
  .strict()
  .superRefine((config, context) => {
    for (const key of ['dayCurve', 'morning'] as const)
      for (const target of Object.keys(config[key]?.targets ?? {}))
        if (!Object.hasOwn(config.targets, target))
          context.addIssue({
            code: 'custom',
            path: [key, 'targets', target],
            message: 'A brightness share needs a lamp with a dynamic role',
          });
    for (const [path, targets] of [
      [['cinemaLevels'], Object.keys(config.cinemaLevels)],
      [['glide', 'instant'], config.glide.instant],
    ] as const)
      for (const target of targets)
        if (!Object.hasOwn(config.targets, target))
          context.addIssue({
            code: 'custom',
            path: [...path],
            message: `${target} needs a dynamic role`,
          });
  })
  .transform(({ morning, ...config }) => ({
    ...config,
    dayCurve: {
      ...config.dayCurve,
      enabled: config.dayCurve.enabled && morning?.enabled !== false,
      targets: { ...morning?.targets, ...config.dayCurve.targets },
    },
  }));
export type DynamicLightingConfig = z.infer<typeof DynamicLightingConfigSchema>;

export type DynamicSituation = 'cinema' | 'desk' | 'lounge' | 'unknown';
export type ComputerActivityClass =
  'gaming' | 'video' | 'music' | 'desktop' | 'idle' | 'unknown';

export type DynamicComputerInput = {
  locked: boolean | null;
  idle: boolean | null;
  fullscreen: boolean | null;
  activity: ComputerActivityClass;
  /** How long the computer has reported idle, or null if it is not idle. */
  idleForMs: number | null;
  /** Steam app id of the focused game window, when the agent reports one. */
  steamAppId?: string | null;
  /** Window class of the focused game (lower case), for games without a Steam id. */
  gameClass?: string | null;
  /** What is in front of the person, when the browser feed or window list says. */
  front?: DynamicFront | null;
  /** Game and video windows sharing the screen, when the window list is known. */
  coverage?: DynamicMediaCoverage | null;
};

/** `steam_app_620` is how Steam games (Proton and native) name their window class. */
export function steamAppIdFromResourceClass(
  resourceClass: string | null | undefined,
): string | null {
  const match = /^steam_app_(\d{1,10})$/.exec(resourceClass ?? '');
  return match && Number(match[1]) > 0 ? match[1]! : null;
}

/**
 * True when PowerDevil lists an application holding the machine awake for
 * playing video (Firefox, Zen and other browsers do this for a playing video
 * tab, including full-screen ones). Blockers named in `ignored` are skipped.
 * The display power policy reads the same list.
 */
export function blockersShowVideo(
  blockers: ReadonlyArray<{ app: string; reason: string }> | null,
  ignored: readonly string[] = [],
): boolean {
  if (!blockers) return false;
  const skip = new Set(ignored.map((name) => name.toLowerCase()));
  return blockers.some(
    (blocker) =>
      !skip.has(blocker.app.toLowerCase()) && /video/i.test(blocker.reason),
  );
}

export type DynamicInputs = {
  roomOccupied: boolean;
  /** Null when no trusted, fresh computer observation exists. */
  computer: DynamicComputerInput | null;
  /** Vivid artwork colours of the playing track; empty when none are known. */
  palette: readonly Rgb[];
  musicPlaying: boolean;
  /** True when `palette` is the colours of the running game's cover, not of the music. */
  gameCover?: boolean;
  /** How far the time of day tones the lamps down, from 0 (not at all) to 1. */
  dayDepth?: number;
};

/** A lamp setting, or `release` to hand the lamp back to the scene's own look. */
export type DynamicTargetPlan = LightingValues | 'release';

export type DynamicPlan = {
  /** Why the plan looks the way it does; shown to the operator. */
  situation: DynamicSituation | 'music' | 'inactive';
  reason: string;
  evidence: string[];
  targets: Record<string, DynamicTargetPlan>;
};

const ARTWORK_EVIDENCE = 'Accent lamps carry the artwork colours';
const GAME_COVER_EVIDENCE = 'Accent lamps carry the colours of the game cover';
const DAY_EVIDENCE = 'Time of day: dimmer and slightly warmer lamps';

const dayMinutes = 24 * 60;
const minutesOf = (time: string) =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** Minutes into the Stockholm day at `at`, with the seconds as a fraction. */
function stockholmMinutes(at: number): number {
  return (
    stockholmClock(at).minutes + (((at % 60_000) + 60_000) % 60_000) / 60_000
  );
}

function depthAtMinute(minute: number, curve: DynamicDayCurve): number {
  const points = curve.points.map((point) => ({
    at: minutesOf(point.at),
    depth: point.depth,
  }));
  const first = points[0]!;
  // After the last point the curve runs on towards the first one of tomorrow.
  const ring = [...points, { at: first.at + dayMinutes, depth: first.depth }];
  const t = minute < first.at ? minute + dayMinutes : minute;
  for (let i = 0; i < ring.length - 1; i++) {
    const from = ring[i]!;
    const to = ring[i + 1]!;
    if (t >= from.at && t < to.at)
      return (
        from.depth +
        ((t - from.at) / (to.at - from.at)) * (to.depth - from.depth)
      );
  }
  return first.depth;
}

/** How far the time of day tones Dynamisk down at `at` (epoch ms): 0 to 1. */
export function dayCurveDepth(at: number, curve: DynamicDayCurve): number {
  if (!curve.enabled) return 0;
  return depthAtMinute(stockholmMinutes(at), curve);
}

/**
 * How long until the depth is worth looking at again, or null when it never
 * changes. While it moves that is every five minutes; on a flat stretch it is
 * when it starts to move. Never past the next point, and capped at a quarter
 * of an hour, so a clock change overnight is caught up with.
 */
export function msUntilDayCurveChange(
  at: number,
  curve: DynamicDayCurve,
): number | null {
  if (!curve.enabled) return null;
  const now = stockholmMinutes(at);
  const flat =
    Math.abs(depthAtMinute(now, curve) - depthAtMinute(now + 5, curve)) < 1e-9;
  const times = curve.points.map((point) => minutesOf(point.at));
  const next = times.find((time) => time > now) ?? times[0]! + dayMinutes;
  // A point is where the curve changes direction, so it is looked at exactly.
  const wait = flat ? next - now : Math.min(5, next - now);
  return Math.max(1_000, Math.min(15, wait) * 60_000);
}

export function classifySituation(
  inputs: DynamicInputs,
  config: Pick<DynamicLightingConfig, 'idleAfterMs'> & {
    viewing?: Pick<DynamicViewingConfig, 'tiledMediaShare'>;
  },
): { situation: DynamicSituation; reason: string; evidence: string[] } {
  const computer = inputs.computer;
  if (!computer)
    return {
      situation: 'unknown',
      reason: 'computer_unavailable',
      evidence: ['No fresh observation from the configured computer'],
    };
  const watching =
    computer.activity === 'video' || computer.activity === 'gaming';
  if (computer.fullscreen === true && watching && computer.locked !== true)
    return {
      situation: 'cinema',
      reason: 'fullscreen_media',
      evidence: [`Full-screen ${computer.activity}`],
    };
  // A game and a video side by side that fill the screen are one cinema.
  if (
    computer.locked !== true &&
    isTiledCinema(computer.coverage, config.viewing ?? { tiledMediaShare: 80 })
  )
    return {
      situation: 'cinema',
      reason: 'tiled_media',
      evidence: [
        `Game and video windows fill ${computer.coverage?.percent} % of the screen`,
      ],
    };
  if (computer.locked === true)
    return {
      situation: 'lounge',
      reason: 'screen_locked',
      evidence: ['The computer is locked while the room is occupied'],
    };
  // Video and games are watched without touching the keyboard, so they count
  // as someone at the desk however long the input has been quiet.
  if (watching)
    return {
      situation: 'desk',
      reason: 'media_in_window',
      evidence: [
        `${computer.activity} is playing, the active window is ${
          computer.fullscreen === null
            ? 'of unknown full-screen state'
            : computer.fullscreen
              ? 'full screen but the computer is locked'
              : 'not full screen'
        }`,
      ],
    };
  if (computer.idle === true && (computer.idleForMs ?? 0) >= config.idleAfterMs)
    return {
      situation: 'lounge',
      reason: 'computer_idle',
      evidence: [
        `No computer input for ${Math.round((computer.idleForMs ?? 0) / 60_000)} min`,
      ],
    };
  if (computer.idle === null && computer.locked === null)
    return {
      situation: 'unknown',
      reason: 'computer_state_unknown',
      evidence: ['The computer reports neither idle nor lock state'],
    };
  return {
    situation: 'desk',
    reason: computer.idle === true ? 'recent_input' : 'computer_in_use',
    evidence: [
      computer.idle === true
        ? 'Computer idle for less than the idle limit'
        : 'The computer is being used',
    ],
  };
}

/**
 * Pure decision for a dynamic scene. Callers apply it; it never reads a clock
 * or device, so every outcome is reproducible from the inputs.
 */
export function planDynamicLighting(
  kind: 'music' | 'adaptive',
  inputs: DynamicInputs,
  config: DynamicLightingConfig,
): DynamicPlan {
  const roles = Object.entries(config.targets);
  const release = (
    situation: DynamicPlan['situation'],
    reason: string,
    evidence: string[],
  ): DynamicPlan => ({
    situation,
    reason,
    evidence,
    targets: Object.fromEntries(roles.map(([target]) => [target, 'release'])),
  });
  if (!inputs.roomOccupied)
    return release('inactive', 'room_not_occupied', [
      'The room engine owns lamps while nobody is there',
    ]);

  const colours = inputs.palette;
  if (kind === 'music') {
    if (!inputs.musicPlaying || colours.length === 0)
      return release('music', 'nothing_to_follow', [
        inputs.musicPlaying
          ? 'The playing track has no usable artwork colours'
          : 'Nothing is playing',
      ]);
    // A full-screen film outshines the music: keep the colours, but dim them
    // to the cinema level so the lamps never glare over the picture.
    const cinema = classifySituation(inputs, config).situation === 'cinema';
    return {
      situation: 'music',
      reason: cinema ? 'artwork_colours_dimmed' : 'artwork_colours',
      evidence: [
        cinema
          ? 'Full-screen video or game is showing; accent lamps follow the artwork at cinema brightness'
          : 'Accent lamps follow the artwork of the playing track',
      ],
      targets: withCinemaLevels(
        accentTargets(
          roles,
          colours,
          cinema
            ? Math.min(config.musicBrightness, config.cinemaBrightness)
            : config.musicBrightness,
          {
            power: true,
            brightness: cinema ? Math.min(25, config.cinemaBrightness) : 25,
            colorTemperature: cinema ? 2200 : 2700,
          },
        ),
        cinema ? config.cinemaLevels : {},
      ),
    };
  }

  const decision = classifySituation(inputs, config);
  return adaptivePlan(
    decision.situation,
    decision.reason,
    decision.evidence,
    inputs,
    config,
  );
}

/** The treatment of one adaptive situation; the controller may hold an older one while a change settles. */
export function adaptivePlan(
  situation: DynamicSituation,
  reason: string,
  evidence: string[],
  inputs: DynamicInputs,
  config: DynamicLightingConfig,
): DynamicPlan {
  const roles = Object.entries(config.targets);
  if (situation === 'unknown')
    return {
      situation,
      reason,
      evidence,
      targets: Object.fromEntries(roles.map(([target]) => [target, 'release'])),
    };
  const colours = inputs.palette;
  const following =
    (inputs.musicPlaying || inputs.gameCover === true) && colours.length > 0;
  const accentBrightness =
    situation === 'cinema'
      ? config.cinemaBrightness
      : situation === 'lounge'
        ? Math.min(config.musicBrightness, 55)
        : Math.min(config.musicBrightness, 35);
  // Without music the accent lamps are plain white (their white channel on a
  // colour lamp): neutral at the desk, warm when relaxing, dim and warm for a film.
  const warmAccent: LightingValues = {
    power: true,
    brightness:
      situation === 'cinema'
        ? config.cinemaBrightness
        : situation === 'desk'
          ? 45
          : 30,
    colorTemperature:
      situation === 'cinema' ? 2200 : situation === 'desk' ? 4000 : 2700,
  };
  const targets: Record<string, DynamicTargetPlan> = {};
  for (const [target, role] of roles) {
    if (role === 'accent') continue;
    targets[target] = roleValues(role, situation, config);
  }
  Object.assign(
    targets,
    accentTargets(
      roles,
      following ? colours : [],
      accentBrightness,
      warmAccent,
    ),
  );
  // A film is already dim, and its bias light is left as it is.
  const depth = situation === 'cinema' ? 0 : (inputs.dayDepth ?? 0);
  if (depth > 0)
    for (const [target, role] of roles) {
      const values = targets[target];
      if (values && values !== 'release')
        targets[target] = tonedDown(
          values,
          depth,
          config.dayCurve.targets[target] ?? config.dayCurve.minBrightness,
          // The bias light behind the monitor keeps the monitor's own white.
          role === 'backlight' ? 0 : config.dayCurve.warmMired,
        );
    }
  return {
    situation,
    reason,
    evidence: [
      ...evidence.filter(
        (line) =>
          line !== ARTWORK_EVIDENCE &&
          line !== GAME_COVER_EVIDENCE &&
          line !== DAY_EVIDENCE,
      ),
      ...(following
        ? [inputs.gameCover === true ? GAME_COVER_EVIDENCE : ARTWORK_EVIDENCE]
        : []),
      ...(depth > 0 ? [DAY_EVIDENCE] : []),
    ],
    targets:
      situation === 'cinema'
        ? withCinemaLevels(targets, config.cinemaLevels)
        : targets,
  };
}

/** Gives the lamps that are on their own film brightness, where one is set. */
function withCinemaLevels(
  targets: Record<string, DynamicTargetPlan>,
  levels: Readonly<Record<string, number>>,
): Record<string, DynamicTargetPlan> {
  return Object.fromEntries(
    Object.entries(targets).map(([target, values]) => {
      const brightness = levels[target];
      return brightness === undefined ||
        values === 'release' ||
        values.power === false
        ? [target, values]
        : [target, { ...values, brightness }];
    }),
  );
}

/**
 * A lamp that is on, dimmed towards `share` of its brightness and its white
 * warmed by up to `warmMired`, both in proportion to `depth`.
 */
function tonedDown(
  values: LightingValues,
  depth: number,
  share: number,
  warmMired: number,
): LightingValues {
  if (values.power === false) return values;
  const next = { ...values };
  if (next.brightness !== undefined)
    next.brightness = Math.max(
      1,
      Math.round(next.brightness * (1 - depth * (1 - share))),
    );
  if (warmMired > 0 && next.colorTemperature !== undefined) {
    const mired = 1_000_000 / next.colorTemperature + depth * warmMired;
    // Whites are already warm enough below 2200 K, and Kelvin moves in 50s.
    next.colorTemperature = Math.max(
      Math.min(next.colorTemperature, 2200),
      Math.round(1_000_000 / mired / 50) * 50,
    );
  }
  return next;
}

function roleValues(
  role: Exclude<DynamicRole, 'accent'>,
  situation: Exclude<DynamicSituation, 'unknown'>,
  config: Pick<DynamicLightingConfig, 'cinemaBrightness'>,
): LightingValues {
  switch (role) {
    case 'main':
      return situation === 'desk'
        ? { power: true, brightness: 60, colorTemperature: 4000 }
        : { power: false };
    case 'desk':
      return situation === 'desk'
        ? { power: true, brightness: 80, colorTemperature: 4000 }
        : { power: false };
    case 'front':
      // Everyday functional light: wanted on except while watching.
      return situation === 'desk'
        ? { power: true, brightness: 65, colorTemperature: 4000 }
        : situation === 'lounge'
          ? { power: true, brightness: 35, colorTemperature: 2700 }
          : { power: false };
    case 'decor':
      // White-only decoration: it can dim and warm, never take a colour.
      return situation === 'cinema'
        ? {
            power: true,
            brightness: config.cinemaBrightness,
            colorTemperature: 2200,
          }
        : {
            power: true,
            brightness: situation === 'lounge' ? 30 : 20,
            colorTemperature: 2400,
          };
    case 'backlight':
      return situation === 'cinema'
        ? {
            power: true,
            brightness: Math.max(config.cinemaBrightness, 15),
            colorTemperature: 6500,
          }
        : situation === 'desk'
          ? { power: true, brightness: 35, colorTemperature: 6500 }
          : { power: false };
  }
}

/** Spreads the palette over accent lamps in a stable order. */
function accentTargets(
  roles: ReadonlyArray<readonly [string, DynamicRole]>,
  palette: readonly Rgb[],
  brightness: number,
  fallback: LightingValues,
): Record<string, LightingValues> {
  const accents = roles
    .filter(([, role]) => role === 'accent')
    .map(([target]) => target)
    .sort();
  const colours = expandPalette(palette, accents.length);
  return Object.fromEntries(
    accents.map((target, index) => {
      const rgb = colours[index];
      return [target, rgb ? { power: true, brightness, rgb } : { ...fallback }];
    }),
  );
}

/**
 * Lamps share the cover's dominant colour: a red cover is red everywhere. Only
 * colours close to it in hue (a related shade) are kept as variation; a distant
 * second colour is dropped, since lamps in different hues look random. With
 * fewer colours than lamps they repeat, never invented.
 */
const SAME_FAMILY_HUE = 40;

function expandPalette(palette: readonly Rgb[], count: number): Rgb[] {
  if (palette.length === 0 || count === 0) return [];
  const first = palette[0]!;
  const [lead] = rgbToHsv(...first);
  const family = palette.filter((colour, index) => {
    if (index === 0) return true;
    const [hue] = rgbToHsv(...colour);
    const gap = Math.abs(hue - lead);
    return Math.min(gap, 360 - gap) <= SAME_FAMILY_HUE;
  });
  return Array.from(
    { length: count },
    (_, index) => family[index % family.length]!,
  );
}

/** True when two settings are close enough that a lamp would not visibly change. */
export function sameDynamicValues(
  left: LightingValues | undefined,
  right: LightingValues,
): boolean {
  if (!left) return false;
  if (left.power !== right.power) return false;
  if (Math.abs((left.brightness ?? -100) - (right.brightness ?? -100)) > 2)
    return false;
  if ((left.rgb === undefined) !== (right.rgb === undefined)) return false;
  if (left.rgb && right.rgb)
    return (
      Math.abs(left.rgb[0] - right.rgb[0]) +
        Math.abs(left.rgb[1] - right.rgb[1]) +
        Math.abs(left.rgb[2] - right.rgb[2]) <=
      24
    );
  return (
    Math.abs((left.colorTemperature ?? 0) - (right.colorTemperature ?? 0)) <=
    100
  );
}
