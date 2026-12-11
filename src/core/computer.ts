import { z } from 'zod';
import { DisplayPowerSnapshotSchema } from './display-power.js';

export const ComputerDeviceIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const TextSchema = z.string().max(512);

/** No arbitrary URLs or desktop paths cross the computer artwork contract. */
export const ComputerArtworkSchema = z.discriminatedUnion('provider', [
  z
    .object({
      provider: z.literal('spotify'),
      id: z.string().regex(/^[a-f0-9]{40}$/),
    })
    .strict(),
  z
    .object({
      provider: z.literal('inline'),
      data: z
        .string()
        .max(32768)
        .regex(
          /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
        ),
    })
    .strict(),
]);

export const ComputerMediaSchema = z.object({
  player: TextSchema,
  identity: TextSchema.nullable(),
  desktopEntry: TextSchema.nullable(),
  playback: z.enum(['playing', 'paused', 'stopped', 'unknown']),
  title: TextSchema.nullable(),
  artists: z.array(TextSchema).max(64).nullable(),
  album: TextSchema.nullable(),
  contentType: TextSchema.nullable(),
  artwork: ComputerArtworkSchema.nullable().optional(),
  /** Position at `positionUpdatedAt` (epoch ms); presentation only. */
  positionSeconds: z.number().min(0).optional(),
  durationSeconds: z.number().positive().optional(),
  positionUpdatedAt: z.number().int().nonnegative().optional(),
});

const MillisecondsSchema = z.number().int().nonnegative().nullable();
const SiteKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,23}$/)
  .nullable();
const BrowserCategorySchema = z.enum([
  'video',
  'music',
  'assistant',
  'mail',
  'learning',
  'docs',
  'code',
  'social',
  'search',
  'news',
  'shopping',
  'other',
]);
export type BrowserCategory = z.infer<typeof BrowserCategorySchema>;
const BrowserPageSchema = z.enum([
  'watch',
  'shorts',
  'home',
  'results',
  'channel',
  'playlist',
  'live',
  'other',
]);
const BrowserMediaStateSchema = z.enum([
  'loading',
  'playing',
  'paused',
  'buffering',
  'ended',
]);

/**
 * What the browser extension tells the desktop agent: closed labels only, never
 * an address, title or page text. Times are epoch milliseconds on the
 * desktop's clock, like `observedAt`.
 */
export const ComputerBrowserSchema = z.object({
  name: z.string().regex(/^[a-z0-9_-]{1,24}$/),
  /** When the agent last heard from the extension. */
  updatedAt: z.number().int().nonnegative(),
  focused: z.boolean(),
  windows: z
    .array(
      z.object({
        focused: z.boolean(),
        focusedAt: MillisecondsSchema,
        state: z.enum(['normal', 'maximized', 'fullscreen', 'minimized']),
        tab: z
          .object({
            category: BrowserCategorySchema,
            site: SiteKeySchema,
            page: BrowserPageSchema.nullable(),
            pageAt: MillisecondsSchema,
            activatedAt: MillisecondsSchema,
            audible: z.boolean(),
            visible: z.boolean(),
            media: z
              .object({
                state: BrowserMediaStateSchema,
                stateAt: MillisecondsSchema,
                changedAt: MillisecondsSchema,
                fullscreen: z.boolean(),
                ad: z.boolean(),
                live: z.boolean(),
                interactionAt: MillisecondsSchema,
              })
              .nullable(),
          })
          .nullable(),
      }),
    )
    .max(8),
  background: z
    .array(
      z.object({
        category: BrowserCategorySchema,
        site: SiteKeySchema,
        state: BrowserMediaStateSchema.nullable(),
        audible: z.boolean(),
      }),
    )
    .max(6),
});
export type ComputerBrowser = z.infer<typeof ComputerBrowserSchema>;

/** A window that is on screen, with how much of its output it visibly covers. */
export const ComputerVisibleApplicationSchema = z.object({
  id: TextSchema.nullable(),
  resourceClass: TextSchema.nullable(),
  fullscreen: z.boolean(),
  active: z.boolean(),
  /** Visible share of its screen, 0-100 in steps of 5. */
  sharePercent: z.number().int().min(0).max(100),
  /** Opaque number of the screen it is on; windows with the same one share a screen. */
  output: z.number().int().min(0).max(255).optional(),
});
export type ComputerVisibleApplication = z.infer<
  typeof ComputerVisibleApplicationSchema
>;

/** Machine facts a desktop agent may add. null is unknown, never false. */
export const ComputerDeviceSchema = z.object({
  platform: z.string(),
  form: z.enum(['laptop', 'desktop']).nullable(),
  displayAwake: z.boolean().nullable(),
  lidClosed: z.boolean().nullable(),
  externalDisplays: z.number().int().nonnegative().nullable(),
  powerSource: z.enum(['ac', 'battery']).nullable(),
  batteryPercent: z.number().int().min(0).max(100).nullable(),
  batteryCharging: z.boolean().nullable(),
  /** Age of the last keyboard or pointer input when the agent sampled it. */
  inputIdleMs: z.number().int().nonnegative().nullable(),
  cameraInUse: z.boolean().nullable(),
  microphoneInUse: z.boolean().nullable(),
  atHome: z.boolean().nullable(),
});
export type ComputerDevice = z.infer<typeof ComputerDeviceSchema>;

/** Readings describe the computer, never physical room occupancy or user intent. */
export const ComputerReadingsSchema = z.object({
  networkOnline: z.boolean().nullable(),
  locked: z.boolean().nullable(),
  idle: z.boolean().nullable(),
  activeApplication: z
    .object({ id: TextSchema.nullable(), resourceClass: TextSchema.nullable() })
    .nullable(),
  fullscreen: z.boolean().nullable(),
  audio: z
    .object({
      playing: z.boolean(),
      applications: z.array(TextSchema).max(128),
      roles: z.array(TextSchema).max(128),
    })
    .nullable(),
  media: z.array(ComputerMediaSchema).max(64).nullable(),
  /** Present only when the agent collects it; absent means unknown. */
  device: ComputerDeviceSchema.optional(),
  browser: ComputerBrowserSchema.nullable().optional(),
  visibleApplications: z
    .array(ComputerVisibleApplicationSchema)
    .max(16)
    .nullable()
    .optional(),
});
export type ComputerReadings = z.infer<typeof ComputerReadingsSchema>;

export const ComputerActivitySchema = z.object({
  classification: z.enum([
    'gaming',
    'video',
    'music',
    'desktop',
    'idle',
    'unknown',
  ]),
  source: z.literal('desktop-agent'),
  basis: TextSchema.nullable(),
});

export const ComputerObservationSchema = z.object({
  deviceId: ComputerDeviceIdSchema,
  availability: z.enum(['online', 'offline', 'unknown']),
  freshness: z.enum(['fresh', 'stale', 'unknown']),
  reason: z.enum([
    'awaiting_state',
    'live',
    'retained',
    'stale',
    'offline',
    'broker_disconnected',
    'malformed',
    'stopped',
  ]),
  observedAt: z.number().nonnegative().nullable(),
  receivedAt: z.number().nonnegative().nullable(),
  sessionId: z.string().nullable(),
  sequence: z.number().int().nonnegative().nullable(),
  observed: ComputerReadingsSchema,
  activity: ComputerActivitySchema,
  lastEvent: z
    .object({
      type: z.literal('state_changed'),
      sessionId: z.string(),
      sequence: z.number().int().nonnegative(),
      occurredAt: z.number().nonnegative(),
      receivedAt: z.number().nonnegative(),
    })
    .nullable(),
});
export type ComputerObservation = z.infer<typeof ComputerObservationSchema>;
export const ComputerStateSchema = z.object({
  devices: z.record(ComputerDeviceIdSchema, ComputerObservationSchema),
  /** Display power policy status, present only for computers configured for it. */
  displays: z
    .record(ComputerDeviceIdSchema, DisplayPowerSnapshotSchema)
    .optional(),
});

export function unknownComputerReadings(): ComputerReadings {
  return {
    networkOnline: null,
    locked: null,
    idle: null,
    activeApplication: null,
    fullscreen: null,
    audio: null,
    media: null,
  };
}
