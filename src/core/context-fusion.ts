import { z } from 'zod';
import {
  ComputerDeviceIdSchema,
  type ComputerObservation,
} from './computer.js';

/**
 * Multi-device context fusion.
 *
 * Combines what several computers report with the presence sensors and the
 * home/away state into extra *context*: how likely it is that the person is in
 * the room, what is going on on each device (several activities at once) and
 * which device's activity should drive consumers such as Dynamisk.
 *
 * Hard boundaries:
 * - Pure and deterministic. No clock access: every input carries `now`, ages
 *   are milliseconds.
 * - It never changes physical presence or room occupancy. The presence sensor
 *   stays authoritative; this module only says what the computers add to it.
 * - It never sends a lighting or music command.
 * - `null`/missing readings are unknown. Unknown is never treated as absent,
 *   idle or false.
 *
 * The model is documented in docs/CONTEXT-FUSION.md.
 */

// ---------------------------------------------------------------- vocabulary

export const InRoomLevelSchema = z.enum([
  'absent',
  'unlikely',
  'unknown',
  'likely',
  'present',
]);
export type InRoomLevel = z.infer<typeof InRoomLevelSchema>;
/** Ordered from least to most present. */
export const IN_ROOM_LEVELS = InRoomLevelSchema.options;

export const ContextActivityKindSchema = z.enum([
  'gaming',
  'video',
  'music',
  'work',
  'idle',
  'call',
]);
export type ContextActivityKind = z.infer<typeof ContextActivityKindSchema>;

export const ContextConflictSchema = z.enum([
  /** Sensor says empty while a fixed device has fresh input: likely a sensor miss. */
  'sensor_empty_desk_input',
  /** Sensor says empty while a computer is in active use: kept at unknown. */
  'sensor_empty_computer_active',
  /** Home Assistant says away while a computer is in active use. */
  'home_away_but_active',
  /** Home Assistant says away while the sensor says occupied. */
  'home_away_sensor_occupied',
  /** A fixed device in another room is in use while this room's sensor is occupied. */
  'elsewhere_device_active',
]);
export type ContextConflict = z.infer<typeof ContextConflictSchema>;

export type EvidenceKind =
  | 'input'
  | 'session_active'
  | 'app_active'
  | 'media_playing'
  | 'audio'
  | 'playback'
  | 'call'
  | 'presence_sensor'
  | 'home_state'
  | 'device_away'
  | 'locked'
  | 'idle'
  | 'lid_closed'
  | 'display_off';

/** External sources may only say these things about a device or the room. */
export const EXTERNAL_EVIDENCE_KINDS: readonly EvidenceKind[] = [
  'input',
  'app_active',
  'media_playing',
  'audio',
  'playback',
  'call',
];

/**
 * One observation, typed. `strength` is a log-odds weight (nats) at the time of
 * observation; `polarity` says which way it points. The contribution at a later
 * time is `polarity × strength × decay(now − observedAt)`.
 */
export type Evidence = {
  /** Short stable id, for example `desktop:input`. */
  id: string;
  source: 'computer' | 'presence' | 'external';
  /** The device this is about; absent for room-level evidence. */
  deviceId?: string;
  kind: EvidenceKind;
  polarity: 1 | -1;
  strength: number;
  /** Epoch ms of the observation itself (for input: of the input). */
  observedAt: number;
  /** Overrides the kind's half-life. */
  halfLifeMs?: number;
  /** External sources may name the activity the evidence shows. */
  activity?: ContextActivityKind;
};

/**
 * A source of evidence other than the computers and the presence sensors, for
 * example a media server that knows what is playing on a television. The model
 * needs no change to use one: it only adds `Evidence` items.
 */
export interface ExternalEvidenceSource {
  readonly id: string;
  /** Evidence valid at `now`. A pure read: no I/O, no clock access. */
  current(now: number): readonly Evidence[];
  /** Called when `current()` may have changed. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

// -------------------------------------------------------------- configuration

const Multiplier = z.number().min(0).max(2);
export const DeviceWeightsSchema = z
  .object({
    input: Multiplier.optional(),
    session: Multiplier.optional(),
    app: Multiplier.optional(),
    media: Multiplier.optional(),
    audio: Multiplier.optional(),
    call: Multiplier.optional(),
  })
  .strict();
export type DeviceWeights = z.infer<typeof DeviceWeightsSchema>;

export const DeviceProfileSchema = z
  .object({
    kind: z.enum(['desktop', 'laptop', 'tv', 'phone', 'speaker', 'other']),
    /** `fixed` stays where it is; `portable` moves with the person. */
    mobility: z.enum(['fixed', 'portable']),
    /** Where the device normally is. A fixed desktop in the room is `room`. */
    placement: z.enum(['room', 'elsewhere', 'unknown']).default('unknown'),
    /**
     * A portable device with an external display, on AC power and at home counts
     * as docked at its desk, and is then treated like a fixed device.
     */
    dockedMeans: z.boolean().default(false),
    /** Multipliers on the derived strengths; 1 when absent. */
    weights: DeviceWeightsSchema.optional(),
  })
  .strict()
  .refine(
    (profile) => !profile.dockedMeans || profile.mobility === 'portable',
    {
      message: 'dockedMeans only applies to a portable device',
      path: ['dockedMeans'],
    },
  );
export type DeviceProfile = z.output<typeof DeviceProfileSchema>;

export const FusionPrimaryParamsSchema = z
  .object({
    /** A device needs at least this much activity to drive anything. */
    minScore: z.number().min(0.1).max(3).default(0.6),
    /** A challenger must beat the current device by this much... */
    switchMargin: z.number().min(0.1).max(3).default(0.6),
    /** ...for this long before the choice changes. */
    switchDwellMs: z.number().int().min(1000).max(300_000).default(12_000),
    /** The first device is adopted after this long. */
    adoptDwellMs: z.number().int().min(0).max(60_000).default(2_000),
    /** A device that stops qualifying is released after this long. */
    releaseDwellMs: z.number().int().min(1000).max(300_000).default(15_000),
  })
  .strict();

export const FusionParamsSchema = z
  .object({
    /** Moving toward `present` waits this long: quick to arrive. */
    arriveDwellMs: z.number().int().min(500).max(60_000).default(3_000),
    /** Moving toward `absent` waits this long: slow to leave. */
    leaveDwellMs: z.number().int().min(5_000).max(600_000).default(60_000),
    /** Width of the band around each level boundary where the level stays. */
    hysteresis: z.number().min(0.1).max(1).default(0.6),
    /** Fresh input at a fixed device this young beats an empty sensor. */
    sensorMissInputMs: z.number().int().min(5_000).max(120_000).default(20_000),
    /** No input for this long means the device is idle (when the agent says). */
    idleAfterMs: z.number().int().min(60_000).max(3_600_000).default(300_000),
    /** A reading older than this (on Lugn's clock) is not used at all. */
    maxObservationAgeMs: z
      .number()
      .int()
      .min(30_000)
      .max(600_000)
      .default(150_000),
    primary: FusionPrimaryParamsSchema.prefault({}),
  })
  .strict();
export type FusionParams = z.output<typeof FusionParamsSchema>;

export const ContextFusionModeSchema = z.enum(['off', 'shadow', 'active']);
export type ContextFusionMode = z.infer<typeof ContextFusionModeSchema>;

export const ContextFusionConfigSchema = z
  .object({
    mode: ContextFusionModeSchema.default('off'),
    devices: z.record(ComputerDeviceIdSchema, DeviceProfileSchema).default({}),
    params: FusionParamsSchema.prefault({}),
  })
  .strict();
export type ContextFusionConfig = z.output<typeof ContextFusionConfigSchema>;

// ------------------------------------------------------------------ the state

const DeviceUseStateSchema = z.enum([
  'active',
  'idle',
  'locked',
  'lid_closed',
  'display_off',
  'unavailable',
]);
export type DeviceUseState = z.infer<typeof DeviceUseStateSchema>;

const ShortId = z.string().min(1).max(96);

export const ContextActivitySchema = z
  .object({
    kind: ContextActivityKindSchema,
    deviceId: ShortId,
    confidence: z.number().min(0).max(1),
    /** Epoch ms when this activity was first seen without a gap. */
    since: z.number().nonnegative(),
  })
  .strict();
export type ContextActivity = z.infer<typeof ContextActivitySchema>;

export const ContextDeviceSummarySchema = z
  .object({
    state: DeviceUseStateSchema,
    /** Counts as fixed: a fixed device, or a portable one that is docked. */
    anchored: z.boolean(),
    docked: z.boolean(),
    /** May drive consumers: in use, in a usable place, and active enough. */
    eligible: z.boolean(),
    /** Activity score used for choosing the primary device. */
    use: z.number().min(0).max(10),
    /** Age of the last input in ms when the agent says; else null. */
    inputAgeMs: z.number().int().nonnegative().nullable(),
    /** Evidence kinds currently counting for or against, strongest first. */
    signals: z.array(z.string().max(40)).max(12),
  })
  .strict();
export type ContextDeviceSummary = z.infer<typeof ContextDeviceSummarySchema>;

export const ContextEstimateSchema = z
  .object({
    at: z.number().nonnegative(),
    inRoom: z
      .object({
        level: InRoomLevelSchema,
        score: z.number().min(-6).max(6),
        evidence: z.array(ShortId).max(16),
        conflicts: z.array(ContextConflictSchema).max(8),
      })
      .strict(),
    activities: z.array(ContextActivitySchema).max(64),
    primaryDeviceId: ComputerDeviceIdSchema.nullable(),
    devices: z.record(ComputerDeviceIdSchema, ContextDeviceSummarySchema),
    reasons: z.array(z.string().max(200)).max(16),
  })
  .strict();
export type ContextEstimate = z.infer<typeof ContextEstimateSchema>;

/** What `state.context` carries. `estimate` is null until the model has run. */
export const ContextStateSchema = z
  .object({
    mode: ContextFusionModeSchema,
    estimate: ContextEstimateSchema.nullable(),
  })
  .strict();
export type ContextState = z.infer<typeof ContextStateSchema>;

/** Supplies the latest estimate to consumers; `null` while there is none. */
export interface ContextSource {
  current(): ContextEstimate | null;
  subscribe(listener: () => void): () => void;
}

// -------------------------------------------------------------------- weights

type Anchor = 'anchored' | 'portable';
type PositiveKind =
  | 'input'
  | 'session_active'
  | 'app_active'
  | 'media_playing'
  | 'audio'
  | 'call';

/**
 * Log-odds weights (nats) of one fresh observation that the person is in the
 * room. 3.4 is odds of about 30:1, 1.8 about 6:1, 0.5 about 1.6:1.
 */
export const POSITIVE_WEIGHTS: Record<Anchor, Record<PositiveKind, number>> = {
  anchored: {
    input: 3.4,
    session_active: 1.6,
    app_active: 0.9,
    media_playing: 1.0,
    audio: 0.5,
    call: 1.8,
  },
  portable: {
    input: 1.8,
    session_active: 0.9,
    app_active: 0.5,
    media_playing: 0.6,
    audio: 0.3,
    call: 1.2,
  },
};

type NegativeKind = 'locked' | 'display_off' | 'idle' | 'lid_closed';
/** Negative evidence about that device only; mild, because people step away. */
export const NEGATIVE_WEIGHTS: Record<Anchor, Record<NegativeKind, number>> = {
  anchored: { locked: 0.9, display_off: 0.7, idle: 0.5, lid_closed: 0.5 },
  portable: { locked: 0.3, display_off: 0.3, idle: 0.2, lid_closed: 0.4 },
};

/** A portable device that left home says the person probably did too. */
const DEVICE_AWAY_WEIGHT = 1.8;
/** The presence sensor and Home Assistant, as authorities. */
export const SENSOR_OCCUPIED_WEIGHT = 3.6;
export const SENSOR_EMPTY_WEIGHT = 3.6;
/** The sensor reports empty but Lugn is still waiting out its exit grace. */
export const SENSOR_EXIT_PENDING_WEIGHT = 1.2;
export const HOME_AWAY_WEIGHT = 3.6;

/** Contributions of one device are capped, because its signals are correlated. */
const DEVICE_POSITIVE_CAP = 3.6;
const DEVICE_NEGATIVE_CAP = 2.0;
/** Weaker signals from the same device add this share of their weight. */
const CORRELATED_SHARE = 0.3;
/** The computers together, and the external sources together. */
const COMPUTERS_POSITIVE_CAP = 4.5;
const COMPUTERS_NEGATIVE_CAP = 2.0;
const EXTERNAL_CAP = 2.0;
/** A half-life an external source asks for is kept inside these bounds. */
const EXTERNAL_HALF_LIFE_MIN_MS = 1_000;
const EXTERNAL_HALF_LIFE_MAX_MS = 3_600_000;
/** A further device adds this share of its weight, then half of that, ... */
const ACROSS_DEVICES_DECAY = 0.5;
const SCORE_LIMIT = 6;
/** Contribution below which a signal is not worth naming. */
const MATERIAL = 0.3;
/** Computer evidence that big on one side and a sensor on the other is a conflict. */
const CONFLICT_MIN = 0.6;
/** Activities that vanish for less than this keep their start time. */
const ACTIVITY_GRACE_MS = 10_000;

/** Level boundaries between absent|unlikely, unlikely|unknown, unknown|likely, likely|present. */
const BOUNDARIES = [-3.0, -1.2, 1.2, 3.0] as const;

/** Half-lives in ms; Infinity means the fact holds until it is seen to change. */
export const HALF_LIVES_MS: Record<EvidenceKind, number> = {
  input: 90_000,
  session_active: 60_000,
  app_active: 90_000,
  media_playing: 120_000,
  audio: 120_000,
  playback: 120_000,
  call: 120_000,
  presence_sensor: Infinity,
  home_state: Infinity,
  device_away: Infinity,
  locked: Infinity,
  idle: Infinity,
  lid_closed: Infinity,
  display_off: Infinity,
};

/** After this many half-lives the evidence is dropped, not just small. */
const HALF_LIVES_TO_FORGET = 8;

/** Factor by which `ageMs` has faded the evidence of `halfLifeMs`. */
export function decay(ageMs: number, halfLifeMs: number): number {
  if (!Number.isFinite(halfLifeMs)) return 1;
  if (!(ageMs > 0)) return 1;
  if (ageMs > halfLifeMs * HALF_LIVES_TO_FORGET) return 0;
  return 0.5 ** (ageMs / halfLifeMs);
}

/** Signed contribution of one evidence item at `now`, in nats. */
export function evidenceWeight(evidence: Evidence, now: number): number {
  const halfLife = evidence.halfLifeMs ?? HALF_LIVES_MS[evidence.kind];
  return (
    evidence.polarity *
    evidence.strength *
    decay(now - evidence.observedAt, halfLife)
  );
}

/**
 * Combines weights that come from one source and are therefore correlated:
 * the strongest counts in full, the others a small share, with a cap. Many weak
 * signals cannot add up to one strong one.
 */
export function combineCorrelated(
  weights: readonly number[],
  cap: number,
  share = CORRELATED_SHARE,
): number {
  const sorted = weights.filter((w) => w > 0).sort((a, b) => b - a);
  if (sorted.length === 0) return 0;
  const [first, ...rest] = sorted;
  const total = first! + share * rest.reduce((sum, w) => sum + w, 0);
  return Math.min(cap, total);
}

/** Combines independent sources: each further one counts half as much. */
export function combineAcross(values: readonly number[], cap: number): number {
  const sorted = values.filter((w) => w > 0).sort((a, b) => b - a);
  let total = 0;
  let factor = 1;
  for (const value of sorted) {
    total += value * factor;
    factor *= ACROSS_DEVICES_DECAY;
  }
  return Math.min(cap, total);
}

// ---------------------------------------------------------------------- input

export type FusionPresence = {
  state: 'occupied' | 'confirmed_empty' | 'unknown';
  /** True while the sensor says empty but Lugn is waiting out the exit grace. */
  exitPending?: boolean;
};

export type FusionInputs = {
  /** Epoch ms. */
  now: number;
  computers: Readonly<Record<string, ComputerObservation>>;
  presence: FusionPresence;
  home: 'home' | 'away' | 'unknown';
  external?: readonly Evidence[];
};

type SensorState = 'occupied' | 'exit_pending' | 'empty' | 'unknown';

function sensorState(presence: FusionPresence): SensorState {
  if (presence.state === 'occupied')
    return presence.exitPending ? 'exit_pending' : 'occupied';
  return presence.state === 'confirmed_empty' ? 'empty' : 'unknown';
}

// ------------------------------------------------------------- device analysis

type ResolvedProfile = {
  kind: DeviceProfile['kind'];
  mobility: DeviceProfile['mobility'];
  placement: DeviceProfile['placement'];
  dockedMeans: boolean;
  weights: DeviceWeights;
};

/** The configured profile, else a conservative one from what the agent says. */
export function resolveProfile(
  id: string,
  config: ContextFusionConfig,
  observation: ComputerObservation,
): ResolvedProfile {
  const configured = config.devices[id];
  if (configured)
    return {
      kind: configured.kind,
      mobility: configured.mobility,
      placement: configured.placement,
      dockedMeans: configured.dockedMeans,
      weights: configured.weights ?? {},
    };
  const form = observation.observed.device?.form ?? null;
  return form === 'desktop'
    ? {
        kind: 'desktop',
        mobility: 'fixed',
        placement: 'unknown',
        dockedMeans: false,
        weights: {},
      }
    : {
        kind: form === 'laptop' ? 'laptop' : 'other',
        mobility: 'portable',
        placement: 'unknown',
        dockedMeans: false,
        weights: {},
      };
}

/** Laptop with an external display, on AC and at home, whose owner says that means docked. */
function isDocked(
  profile: ResolvedProfile,
  observation: ComputerObservation,
  home: FusionInputs['home'],
): boolean {
  if (profile.mobility !== 'portable' || !profile.dockedMeans) return false;
  if (profile.placement === 'elsewhere') return false;
  const device = observation.observed.device;
  if (!device) return false;
  const atHome = device.atHome ?? (home === 'home' ? true : null);
  return (
    (device.externalDisplays ?? 0) >= 1 &&
    device.powerSource === 'ac' &&
    atHome === true
  );
}

export type DeviceAnalysis = {
  id: string;
  state: DeviceUseState;
  anchored: boolean;
  docked: boolean;
  placementElsewhere: boolean;
  /**
   * The owner said the device is in this room (or it is docked at its desk).
   * An unprofiled or `unknown` placement is weak evidence only: it never
   * drives consumers and never argues a missed sensor reading.
   */
  placedInRoom: boolean;
  inputAgeMs: number | null;
  evidence: Evidence[];
  pos: number;
  neg: number;
  eligible: boolean;
  use: number;
  signals: string[];
};

const WEIGHT_KEY: Record<PositiveKind, keyof DeviceWeights> = {
  input: 'input',
  session_active: 'session',
  app_active: 'app',
  media_playing: 'media',
  audio: 'audio',
  call: 'call',
};

function unavailableDevice(id: string): DeviceAnalysis {
  return {
    id,
    state: 'unavailable',
    anchored: false,
    docked: false,
    placementElsewhere: false,
    placedInRoom: false,
    inputAgeMs: null,
    evidence: [],
    pos: 0,
    neg: 0,
    eligible: false,
    use: 0,
    signals: [],
  };
}

function analyzeDevice(
  id: string,
  observation: ComputerObservation,
  inputs: FusionInputs,
  config: ContextFusionConfig,
  sensor: SensorState,
  extra: readonly Evidence[],
): DeviceAnalysis {
  const { params } = config;
  const { now, home } = inputs;
  const sampledAt = observation.receivedAt ?? observation.observedAt ?? now;
  const sampleAge = Math.max(0, now - sampledAt);
  if (
    observation.availability !== 'online' ||
    observation.freshness !== 'fresh' ||
    observation.reason !== 'live' ||
    sampleAge > params.maxObservationAgeMs
  )
    return unavailableDevice(id);

  const profile = resolveProfile(id, config, observation);
  const readings = observation.observed;
  const device = readings.device;
  const docked = isDocked(profile, observation, home);
  const anchored = profile.mobility === 'fixed' || docked;
  const klass: Anchor = anchored ? 'anchored' : 'portable';
  const placementElsewhere = profile.placement === 'elsewhere';
  const placedInRoom = profile.placement === 'room' || docked;

  const inputAgeMs =
    device?.inputIdleMs !== null && device?.inputIdleMs !== undefined
      ? device.inputIdleMs + sampleAge
      : null;
  const idle =
    inputAgeMs !== null
      ? inputAgeMs > params.idleAfterMs
      : readings.idle === true;
  const lidClosed = device?.lidClosed === true;
  // A closed lid with an external display is clamshell use, not inactivity;
  // whether that display is awake is then decided by `displayAwake` below.
  const clamshell = lidClosed && (device?.externalDisplays ?? 0) > 0;
  let state: DeviceUseState = 'active';
  if (readings.locked === true) state = 'locked';
  else if (lidClosed && !clamshell) state = 'lid_closed';
  else if (device?.displayAwake === false) state = 'display_off';
  else if (idle) state = 'idle';

  // Where the device is, and what that says about the person.
  const atHome = device?.atHome ?? null;
  const awayFromHome = !anchored && atHome === false;
  const locationFactor = anchored
    ? 1
    : atHome === true
      ? 1
      : atHome === false
        ? 0
        : home === 'home'
          ? 1
          : home === 'away'
            ? 0.5
            : 0.85;
  const placementFactor = anchored
    ? profile.placement === 'room'
      ? 1
      : profile.placement === 'unknown'
        ? 0.5
        : 0.6
    : profile.placement === 'room'
      ? 1
      : profile.placement === 'unknown'
        ? 0.8
        : 0;
  // A portable device is better evidence when the sensor agrees, worse when not.
  const sensorFactor = anchored
    ? 1
    : sensor === 'occupied'
      ? 1.3
      : sensor === 'empty'
        ? 0.5
        : 1;
  const polarity: 1 | -1 = anchored && placementElsewhere ? -1 : 1;

  const evidence: Evidence[] = [];
  const addPositive = (
    kind: PositiveKind,
    observedAt: number,
    scale = 1,
  ): void => {
    const strength =
      POSITIVE_WEIGHTS[klass][kind] *
      scale *
      placementFactor *
      locationFactor *
      sensorFactor *
      (profile.weights[WEIGHT_KEY[kind]] ?? 1);
    if (!(strength > 0)) return;
    evidence.push({
      id: `${id}:${kind}`,
      source: 'computer',
      deviceId: id,
      kind,
      polarity,
      strength: round(strength, 3),
      observedAt,
    });
  };
  const addNegative = (kind: NegativeKind): void => {
    evidence.push({
      id: `${id}:${kind}`,
      source: 'computer',
      deviceId: id,
      kind,
      polarity: -1,
      strength: NEGATIVE_WEIGHTS[klass][kind],
      observedAt: sampledAt,
    });
  };

  if (state === 'active' || state === 'idle') {
    if (state === 'active') {
      if (inputAgeMs !== null)
        addPositive('input', sampledAt - (inputAgeMs - sampleAge));
      else if (readings.idle === false)
        addPositive('session_active', sampledAt);
      if (readings.activeApplication) addPositive('app_active', sampledAt);
    }
    const mediaPlaying =
      readings.media?.some((entry) => entry.playback === 'playing') === true;
    if (mediaPlaying)
      addPositive('media_playing', sampledAt, readings.fullscreen ? 1.3 : 1);
    else if (readings.audio?.playing === true) addPositive('audio', sampledAt);
    if (device?.cameraInUse === true) addPositive('call', sampledAt);
    else if (device?.microphoneInUse === true)
      addPositive('call', sampledAt, 0.7);
  }
  if (
    state === 'idle' ||
    state === 'locked' ||
    state === 'lid_closed' ||
    state === 'display_off'
  )
    addNegative(state);
  if (awayFromHome)
    evidence.push({
      id: `${id}:device_away`,
      source: 'computer',
      deviceId: id,
      kind: 'device_away',
      polarity: -1,
      strength: DEVICE_AWAY_WEIGHT,
      observedAt: sampledAt,
    });
  for (const item of extra) evidence.push(item);

  const positives = evidence
    .filter((item) => item.polarity === 1)
    .map((item) => evidenceWeight(item, now));
  const negatives = evidence
    .filter((item) => item.polarity === -1)
    .map((item) => -evidenceWeight(item, now));
  const pos = combineCorrelated(positives, DEVICE_POSITIVE_CAP);
  const neg = combineCorrelated(negatives, DEVICE_NEGATIVE_CAP);

  // Whether the device may drive consumers. A portable device that is not
  // docked is most likely in another room when the sensor says the room is
  // empty or the person is away. A device whose placement nobody stated may
  // still add evidence of presence, but never becomes primary.
  const usable = state === 'active' || state === 'idle';
  const inThisRoom = anchored
    ? !placementElsewhere
    : placementFactor > 0 &&
      sensor !== 'empty' &&
      home !== 'away' &&
      atHome !== false;
  const use = usable && inThisRoom ? pos : 0;
  const signals = evidence
    .map((item) => ({
      kind: item.kind,
      w: Math.abs(evidenceWeight(item, now)),
    }))
    .filter((item) => item.w >= MATERIAL)
    .sort((a, b) => b.w - a.w)
    .map((item) => item.kind);
  return {
    id,
    state,
    anchored,
    docked,
    placementElsewhere,
    placedInRoom,
    inputAgeMs,
    evidence,
    pos,
    neg,
    eligible: placedInRoom && use >= params.primary.minScore,
    use,
    signals: [...new Set(signals)].slice(0, 12),
  };
}

// ------------------------------------------------------------------ activities

export type RawActivity = {
  kind: ContextActivityKind;
  deviceId: string;
  confidence: number;
};

const FRESH_INPUT_MS = 30_000;

function deviceActivities(
  id: string,
  observation: ComputerObservation,
  analysis: DeviceAnalysis,
  now: number,
): RawActivity[] {
  if (analysis.state === 'unavailable') return [];
  const readings = observation.observed;
  const classification = observation.activity.classification;
  const sampledAt = observation.receivedAt ?? observation.observedAt ?? now;
  const freshness = Math.max(0.5, decay(Math.max(0, now - sampledAt), 120_000));
  const out: RawActivity[] = [];
  const add = (kind: ContextActivityKind, confidence: number): void => {
    out.push({
      kind,
      deviceId: id,
      confidence: round(Math.min(1, confidence) * freshness, 2),
    });
  };
  const inputFresh =
    analysis.inputAgeMs !== null && analysis.inputAgeMs <= FRESH_INPUT_MS;
  const mediaPlaying =
    readings.media?.some((entry) => entry.playback === 'playing') === true;
  const audioPlaying = readings.audio?.playing === true;
  const fullscreen = readings.fullscreen === true;
  const device = readings.device;

  if (
    analysis.state === 'locked' ||
    analysis.state === 'lid_closed' ||
    analysis.state === 'display_off'
  ) {
    add('idle', 0.8);
    if (classification === 'music') add('music', 0.5);
    return out;
  }
  switch (classification) {
    case 'gaming':
      add('gaming', 0.6 + (inputFresh ? 0.25 : 0) + (fullscreen ? 0.1 : 0));
      break;
    case 'video':
      add(
        'video',
        0.6 +
          (fullscreen ? 0.2 : 0) +
          (mediaPlaying ? 0.1 : 0) +
          (audioPlaying ? 0.1 : 0),
      );
      break;
    case 'music':
      add('music', 0.6 + (mediaPlaying ? 0.2 : 0) + (audioPlaying ? 0.1 : 0));
      break;
    case 'desktop':
      if (analysis.state === 'active')
        add(
          'work',
          0.4 + (inputFresh ? 0.3 : 0) + (readings.activeApplication ? 0.1 : 0),
        );
      else add('idle', 0.6);
      break;
    case 'idle':
      add('idle', 0.7);
      break;
    default: {
      // The agent does not classify: say only what the readings show plainly.
      const video = readings.media?.some(
        (entry) =>
          entry.playback === 'playing' &&
          entry.contentType?.startsWith('video/') === true,
      );
      if (video) add('video', 0.5);
      else if (mediaPlaying || audioPlaying) add('music', 0.4);
      else if (analysis.state === 'idle') add('idle', 0.5);
    }
  }
  if (device?.cameraInUse === true) add('call', 0.9);
  else if (device?.microphoneInUse === true) add('call', 0.7);
  return out;
}

// -------------------------------------------------------------------- analysis

export type AnalysisContext = { level: InRoomLevel; incumbent: string | null };

export type Analysis = {
  score: number;
  /** The level the evidence calls for, with hysteresis, before any dwell. */
  target: InRoomLevel;
  conflicts: ContextConflict[];
  evidence: string[];
  devices: Record<string, DeviceAnalysis>;
  activities: RawActivity[];
  /** The eligible device with the highest use, ties by id. */
  best: { id: string; use: number } | null;
  eligible: string[];
  incumbent: { ok: boolean; use: number } | null;
  /** The best device beats the incumbent by the margin (or there is none). */
  challengerWins: boolean;
  reasons: string[];
  sensor: SensorState;
};

function rank(level: InRoomLevel): number {
  return IN_ROOM_LEVELS.indexOf(level);
}

function atLeast(level: InRoomLevel, floor: InRoomLevel): InRoomLevel {
  return rank(level) >= rank(floor) ? level : floor;
}

/** The level for `score` given where it is now: inside a boundary band it stays. */
export function levelWithHysteresis(
  score: number,
  current: InRoomLevel,
  hysteresis: number,
): InRoomLevel {
  let k = rank(current);
  const half = hysteresis / 2;
  while (k < 4 && score >= BOUNDARIES[k]! + half) k += 1;
  while (k > 0 && score < BOUNDARIES[k - 1]! - half) k -= 1;
  return IN_ROOM_LEVELS[k]!;
}

function sanitizeExternal(
  evidence: readonly Evidence[],
  now: number,
): Evidence[] {
  const out: Evidence[] = [];
  for (const item of evidence) {
    if (!EXTERNAL_EVIDENCE_KINDS.includes(item.kind)) continue;
    if (!Number.isFinite(item.strength) || !Number.isFinite(item.observedAt))
      continue;
    if (item.polarity !== 1 && item.polarity !== -1) continue;
    const { halfLifeMs, activity: claimed, ...rest } = item;
    const activity = ContextActivityKindSchema.safeParse(claimed);
    out.push({
      ...rest,
      // Ids end up in published state: keep them short and non-empty.
      id: String(item.id).slice(0, 96) || 'external',
      ...(item.deviceId === undefined
        ? {}
        : { deviceId: String(item.deviceId).slice(0, 96) }),
      source: 'external',
      strength: Math.min(EXTERNAL_CAP, Math.max(0, item.strength)),
      observedAt: Math.min(now, item.observedAt),
      ...(typeof halfLifeMs === 'number' && Number.isFinite(halfLifeMs)
        ? {
            halfLifeMs: Math.min(
              EXTERNAL_HALF_LIFE_MAX_MS,
              Math.max(EXTERNAL_HALF_LIFE_MIN_MS, halfLifeMs),
            ),
          }
        : {}),
      ...(activity.success ? { activity: activity.data } : {}),
    });
  }
  return out;
}

/** Everything the model concludes from `inputs`, without any memory of the past. */
export function analyze(
  inputs: FusionInputs,
  config: ContextFusionConfig,
  context: AnalysisContext,
): Analysis {
  const { now, presence, home } = inputs;
  const { params } = config;
  const sensor = sensorState(presence);
  const external = sanitizeExternal(inputs.external ?? [], now);

  // Computers, each with whatever external sources say about that device.
  const devices: Record<string, DeviceAnalysis> = {};
  for (const [id, observation] of Object.entries(inputs.computers))
    devices[id] = analyzeDevice(
      id,
      observation,
      inputs,
      config,
      sensor,
      external.filter((item) => item.deviceId === id),
    );
  const loose = external.filter(
    (item) =>
      item.deviceId === undefined || !(item.deviceId in inputs.computers),
  );

  const sensorWeight =
    sensor === 'occupied'
      ? SENSOR_OCCUPIED_WEIGHT
      : sensor === 'exit_pending'
        ? SENSOR_EXIT_PENDING_WEIGHT
        : sensor === 'empty'
          ? -SENSOR_EMPTY_WEIGHT
          : 0;
  const homeWeight = home === 'away' ? -HOME_AWAY_WEIGHT : 0;

  const all = Object.values(devices);
  const sensorOccupied = sensor === 'occupied';
  const computersPositive = combineAcross(
    all.map((d) => d.pos),
    COMPUTERS_POSITIVE_CAP,
  );
  // The sensor is authoritative: computers cannot argue an occupied room empty.
  const computersNegative = sensorOccupied
    ? 0
    : combineAcross(
        all.map((d) => d.neg),
        COMPUTERS_NEGATIVE_CAP,
      );

  // External evidence about things that are not computers, grouped per source.
  const groups = new Map<string, number[]>();
  const groupsNegative = new Map<string, number[]>();
  for (const item of loose) {
    const key = item.deviceId ?? 'external';
    const weight = evidenceWeight(item, now);
    const into = weight >= 0 ? groups : groupsNegative;
    into.set(key, [...(into.get(key) ?? []), Math.abs(weight)]);
  }
  const externalPositive = combineAcross(
    [...groups.values()].map((w) => combineCorrelated(w, DEVICE_POSITIVE_CAP)),
    EXTERNAL_CAP,
  );
  const externalNegative = sensorOccupied
    ? 0
    : combineAcross(
        [...groupsNegative.values()].map((w) =>
          combineCorrelated(w, DEVICE_NEGATIVE_CAP),
        ),
        EXTERNAL_CAP,
      );

  const score = round(
    clamp(
      sensorWeight +
        homeWeight +
        computersPositive -
        computersNegative +
        externalPositive -
        externalNegative,
      -SCORE_LIMIT,
      SCORE_LIMIT,
    ),
    2,
  );

  let target = levelWithHysteresis(score, context.level, params.hysteresis);
  const conflicts: ContextConflict[] = [];
  const reasons: string[] = [];
  const active = computersPositive + externalPositive >= CONFLICT_MIN;

  if (sensor === 'empty') {
    // A fixed device with input this fresh means someone is at it: the lidar
    // most likely missed a still person at the desk. Report it as context, do
    // not argue the room occupied.
    const desk = all.find(
      (d) =>
        d.anchored &&
        d.placedInRoom &&
        d.state === 'active' &&
        d.inputAgeMs !== null &&
        d.inputAgeMs <= params.sensorMissInputMs,
    );
    if (desk && home !== 'away') {
      target = atLeast(target, 'likely');
      conflicts.push('sensor_empty_desk_input');
      reasons.push(
        `sensor empty but ${desk.id} had input ${Math.round((desk.inputAgeMs ?? 0) / 1000)} s ago: likely a sensor miss, reported as context only`,
      );
    } else if (active) {
      // Contradiction: say unknown rather than an average of both.
      target = atLeast(target, 'unknown');
      conflicts.push('sensor_empty_computer_active');
      reasons.push('sensor empty while a computer is in use: kept unknown');
    }
  }
  if (sensorOccupied && home !== 'away') target = 'present';
  if (home === 'away') {
    if (sensorOccupied) {
      conflicts.push('home_away_sensor_occupied');
      reasons.push(
        'away according to Home Assistant but the sensor sees someone',
      );
    } else if (active) {
      conflicts.push('home_away_but_active');
      reasons.push(
        'away according to Home Assistant while a computer is in use',
      );
    }
  }
  if (sensorOccupied) {
    const other = all.find(
      (d) =>
        d.placementElsewhere &&
        d.anchored &&
        d.state === 'active' &&
        d.inputAgeMs !== null &&
        d.inputAgeMs <= params.sensorMissInputMs,
    );
    if (other) {
      conflicts.push('elsewhere_device_active');
      reasons.push(
        `${other.id} in another room is in use while the sensor sees someone`,
      );
    }
  }
  if (
    sensor === 'occupied' &&
    conflicts.length === 0 &&
    computersPositive === 0
  )
    reasons.push('sensor occupied');
  if (sensor === 'unknown' && active)
    reasons.push('no sensor reading: computers only');

  // Evidence worth naming, strongest first.
  const named: Array<{ id: string; w: number }> = [];
  if (sensorWeight !== 0)
    named.push({
      id:
        sensor === 'occupied'
          ? 'sensor:occupied'
          : sensor === 'exit_pending'
            ? 'sensor:exit_pending'
            : 'sensor:empty',
      w: Math.abs(sensorWeight),
    });
  if (homeWeight !== 0)
    named.push({ id: 'home:away', w: Math.abs(homeWeight) });
  for (const d of all)
    for (const item of d.evidence)
      named.push({ id: item.id, w: Math.abs(evidenceWeight(item, now)) });
  for (const item of loose)
    named.push({ id: item.id, w: Math.abs(evidenceWeight(item, now)) });
  const evidence = named
    .filter((item) => item.w >= MATERIAL)
    .sort((a, b) => b.w - a.w || a.id.localeCompare(b.id))
    .map((item) => item.id)
    .slice(0, 16);

  // Activities: the computers', plus what external sources show.
  const activities: RawActivity[] = [];
  for (const [id, observation] of Object.entries(inputs.computers))
    activities.push(...deviceActivities(id, observation, devices[id]!, now));
  for (const item of loose) {
    if (!item.activity || item.polarity !== 1) continue;
    const weight = Math.abs(evidenceWeight(item, now));
    if (weight < MATERIAL) continue;
    activities.push({
      kind: item.activity,
      deviceId: (item.deviceId ?? item.id).slice(0, 96),
      confidence: round(Math.min(1, weight / EXTERNAL_CAP), 2),
    });
  }

  // The device that should drive consumers.
  const eligibleDevices = all
    .filter((d) => d.eligible)
    .sort((a, b) => b.use - a.use || a.id.localeCompare(b.id));
  const best = eligibleDevices[0]
    ? { id: eligibleDevices[0].id, use: round(eligibleDevices[0].use, 2) }
    : null;
  const incumbentDevice = context.incumbent
    ? devices[context.incumbent]
    : undefined;
  const incumbent = incumbentDevice
    ? { ok: incumbentDevice.eligible, use: incumbentDevice.use }
    : context.incumbent
      ? { ok: false, use: 0 }
      : null;
  const challengerWins =
    best !== null &&
    (incumbent === null ||
      (best.id !== context.incumbent &&
        best.use >= incumbent.use + params.primary.switchMargin));

  return {
    score,
    target,
    conflicts,
    evidence,
    devices,
    activities,
    best,
    eligible: eligibleDevices.map((d) => d.id),
    incumbent,
    challengerWins,
    reasons,
    sensor,
  };
}

// ----------------------------------------------------------------- stateful use

type FusionState = {
  level: InRoomLevel;
  pending: { direction: 'up' | 'down'; since: number } | null;
  primary: {
    id: string | null;
    adopting: { id: string; since: number } | null;
    challenger: { id: string; since: number } | null;
    vacantSince: number | null;
  };
  activities: Record<
    string,
    {
      kind: ContextActivityKind;
      deviceId: string;
      confidence: number;
      since: number;
      lastSeen: number;
    }
  >;
};

function initialState(): FusionState {
  return {
    level: 'unknown',
    pending: null,
    primary: { id: null, adopting: null, challenger: null, vacantSince: null },
    activities: {},
  };
}

function step(
  previous: FusionState,
  analysis: Analysis,
  now: number,
  config: ContextFusionConfig,
): { state: FusionState; estimate: ContextEstimate } {
  const { params } = config;
  const state: FusionState = structuredClone(previous);

  // In-room level: quick to arrive, slow to leave, direction-based dwell.
  if (analysis.target === state.level) {
    state.pending = null;
  } else {
    const direction = rank(analysis.target) > rank(state.level) ? 'up' : 'down';
    if (state.pending?.direction !== direction)
      state.pending = { direction, since: now };
    const dwell =
      direction === 'up' ? params.arriveDwellMs : params.leaveDwellMs;
    if (now - state.pending.since >= dwell) {
      state.level = analysis.target;
      state.pending = null;
    }
  }

  // Primary device: stickiness. A challenger must stay better by a margin.
  const primary = state.primary;
  const { best, incumbent } = analysis;
  if (primary.id === null) {
    primary.challenger = null;
    primary.vacantSince = null;
    if (best) {
      if (primary.adopting?.id !== best.id)
        primary.adopting = { id: best.id, since: now };
      if (now - primary.adopting.since >= params.primary.adoptDwellMs) {
        primary.id = best.id;
        primary.adopting = null;
      }
    } else primary.adopting = null;
  } else if (incumbent?.ok) {
    primary.vacantSince = null;
    primary.adopting = null;
    if (best && analysis.challengerWins) {
      if (primary.challenger?.id !== best.id)
        primary.challenger = { id: best.id, since: now };
      if (now - primary.challenger.since >= params.primary.switchDwellMs) {
        primary.id = best.id;
        primary.challenger = null;
      }
    } else primary.challenger = null;
  } else {
    primary.challenger = null;
    primary.vacantSince ??= now;
    if (now - primary.vacantSince >= params.primary.releaseDwellMs) {
      primary.id = best?.id ?? null;
      primary.vacantSince = null;
      primary.adopting = null;
    }
  }

  // Activities keep their start through brief gaps.
  const present = new Set<string>();
  for (const activity of analysis.activities) {
    const key = `${activity.deviceId}|${activity.kind}`;
    present.add(key);
    const seen = state.activities[key];
    const continuing =
      seen !== undefined && now - seen.lastSeen <= ACTIVITY_GRACE_MS;
    state.activities[key] = {
      ...activity,
      since: continuing ? seen.since : now,
      lastSeen: now,
    };
  }
  for (const [key, seen] of Object.entries(state.activities))
    if (!present.has(key) && now - seen.lastSeen > ACTIVITY_GRACE_MS)
      delete state.activities[key];

  const activities: ContextActivity[] = Object.values(state.activities)
    .map((seen) => ({
      kind: seen.kind,
      deviceId: seen.deviceId,
      confidence: seen.confidence,
      since: seen.since,
    }))
    .sort(
      (a, b) =>
        b.confidence - a.confidence ||
        a.deviceId.localeCompare(b.deviceId) ||
        a.kind.localeCompare(b.kind),
    );

  const summaries: Record<string, ContextDeviceSummary> = {};
  for (const [id, device] of Object.entries(analysis.devices))
    summaries[id] = {
      state: device.state,
      anchored: device.anchored,
      docked: device.docked,
      eligible: device.eligible,
      use: round(device.use, 2),
      inputAgeMs:
        device.inputAgeMs === null ? null : Math.round(device.inputAgeMs),
      signals: device.signals,
    };

  const reasons = [...analysis.reasons];
  if (state.primary.id)
    reasons.push(
      `${state.primary.id} drives (use ${round(analysis.devices[state.primary.id]?.use ?? 0, 1)})`,
    );

  return {
    state,
    estimate: {
      at: now,
      inRoom: {
        level: state.level,
        score: analysis.score,
        evidence: analysis.evidence,
        conflicts: analysis.conflicts,
      },
      activities,
      primaryDeviceId: state.primary.id,
      devices: summaries,
      reasons: reasons.slice(0, 16),
    },
  };
}

/** What changes the model's mind: a signature of everything time can move. */
function signature(analysis: Analysis): string {
  return JSON.stringify([
    analysis.target,
    analysis.conflicts,
    analysis.eligible,
    analysis.best?.id ?? null,
    analysis.incumbent?.ok ?? null,
    analysis.challengerWins,
    analysis.activities.map((a) => `${a.deviceId}|${a.kind}`),
    Object.entries(analysis.devices).map(([id, d]) => `${id}|${d.state}`),
  ]);
}

/** Times, as growing steps after `now`, at which a change is looked for. */
const LOOKAHEAD_MS = [
  1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 21_000, 34_000, 55_000, 89_000,
  144_000, 233_000, 377_000, 610_000, 900_000,
];

/**
 * The model with memory: hysteresis, dwell and stickiness. `update` is
 * deterministic in (previous calls, inputs), so a scenario is reproduced by
 * stepping `now`. It has no timers; `nextWakeAt` tells the caller when the
 * next `update` is worth making even without a new event.
 */
export class ContextFusion {
  private state = initialState();
  private last: FusionInputs | null = null;
  private estimate: ContextEstimate | null = null;

  constructor(private readonly config: ContextFusionConfig) {}

  get current(): ContextEstimate | null {
    return this.estimate ? structuredClone(this.estimate) : null;
  }

  update(inputs: FusionInputs): ContextEstimate {
    const analysis = analyze(inputs, this.config, this.context());
    const { state, estimate } = step(
      this.state,
      analysis,
      inputs.now,
      this.config,
    );
    this.state = state;
    this.last = inputs;
    this.estimate = estimate;
    return structuredClone(estimate);
  }

  reset(): void {
    this.state = initialState();
    this.last = null;
    this.estimate = null;
  }

  /**
   * The earliest time at which another `update` with unchanged inputs could
   * give a different answer: a dwell running out, or evidence fading across a
   * threshold. null when nothing depends on time.
   */
  nextWakeAt(): number | null {
    const inputs = this.last;
    if (!inputs) return null;
    const { now } = inputs;
    const { params } = this.config;
    const due: number[] = [];
    const { pending, primary } = this.state;
    if (pending)
      due.push(
        pending.since +
          (pending.direction === 'up'
            ? params.arriveDwellMs
            : params.leaveDwellMs),
      );
    if (primary.adopting)
      due.push(primary.adopting.since + params.primary.adoptDwellMs);
    if (primary.challenger)
      due.push(primary.challenger.since + params.primary.switchDwellMs);
    if (primary.vacantSince !== null)
      due.push(primary.vacantSince + params.primary.releaseDwellMs);
    for (const seen of Object.values(this.state.activities))
      if (seen.lastSeen < now) due.push(seen.lastSeen + ACTIVITY_GRACE_MS + 1);
    const crossing = this.nextCrossing(inputs);
    if (crossing !== null) due.push(crossing);
    const upcoming = due.filter((at) => at > now);
    if (due.some((at) => at <= now)) return now + 1;
    return upcoming.length > 0 ? Math.min(...upcoming) : null;
  }

  private context(): AnalysisContext {
    return { level: this.state.level, incumbent: this.state.primary.id };
  }

  /** First time, after `inputs.now`, that fading evidence changes a conclusion. */
  private nextCrossing(inputs: FusionInputs): number | null {
    const at = (offset: number): string =>
      signature(
        analyze(
          { ...inputs, now: inputs.now + offset },
          this.config,
          this.context(),
        ),
      );
    const base = at(0);
    let previous = 0;
    for (const step of LOOKAHEAD_MS) {
      if (at(step) !== base) {
        let low = previous;
        let high = step;
        for (let i = 0; i < 7; i += 1) {
          const middle = Math.floor((low + high) / 2);
          if (at(middle) === base) low = middle;
          else high = middle;
        }
        return inputs.now + high;
      }
      previous = step;
    }
    return null;
  }
}

// ---------------------------------------------------------------------- utils

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Whether the structure of two estimates is the same (scores and times aside). */
export function sameContextStructure(
  a: ContextEstimate | null,
  b: ContextEstimate | null,
): boolean {
  if (a === null || b === null) return a === b;
  const shape = (estimate: ContextEstimate) =>
    JSON.stringify([
      estimate.inRoom.level,
      estimate.inRoom.conflicts,
      estimate.primaryDeviceId,
      estimate.activities.map((x) => [x.kind, x.deviceId, x.since]),
      Object.entries(estimate.devices).map(([id, d]) => [
        id,
        d.state,
        d.eligible,
        d.docked,
        d.anchored,
      ]),
    ]);
  return shape(a) === shape(b);
}
