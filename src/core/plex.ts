import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ComputerDeviceIdSchema } from './computer.js';

/**
 * Plex playback as Lugn observes it (docs/PLEX.md).
 *
 * Plex serves a whole household. A session says what is playing on which
 * player for which Plex user; whether that is Bruno's room is decided here from
 * configuration, never assumed: `attribution` answers "whose" and `placement`
 * answers "where". Anything not provable stays `unknown`, and an unreadable or
 * stale server never reads as "nothing is playing".
 */

const Text = (max: number) => z.string().max(max);
const EnvironmentNameSchema = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const TitleLimit = 120;
const MaxSessions = 64;
/** Longest position or duration Lugn believes: ten years, in milliseconds. */
const MaxMilliseconds = 315_360_000_000;

/** Most sessions one observation carries, live and just-ended together. */
export const PLEX_MAX_SESSIONS = MaxSessions;

export const PlexSessionStateSchema = z.enum([
  'playing',
  'paused',
  'buffering',
  'stopped',
]);
export type PlexSessionState = z.infer<typeof PlexSessionStateSchema>;

export const PlexMediaTypeSchema = z.enum([
  'movie',
  'episode',
  'track',
  'clip',
  'other',
]);
export type PlexMediaType = z.infer<typeof PlexMediaTypeSchema>;

export const PlexAttributionSchema = z.enum(['own', 'other', 'unknown']);
export const PlexLocationSchema = z.enum(['room', 'elsewhere', 'unknown']);

export const PlexSessionSchema = z.object({
  /** Plex's id for the session; a new playback on the same player has a new key. */
  sessionKey: Text(64),
  state: PlexSessionStateSchema,
  mediaType: PlexMediaTypeSchema,
  title: Text(TitleLimit).nullable(),
  grandparentTitle: Text(TitleLimit).nullable().optional(),
  /** Position as reported at `positionObservedAt`; extrapolate while `playing`. */
  viewOffsetMs: z.number().int().nonnegative(),
  positionObservedAt: z.number().nonnegative(),
  durationMs: z.number().int().positive().nullable(),
  /** When Lugn first saw this session (not when Plex started it). */
  startedAt: z.number().nonnegative(),
  stateChangedAt: z.number().nonnegative(),
  /** Set only on a `stopped` event: normal end, or Plex itself went away. */
  stopReason: z.enum(['ended', 'server_restart']).nullable(),
  player: z.object({
    id: Text(128),
    name: Text(128),
    product: Text(128),
    platform: Text(128),
    local: z.boolean().nullable(),
  }),
  user: z.object({ id: Text(64), name: Text(128) }),
  attribution: PlexAttributionSchema,
  placement: z.object({
    deviceKey: Text(64).nullable(),
    location: PlexLocationSchema,
    computerDeviceId: ComputerDeviceIdSchema.nullable(),
  }),
});
export type PlexSession = z.infer<typeof PlexSessionSchema>;

export const PlexObservationSchema = z.object({
  /** `offline` only when the server was provably unreachable, never for "idle". */
  availability: z.enum(['online', 'offline', 'unknown']),
  freshness: z.enum(['fresh', 'stale', 'unknown']),
  reason: z.enum([
    'not_configured',
    'disabled',
    'awaiting_state',
    'live',
    'stale',
    'unreachable',
    'unauthorized',
    'malformed',
    'stopped',
  ]),
  /** Wall time of the read that produced the last change; null while unknown. */
  observedAt: z.number().nonnegative().nullable(),
  /** Empty unless `freshness` is `fresh`; empty then means "unknown". */
  sessions: z.array(PlexSessionSchema).max(MaxSessions),
});
export type PlexObservation = z.infer<typeof PlexObservationSchema>;

export function unknownPlexObservation(
  reason: PlexObservation['reason'] = 'not_configured',
): PlexObservation {
  return {
    availability: 'unknown',
    freshness: 'unknown',
    reason,
    observedAt: null,
    sessions: [],
  };
}

/** What a controller consumes; same shape as the artwork palette sources. */
export interface PlexPlaybackSource {
  current(): PlexObservation;
  subscribe(listener: () => void): () => void;
}

// --- Configuration -----------------------------------------------------------

const PlexUserConfigSchema = z
  .object({
    /** Plex's numeric user id, as `plex-sessions` prints it. */
    id: z
      .string()
      .regex(/^[0-9]{1,20}$/)
      .optional(),
    /** The Plex user's name (title), matched case-insensitively. */
    name: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(64),
    own: z.boolean(),
  })
  .strict()
  .refine((user) => user.id !== undefined || user.name !== undefined, {
    message: 'a Plex user needs an id or a name to match',
  });

const PlexDeviceConfigSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
    label: z.string().trim().min(1).max(64),
    match: z
      .object({
        machineIdentifier: z.string().min(1).max(128).optional(),
        name: z.string().min(1).max(128).optional(),
        product: z.string().min(1).max(128).optional(),
        platform: z.string().min(1).max(128).optional(),
      })
      .strict()
      .refine((match) => Object.values(match).some((v) => v !== undefined), {
        message: 'a device match needs at least one field',
      }),
    location: z.enum(['room', 'elsewhere']),
    /** The computer this player runs on, as configured in mqtt.computers. */
    computerDeviceId: ComputerDeviceIdSchema.optional(),
  })
  .strict();

export const PlexConfigSchema = z
  .object({
    baseUrl: z.string().superRefine((value, context) => {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        context.addIssue({
          code: 'custom',
          message: 'baseUrl must be a valid URL',
        });
        return;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:')
        context.addIssue({
          code: 'custom',
          message: 'baseUrl must use HTTP or HTTPS',
        });
      if (url.username || url.password || url.search || url.hash)
        context.addIssue({
          code: 'custom',
          message: 'baseUrl cannot contain credentials, a query, or a fragment',
        });
      if (url.pathname !== '/')
        context.addIssue({
          code: 'custom',
          message: 'baseUrl must be the server root, without a path',
        });
    }),
    /** Name of the environment variable holding the token, never the token. */
    tokenEnv: EnvironmentNameSchema,
    /** Lugn's own Plex client id; derived from the host name when omitted. */
    clientIdentifier: z
      .string()
      .regex(/^[A-Za-z0-9._-]{8,64}$/)
      .optional(),
    /**
     * Longest the last confirmation may be before the observation turns stale.
     * Must exceed the slowest fallback poll (60 s).
     */
    maxAgeMs: z.number().int().min(90_000).max(900_000).default(180_000),
    /** Unlisted users are `other`; without any list attribution is `unknown`. */
    users: z.array(PlexUserConfigSchema).max(32).default([]),
    /** First matching device wins; an unmatched player has unknown placement. */
    devices: z.array(PlexDeviceConfigSchema).max(32).default([]),
    /** Media types left out entirely, for example trailers (`clip`). */
    ignoreMediaTypes: z.array(PlexMediaTypeSchema).max(5).default([]),
    /**
     * Titles and Plex user and player names of sessions that are not provably
     * Lugn's own stay out of room state unless this is set.
     */
    publishOtherDetails: z.boolean().default(false),
  })
  .strict()
  .superRefine((config, context) => {
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const [index, user] of config.users.entries()) {
      if (user.id !== undefined) {
        if (ids.has(user.id))
          context.addIssue({
            code: 'custom',
            path: ['users', index, 'id'],
            message: 'Plex user ids must be unique',
          });
        ids.add(user.id);
      }
      if (user.name !== undefined) {
        const key = user.name.toLowerCase();
        if (names.has(key))
          context.addIssue({
            code: 'custom',
            path: ['users', index, 'name'],
            message: 'Plex user names must be unique',
          });
        names.add(key);
      }
    }
    const deviceIds = new Set<string>();
    for (const [index, device] of config.devices.entries()) {
      if (deviceIds.has(device.id))
        context.addIssue({
          code: 'custom',
          path: ['devices', index, 'id'],
          message: 'Plex device ids must be unique',
        });
      deviceIds.add(device.id);
      const { machineIdentifier, name } = device.match;
      if (
        device.location === 'room' &&
        machineIdentifier === undefined &&
        name === undefined
      )
        context.addIssue({
          code: 'custom',
          path: ['devices', index, 'match'],
          message:
            'a device in the room must match a machineIdentifier or a name, not only a product or platform',
        });
    }
  });
export type PlexConfig = z.output<typeof PlexConfigSchema>;

/**
 * A warning when the token would travel in clear text over a network that is
 * not obviously private; null when the address is HTTPS or private.
 */
export function plexBaseUrlWarning(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  let privateHost: boolean;
  if (v4 !== null) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    privateHost =
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127);
  } else if (host.startsWith('[')) {
    privateHost = host === '[::1]' || /^\[(f[cd]|fe[89ab])/.test(host);
  } else {
    privateHost =
      host === 'localhost' ||
      !host.includes('.') ||
      /\.(local|lan|home|internal|ts\.net)$/.test(host);
  }
  return privateHost
    ? null
    : 'baseUrl uses plain http to a host that is not on a private network; the token would be sent unencrypted. Use https.';
}

/** Lugn's Plex client id when none is configured: stable for one host. */
export function defaultPlexClientIdentifier(hostName: string): string {
  return `lugn-${createHash('sha256').update(`plex:${hostName}`).digest('hex').slice(0, 16)}`;
}

// --- Parsing ----------------------------------------------------------------

const Identifier = z
  .union([z.string(), z.number()])
  .transform((value) => String(value));
const OptionalText = z.string().optional().catch(undefined);
// A number outside the believable range is unknown, never a huge position.
const OptionalNumber = z
  .number()
  .finite()
  .min(-MaxMilliseconds)
  .max(MaxMilliseconds)
  .optional()
  .catch(undefined);

const RawSessionSchema = z.object({
  sessionKey: Identifier.pipe(z.string().min(1).max(64)),
  type: OptionalText,
  title: OptionalText,
  grandparentTitle: OptionalText,
  viewOffset: OptionalNumber,
  duration: OptionalNumber,
  Player: z
    .object({
      machineIdentifier: Identifier.optional().catch(undefined),
      title: OptionalText,
      product: OptionalText,
      platform: OptionalText,
      state: PlexSessionStateSchema,
      local: z.boolean().optional().catch(undefined),
    })
    .optional(),
  User: z
    .object({
      id: Identifier.optional().catch(undefined),
      title: OptionalText,
    })
    .optional(),
});

/** One session as Plex reports it, before attribution and placement. */
export type RawPlexSession = {
  sessionKey: string;
  state: PlexSessionState;
  mediaType: PlexMediaType;
  title: string | null;
  grandparentTitle: string | null;
  viewOffsetMs: number;
  durationMs: number | null;
  player: PlexSession['player'];
  user: PlexSession['user'];
};

function shorten(value: string | undefined, max = TitleLimit) {
  if (value === undefined) return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function mediaType(value: string | undefined): PlexMediaType {
  return value === 'movie' ||
    value === 'episode' ||
    value === 'track' ||
    value === 'clip'
    ? value
    : 'other';
}

/**
 * Reads a `/status/sessions` document. All-or-nothing: a payload with a session
 * Lugn cannot interpret is rejected whole, so an unreadable session never
 * passes for an ended one.
 */
export function parsePlexSessions(
  payload: unknown,
): { sessions: RawPlexSession[] } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const container = (payload as { MediaContainer?: unknown }).MediaContainer;
  if (typeof container !== 'object' || container === null) return null;
  const metadata = (container as { Metadata?: unknown }).Metadata;
  if (metadata === undefined) return { sessions: [] };
  if (!Array.isArray(metadata) || metadata.length > MaxSessions) return null;
  const sessions: RawPlexSession[] = [];
  const keys = new Set<string>();
  for (const item of metadata) {
    const parsed = RawSessionSchema.safeParse(item);
    if (!parsed.success || parsed.data.Player === undefined) return null;
    const raw = parsed.data;
    const player = raw.Player!;
    if (keys.has(raw.sessionKey)) continue;
    keys.add(raw.sessionKey);
    sessions.push({
      sessionKey: raw.sessionKey,
      state: player.state,
      mediaType: mediaType(raw.type),
      title: shorten(raw.title),
      grandparentTitle: shorten(raw.grandparentTitle),
      viewOffsetMs: Math.max(0, Math.round(raw.viewOffset ?? 0)),
      durationMs:
        raw.duration !== undefined && raw.duration > 0
          ? Math.round(raw.duration)
          : null,
      player: {
        id: (player.machineIdentifier ?? '').slice(0, 128),
        name: (shorten(player.title, 128) ?? '').slice(0, 128),
        product: (shorten(player.product, 128) ?? '').slice(0, 128),
        platform: (shorten(player.platform, 128) ?? '').slice(0, 128),
        local: player.local ?? null,
      },
      user: {
        id: (raw.User?.id ?? '').slice(0, 64),
        name: (shorten(raw.User?.title, 128) ?? '').slice(0, 128),
      },
    });
  }
  return { sessions };
}

export type PlexNotification = {
  sessionKey: string;
  state: PlexSessionState;
  viewOffsetMs: number | null;
};

const NotificationSchema = z.object({
  NotificationContainer: z.object({
    type: z.string(),
    PlaySessionStateNotification: z
      .array(
        z.object({
          sessionKey: Identifier.pipe(z.string().min(1).max(64)),
          state: PlexSessionStateSchema,
          viewOffset: OptionalNumber,
        }),
      )
      .max(MaxSessions)
      .optional(),
  }),
});

/**
 * The playback notifications in one websocket frame. Other notification types
 * (activity, timeline, status...) and anything malformed give an empty list;
 * the payload is only a hint to look again, never state.
 */
export function parsePlexNotifications(payload: unknown): PlexNotification[] {
  const parsed = NotificationSchema.safeParse(payload);
  if (!parsed.success || parsed.data.NotificationContainer.type !== 'playing')
    return [];
  return (
    parsed.data.NotificationContainer.PlaySessionStateNotification ?? []
  ).map((entry) => ({
    sessionKey: entry.sessionKey,
    state: entry.state,
    viewOffsetMs:
      entry.viewOffset === undefined
        ? null
        : Math.max(0, Math.round(entry.viewOffset)),
  }));
}

// --- Attribution and placement ----------------------------------------------

export function resolveAttribution(
  user: PlexSession['user'],
  users: PlexConfig['users'],
): PlexSession['attribution'] {
  if (users.length === 0) return 'unknown';
  // A session without any user detail cannot be told apart from a listed user.
  if (user.id === '' && user.name === '') return 'unknown';
  const name = user.name.toLowerCase();
  const match = users.find(
    (candidate) =>
      (candidate.id !== undefined && candidate.id === user.id) ||
      (candidate.name !== undefined &&
        name !== '' &&
        candidate.name.toLowerCase() === name),
  );
  return match === undefined ? 'other' : match.own ? 'own' : 'other';
}

const same = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

export function resolvePlacement(
  player: PlexSession['player'],
  devices: PlexConfig['devices'],
): PlexSession['placement'] {
  for (const device of devices) {
    const { machineIdentifier, name, product, platform } = device.match;
    if (
      (machineIdentifier === undefined || machineIdentifier === player.id) &&
      (name === undefined || same(name, player.name)) &&
      (product === undefined || same(product, player.product)) &&
      (platform === undefined || same(platform, player.platform))
    )
      return {
        deviceKey: device.id,
        location: device.location,
        computerDeviceId: device.computerDeviceId ?? null,
      };
  }
  return { deviceKey: null, location: 'unknown', computerDeviceId: null };
}
