import { MusicVolumeSettingsSchema } from './music-volume-settings.js';
import { ComputerStateSchema } from './computer.js';
import { ContextStateSchema } from './context-fusion.js';
import { PlexObservationSchema, unknownPlexObservation } from './plex.js';
import { z } from 'zod';

export const PresenceSchema = z.enum([
  'occupied',
  'confirmed_empty',
  'unknown',
]);
export type Presence = z.infer<typeof PresenceSchema>;

export const HomePresenceSchema = z.enum(['home', 'away', 'unknown']);
export type HomePresence = z.infer<typeof HomePresenceSchema>;

export const ActorTypeSchema = z.enum([
  'user',
  'automation',
  'routine',
  'physical_remote',
  'home_assistant',
  'agent',
]);
export const ActorSchema = z.object({
  type: ActorTypeSchema,
  id: z.string().optional(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const ProvenanceSchema = z.object({
  actor: ActorSchema,
  source: z.string().optional(),
  requestId: z.string().optional(),
  reason: z.string().optional(),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

export const AutomationHoldSchema = z.object({
  scope: z.enum(['music.playback', 'lighting.activation', 'lighting.property']),
  target: z.string(),
  property: z
    .enum(['power', 'brightness', 'colorTemperature', 'rgb'])
    .optional(),
  intent: z.union([
    z.literal('paused'),
    z.literal('off'),
    z.boolean(),
    z.number(),
    z.tuple([
      z.number().int().min(0).max(255),
      z.number().int().min(0).max(255),
      z.number().int().min(0).max(255),
    ]),
  ]),
  provenance: ProvenanceSchema,
  createdAt: z.number().nonnegative(),
  resetPolicy: z.enum([
    'explicit_playback',
    'room_session_or_explicit_playback',
    'explicit_lighting',
    'lighting_continuity',
  ]),
});
export type AutomationHold = z.infer<typeof AutomationHoldSchema>;

export const LightingProperties = [
  'power',
  'brightness',
  'colorTemperature',
  'rgb',
] as const;
export const LightingPropertySchema = z.enum(LightingProperties);
export type LightingProperty = z.infer<typeof LightingPropertySchema>;

export const LightingValuesSchema = z
  .object({
    power: z.boolean().optional(),
    brightness: z.number().int().min(0).max(100).optional(),
    colorTemperature: z.number().int().min(1000).max(10000).optional(),
    // Either color field selects its mode; a command cannot request both.
    rgb: z
      .tuple([
        z.number().int().min(0).max(255),
        z.number().int().min(0).max(255),
        z.number().int().min(0).max(255),
      ])
      .optional(),
  })
  .refine(
    (values) =>
      values.rgb === undefined || values.colorTemperature === undefined,
    {
      message: 'RGB and color temperature are mutually exclusive',
    },
  );
export type LightingValues = z.infer<typeof LightingValuesSchema>;
/** A vendor color-mode reset; it never carries power or brightness. */
export const GoveeStaticColorSchema = z
  .object({
    rgb: LightingValuesSchema.shape.rgb,
    colorTemperature: LightingValuesSchema.shape.colorTemperature,
  })
  .strict()
  .refine(
    (color) =>
      (color.rgb !== undefined) !== (color.colorTemperature !== undefined),
  );
export type GoveeStaticColor = z.infer<typeof GoveeStaticColorSchema>;

export const SemanticLightingIdSchema = z
  .string()
  .regex(/^lighting\.[a-z0-9][a-z0-9._-]*$/);

export const LightingControlModesSchema = z.record(
  SemanticLightingIdSchema,
  z.enum(['respect_manual', 'enforce']),
);
export type LightingControlModes = z.infer<typeof LightingControlModesSchema>;

export const SemanticSwitchIdSchema = z
  .string()
  .regex(/^switch\.[a-z0-9][a-z0-9._-]*$/);

export const SemanticButtonIdSchema = z
  .string()
  .regex(/^button\.[a-z0-9][a-z0-9._-]*$/);

export const SwitchCommandStatusSchema = z.enum([
  'pending',
  'confirmed',
  'unconfirmed',
  'superseded',
  'failed',
]);
export const SwitchCommandRecordSchema = z.object({
  id: z.string(),
  target: SemanticSwitchIdSchema,
  requested: z.boolean(),
  issuedAt: z.number().nonnegative(),
  status: SwitchCommandStatusSchema,
  provenance: ProvenanceSchema,
  acceptedAt: z.number().nonnegative().optional(),
  confirmedAt: z.number().nonnegative().optional(),
  diagnosticReason: z.string().optional(),
});
export type SwitchCommandRecord = z.infer<typeof SwitchCommandRecordSchema>;

export const DeviceSwitchStateSchema = z.object({
  observed: z.boolean().nullable(),
  requested: z.boolean().nullable(),
  availability: z.enum(['available', 'unavailable']),
  observedAt: z.number().nonnegative().nullable(),
  observedProvenance: ProvenanceSchema.nullable(),
  requestedProvenance: ProvenanceSchema.nullable(),
  latestCommandId: z.string().nullable(),
});
export type DeviceSwitchState = z.infer<typeof DeviceSwitchStateSchema>;

export const SwitchStateSchema = z.object({
  devices: z.record(SemanticSwitchIdSchema, DeviceSwitchStateSchema),
  commands: z.array(SwitchCommandRecordSchema),
});

export const SemanticMusicIdSchema = z
  .string()
  .regex(/^music\.[a-z0-9][a-z0-9._-]*$/);
export const MusicPresetSchema = z.enum(['spotify_dj', 'optical']);
export const MusicTrackStepSchema = z.enum(['next', 'previous']);
export const MusicSeekPositionSchema = z.number().min(0).max(604_800);
export const MusicRequestSchema = z.discriminatedUnion('property', [
  z
    .object({
      property: z.literal('playback'),
      value: z.enum(['playing', 'paused']),
    })
    .strict(),
  z
    .object({ property: z.literal('volume'), value: z.number().min(0).max(1) })
    .strict(),
  z
    .object({ property: z.literal('source'), value: z.string().min(1) })
    .strict(),
  z
    .object({ property: z.literal('preset'), value: MusicPresetSchema })
    .strict(),
  // A one-off action, not a state: the player has no "next" to observe.
  z
    .object({ property: z.literal('track'), value: MusicTrackStepSchema })
    .strict(),
  // Seconds into the playing track. Also a one-off: playback moves on at once.
  z
    .object({ property: z.literal('seek'), value: MusicSeekPositionSchema })
    .strict(),
]);
export type MusicRequest = z.infer<typeof MusicRequestSchema>;
/** A track step or a seek: done once, never retried, no state to hold. */
export type MusicOneOffRequest = Extract<
  MusicRequest,
  { property: 'track' | 'seek' }
>;
export function isOneOffMusicRequest(
  request: MusicRequest,
): request is MusicOneOffRequest {
  return request.property === 'track' || request.property === 'seek';
}
export const MusicFadeRequestSchema = z
  .object({
    target: SemanticMusicIdSchema,
    volume: z.number().min(0).max(1),
    durationMs: z.number().int().min(1_000).max(120_000),
  })
  .strict();
export type MusicFadeRequest = z.infer<typeof MusicFadeRequestSchema>;
export const MusicObservationValuesSchema = z
  .object({
    playback: z.enum(['playing', 'paused', 'idle', 'off', 'unknown']),
    volume: z.number().min(0).max(1).nullable(),
    source: z.string().nullable(),
    title: z.string().nullable(),
    artist: z.string().max(1024).nullable().optional(),
    album: z.string().max(1024).nullable().optional(),
    /** Playback position at `positionUpdatedAt` (epoch ms); clients extrapolate while playing. */
    positionSeconds: z.number().min(0).optional(),
    durationSeconds: z.number().positive().optional(),
    positionUpdatedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type MusicObservationValues = z.infer<
  typeof MusicObservationValuesSchema
>;
export const MusicCommandStatusSchema = z.enum([
  'pending',
  'confirmed',
  'unconfirmed',
  'superseded',
  'failed',
]);
export const MusicRecoveryStopReasonSchema = z.enum([
  'feedback_confirmed',
  'superseded',
  'policy_changed',
  'read_unavailable',
  'read_failed',
  'read_timeout',
  'invalid_readback',
  'reported_unavailable',
  'newer_report',
  'non_retryable',
  'attempt_limit',
  'dispatch_failed',
  'acceptance_pending',
  'deadline',
  'disposed',
]);
export type MusicRecoveryStopReason = z.infer<
  typeof MusicRecoveryStopReasonSchema
>;
export const MusicCommandRecoverySchema = z.object({
  stage: z.enum([
    'awaiting_feedback',
    'verifying',
    'waiting_retry',
    'retrying',
    'matched',
    'stopped',
  ]),
  attemptCount: z.number().int().min(1).max(3),
  lastAttemptAt: z.number().nonnegative(),
  deadlineAt: z.number().nonnegative(),
  nextAttemptAt: z.number().nonnegative().nullable(),
  stopReason: MusicRecoveryStopReasonSchema.nullable(),
  verifiedAt: z.number().nonnegative().optional(),
  reported: MusicObservationValuesSchema.optional(),
});
export const MusicCommandRecordSchema = z.object({
  id: z.string(),
  target: SemanticMusicIdSchema,
  requested: MusicRequestSchema,
  issuedAt: z.number().nonnegative(),
  status: MusicCommandStatusSchema,
  provenance: ProvenanceSchema,
  acceptedAt: z.number().nonnegative().optional(),
  confirmedAt: z.number().nonnegative().optional(),
  diagnosticReason: z.string().optional(),
  recovery: MusicCommandRecoverySchema.optional(),
});
export type MusicCommandRecord = z.infer<typeof MusicCommandRecordSchema>;
export const DeviceMusicStateSchema = z.object({
  observed: MusicObservationValuesSchema,
  requested: z.object({
    playback: z.enum(['playing', 'paused']).optional(),
    volume: z.number().min(0).max(1).optional(),
    source: z.string().optional(),
    preset: MusicPresetSchema.optional(),
    track: MusicTrackStepSchema.optional(),
    seek: MusicSeekPositionSchema.optional(),
  }),
  availability: z.enum(['available', 'unavailable']),
  observedAt: z.number().nonnegative().nullable(),
  observedProvenance: ProvenanceSchema.nullable(),
  allowedSources: z.array(z.string().min(1)),
});
export type DeviceMusicState = z.infer<typeof DeviceMusicStateSchema>;
export const MusicFadeStatusSchema = z.enum([
  'active',
  'settling',
  'completed',
  'cancelled',
  'interrupted',
  'failed',
  'unconfirmed',
]);
export const MusicFadeStateSchema = z.object({
  id: z.string(),
  target: SemanticMusicIdSchema,
  startVolume: z.number().min(0).max(1),
  targetVolume: z.number().min(0).max(1),
  durationMs: z.number().int().positive(),
  startedAt: z.number().nonnegative(),
  expectedVolume: z.number().min(0).max(1),
  observedVolume: z.number().min(0).max(1).nullable(),
  issuedVolume: z.number().min(0).max(1).nullable(),
  status: MusicFadeStatusSchema,
  settlingUntil: z.number().nonnegative().optional(),
  diagnosticReason: z.string().optional(),
});
export type MusicFadeState = z.infer<typeof MusicFadeStateSchema>;
export const MusicVolumeActivityReasonSchema = z.enum([
  'person_count_unknown',
  'manual_hold',
  'automation_disabled',
  'presence_unknown',
  'confirmed_empty',
  'home_away',
  'fade_active',
  'volume_unavailable',
  'active',
]);
export const MusicPlaybackActivityReasonSchema = z.enum([
  'manual_pause',
  'home_away',
  'quiet_hours',
  'presence_unknown',
  'confirmed_empty',
  'player_unavailable',
  'already_playing',
  'computer_not_resumable',
  'short_return_silent',
  'awaiting_new_entry',
]);
export type MusicPlaybackActivityReason = z.infer<
  typeof MusicPlaybackActivityReasonSchema
>;
export const MusicVolumeChangeSchema = z.object({
  volume: z.number().finite().min(0).max(1),
  observedAt: z.number().finite().nonnegative(),
  provenance: ProvenanceSchema,
  attribution: z.enum(['correlated', 'matched', 'external']),
});
export type MusicVolumeChange = z.infer<typeof MusicVolumeChangeSchema>;
export const MusicDecisionSchema = z.object({
  target: SemanticMusicIdSchema,
  at: z.number().finite().nonnegative(),
  reason: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('volume'),
      value: MusicVolumeActivityReasonSchema,
    }),
    z.object({
      kind: z.literal('playback'),
      value: MusicPlaybackActivityReasonSchema,
    }),
  ]),
  owner: z.enum(['manual', 'lugn', 'none']),
  policyEnabled: z.boolean(),
  manualExpiresAt: z.number().finite().nonnegative().nullable(),
  resumeExpiresAt: z.number().finite().nonnegative().nullable(),
});
export type MusicDecision = z.infer<typeof MusicDecisionSchema>;
/** Command/eligibility context; receiver observations remain in music.devices. */
export const ComputerPlaybackRouteSnapshotSchema = z.object({
  active: z.boolean(),
  deviceId: z.string(),
  playback: z.enum(['playing', 'paused', 'unknown']),
  canPause: z.boolean(),
  canResume: z.boolean(),
  canNext: z.boolean().optional(),
  canPrevious: z.boolean().optional(),
  canSeek: z.boolean().optional(),
  pending: z.boolean(),
  lastCommand: MusicCommandRecordSchema.nullable(),
});
export type ComputerPlaybackRouteSnapshot = z.infer<
  typeof ComputerPlaybackRouteSnapshotSchema
>;
export const MusicStateSchema = z.object({
  devices: z.record(SemanticMusicIdSchema, DeviceMusicStateSchema),
  computerPlayback: z
    .record(SemanticMusicIdSchema, ComputerPlaybackRouteSnapshotSchema)
    .optional(),
  commands: z.array(MusicCommandRecordSchema),
  fades: z.record(SemanticMusicIdSchema, MusicFadeStateSchema).default({}),
  volumeChanges: z
    .record(SemanticMusicIdSchema, MusicVolumeChangeSchema)
    .optional(),
  decisions: z.array(MusicDecisionSchema).max(128).optional(),
});
export type MusicState = z.infer<typeof MusicStateSchema>;

const PersistedHumanMusicProvenanceSchema = ProvenanceSchema.extend({
  actor: ActorSchema.strict(),
})
  .strict()
  .refine((provenance) =>
    ['user', 'physical_remote', 'home_assistant'].includes(
      provenance.actor.type,
    ),
  );

export const ManualVolumeHoldSchema = z
  .object({
    volume: z.number().finite().min(0).max(1),
    createdAt: z.number().finite().nonnegative(),
    expiresAt: z.number().finite().nonnegative().nullable(),
    provenance: PersistedHumanMusicProvenanceSchema,
  })
  .strict()
  .refine(
    (hold) => hold.expiresAt === null || hold.expiresAt >= hold.createdAt,
  );
export type ManualVolumeHold = z.infer<typeof ManualVolumeHoldSchema>;

export const MusicPauseIntentSchema = z
  .object({
    // Missing means unbound/legacy Pause; null timestamps mean no confirmed exit.
    sessionBoundary: z
      .object({
        suspendedAt: z.number().finite().nonnegative().nullable(),
        expiresAt: z.number().finite().nonnegative().nullable(),
      })
      .strict()
      .refine((boundary) =>
        boundary.suspendedAt === null
          ? boundary.expiresAt === null
          : boundary.expiresAt !== null &&
            boundary.expiresAt >= boundary.suspendedAt,
      )
      .optional(),
    createdAt: z.number().finite().nonnegative(),
    provenance: PersistedHumanMusicProvenanceSchema,
  })
  .strict();
export type MusicPauseIntent = z.infer<typeof MusicPauseIntentSchema>;

/** Logical intent and absolute continuity deadlines; no observations, commands or fades. */
export const MusicIntentSnapshotSchema = z
  .object({
    version: z.literal(1),
    volumeAutomationEnabled: z.boolean(),
    volumeSettings: MusicVolumeSettingsSchema.optional(),
    volumeSettingsGeneration: z.uuid().optional(),
    temporaryVolumeAutomationRestore: z.boolean().nullable(),
    confirmedAbsence: z.boolean(),
    absenceExpiresAt: z.number().finite().nonnegative().nullable(),
    targets: z.record(
      SemanticMusicIdSchema,
      z
        .object({
          baseline: z.number().finite().min(0).max(1).nullable(),
          baselineSource: z.enum(['user', 'inferred', 'unknown', 'configured']),
          volumeMode: z.enum(['auto', 'manual']).optional(),
          manualReference: z
            .number()
            .finite()
            .min(-1)
            .max(2)
            .nullable()
            .optional(),
          sourceReference: z.number().finite().min(-2).max(2).optional(),
          sourceTrimManaged: z.boolean().optional(),
          passiveManaged: z.boolean().optional(),
          selectorIntent: ManualVolumeHoldSchema.nullable().optional(),
          lastAuthorityIntent: z
            .object({
              mode: z.enum(['auto', 'manual']),
              at: z.number().finite().nonnegative(),
              provenance: PersistedHumanMusicProvenanceSchema,
            })
            .nullable()
            .optional(),
          lastIntentActor: z.enum(['manual', 'lugn', 'unknown']),
          manualVolume: ManualVolumeHoldSchema.nullable(),
          pause: MusicPauseIntentSchema.nullable(),
          playbackReleasedAt: z.number().finite().nonnegative().optional(),
          resumeUntil: z.number().finite().nonnegative(),
        })
        .strict()
        .refine(
          (target) =>
            (target.baseline === null) ===
              (target.baselineSource === 'unknown') &&
            (target.pause === null || target.resumeUntil === 0),
        ),
    ),
  })
  .strict()
  .refine(
    (snapshot) =>
      snapshot.confirmedAbsence === (snapshot.absenceExpiresAt !== null) &&
      Object.values(snapshot.targets).every(
        (target) =>
          snapshot.confirmedAbsence ||
          (target.manualVolume?.expiresAt == null && target.resumeUntil === 0),
      ),
  )
  .refine((snapshot) => {
    const boundaries = Object.values(snapshot.targets).flatMap((target) =>
      target.pause?.sessionBoundary ? [target.pause.sessionBoundary] : [],
    );
    return boundaries.every(
      (boundary) =>
        boundary.expiresAt === boundaries[0]?.expiresAt &&
        boundary.suspendedAt === boundaries[0]?.suspendedAt,
    );
  });
export type MusicIntentSnapshot = z.infer<typeof MusicIntentSnapshotSchema>;

export const PresenceEventSchema = z.object({
  type: z.literal('presence.changed'),
  presence: PresenceSchema,
  personCount: z.number().int().nonnegative().nullable().optional(),
  occurredAt: z.number().nonnegative().optional(),
  source: z.string().optional(),
  /** Local process receipt metadata; never populated from the sensor payload. */
  localReceivedMonotonicAt: z.number().finite().nonnegative().optional(),
});
export type PresenceEvent = z.infer<typeof PresenceEventSchema>;

/** A temporary entry approach signal. It does not assert room occupancy. */
export const PrelightEventSchema = z.object({
  type: z.literal('presence.prelight'),
  active: z.boolean(),
  occurredAt: z.number().nonnegative().optional(),
  source: z.string().optional(),
  /** Local process receipt metadata; never populated from the sensor payload. */
  localReceivedMonotonicAt: z.number().finite().nonnegative().optional(),
});
export type PrelightEvent = z.infer<typeof PrelightEventSchema>;

export const PresenceInputEventSchema = z.union([
  PresenceEventSchema,
  PrelightEventSchema,
]);
export type PresenceInputEvent = z.infer<typeof PresenceInputEventSchema>;

export const GoveeSceneIntentSchema = z
  .object({
    effect: z.string().min(1).max(255).optional(),
    rotation: z
      .object({
        effects: z
          .array(z.string().min(1).max(255))
          .min(2)
          .max(16)
          .refine((effects) => new Set(effects).size === effects.length),
        intervalSeconds: z.number().int().min(15).max(3600),
      })
      .strict()
      .optional(),
    zones: z
      .object({ main: z.boolean(), ring: z.boolean() })
      .strict()
      .refine(
        (zones) => zones.main || zones.ring,
        'Use whole-fixture OFF to disable both zones',
      )
      .optional(),
  })
  .strict()
  .refine(
    (intent) =>
      intent.effect !== undefined ||
      intent.rotation !== undefined ||
      intent.zones !== undefined,
    'An effect, rotation or zone mask is required',
  )
  .refine(
    (intent) => intent.effect === undefined || intent.rotation === undefined,
    'Choose an effect or a rotation',
  );
export type GoveeSceneIntent = z.infer<typeof GoveeSceneIntentSchema>;

export function goveeEffectNames(intent: GoveeSceneIntent): readonly string[] {
  return intent.rotation?.effects ?? (intent.effect ? [intent.effect] : []);
}

export const GoveeCapabilitiesSchema = z.record(
  SemanticLightingIdSchema,
  z
    .object({
      effects: z.array(z.string().min(1).max(255)).max(4096),
      zones: z.boolean(),
      staticColor: z.boolean().optional(),
      colorTemperature: z
        .object({
          min: z.number().int().min(1000).max(10000),
          max: z.number().int().min(1000).max(10000),
        })
        .strict()
        .refine((range) => range.min <= range.max)
        .optional(),
    })
    .strict(),
);
export type GoveeCapabilities = z.infer<typeof GoveeCapabilitiesSchema>;

export const SceneSchema = z
  .object({
    id: z.string().regex(/^scene\.[a-z0-9][a-z0-9._-]*$/),
    name: z.string().min(1),
    lighting: z.record(SemanticLightingIdSchema, LightingValuesSchema),
    govee: z
      .record(SemanticLightingIdSchema, GoveeSceneIntentSchema)
      .optional(),
    /**
     * Marks a scene whose lamps follow live context. The scene's own `lighting`
     * stays the static fallback the room returns to whenever there is nothing
     * to follow.
     */
    dynamic: z.enum(['music', 'adaptive']).optional(),
  })
  .superRefine((scene, context) => {
    for (const [target, intent] of Object.entries(scene.govee ?? {})) {
      const values = scene.lighting[target];
      if (
        !values ||
        values.power !== true ||
        (goveeEffectNames(intent).length > 0 &&
          (values.rgb !== undefined || values.colorTemperature !== undefined))
      )
        context.addIssue({
          code: 'custom',
          path: ['govee', target],
          message:
            'Govee intent requires an included powered lamp; effects cannot include static color',
        });
    }
  });
export type LightingScene = z.infer<typeof SceneSchema>;

export const OwnershipSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('scene'),
    revision: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('override'),
    actor: ActorSchema,
    source: z.string().optional(),
    reason: z.string(),
    createdAt: z.number().nonnegative(),
  }),
]);
export type Ownership = z.infer<typeof OwnershipSchema>;

export const DeviceLightingStateSchema = z.object({
  /** Session-only permission for vendor static color reset; invalidated before OFF. */
  goveeStaticControlId: z.string().optional(),
  /** Requested mode and transport outcome; never claims physical scene feedback. */
  govee: z
    .object({
      intent: GoveeSceneIntentSchema,
      controlId: z.string().optional(),
      /** Session-only rotation step; delivery is not physical scene confirmation. */
      activeEffect: z.string().optional(),
      status: z.enum(['pending', 'sent', 'failed']),
    })
    .optional(),
  /** Session-only ownership by an explicitly selected external effect. */
  externalControl: z
    .object({
      id: z.string(),
      source: z.string(),
      startedAt: z.number().nonnegative(),
      /** Revoked by a confirmed exit, even while logical ownership is retained. */
      canActivate: z.boolean().optional(),
    })
    .optional(),
  observed: LightingValuesSchema,
  baselineDesired: LightingValuesSchema,
  effectiveDesired: LightingValuesSchema,
  ownership: z.partialRecord(LightingPropertySchema, OwnershipSchema),
  availability: z.enum(['available', 'degraded', 'unavailable']),
});
export type DeviceLightingState = z.infer<typeof DeviceLightingStateSchema>;

const PersistedLightingOwnershipSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('scene'),
      revision: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('override'),
      actor: ActorSchema.strict(),
      source: z.string().optional(),
      reason: z.string(),
      createdAt: z.number().finite().nonnegative(),
    })
    .strict(),
]);

/** The durable subset of lighting state. Observations and commands are excluded. */
export const LightingIntentSnapshotSchema = z
  .object({
    /** Preserve all-off semantics after deleting the active preset definition. */
    detachedOffScene: z.literal(true).optional(),
    /** The applied definition can differ from a subsequently edited preset. */
    appliedScene: SceneSchema.safeExtend({
      lighting: z.record(
        SemanticLightingIdSchema,
        LightingValuesSchema.strict(),
      ),
    })
      .strict()
      .optional(),
    activationHolds: z
      .array(
        AutomationHoldSchema.extend({
          scope: z.literal('lighting.activation'),
          target: SemanticLightingIdSchema,
          intent: z.literal('off'),
          resetPolicy: z.literal('explicit_lighting'),
        }).strict(),
      )
      .optional(),
    currentScene: z
      .string()
      .regex(/^scene\.[a-z0-9][a-z0-9._-]*$/)
      .nullable(),
    sceneRevision: z.number().int().nonnegative(),
    continuityExpiresAt: z.number().finite().nonnegative().nullable(),
    devices: z.record(
      SemanticLightingIdSchema,
      z
        .object({
          govee: GoveeSceneIntentSchema.nullable().optional(),
          baselineDesired: LightingValuesSchema.strict(),
          effectiveDesired: LightingValuesSchema.strict(),
          ownership: z.partialRecord(
            LightingPropertySchema,
            PersistedLightingOwnershipSchema,
          ),
        })
        .strict(),
    ),
  })
  .strict();
export type LightingIntentSnapshot = z.infer<
  typeof LightingIntentSnapshotSchema
>;

export const CommandStatusSchema = z.enum([
  'pending',
  'confirmed',
  'superseded',
  'cancelled',
  'invalidated',
  'failed',
]);
export type CommandStatus = z.infer<typeof CommandStatusSchema>;

export const CommandRecordSchema = z.object({
  id: z.string(),
  target: z.string(),
  controller: z.string(),
  revision: z.number().int().nonnegative(),
  desired: LightingValuesSchema,
  issuedAt: z.number().nonnegative(),
  status: CommandStatusSchema,
  source: z.string(),
  requestId: z.string().optional(),
  reason: z.string(),
  actor: ActorSchema,
  confirmedProperties: z.array(LightingPropertySchema),
  confirmedAt: z.number().nonnegative().optional(),
  diagnosticReason: z.string().optional(),
});
export type CommandRecord = z.infer<typeof CommandRecordSchema>;

export const DiagnosticSchema = z.object({
  id: z.number().int().nonnegative(),
  at: z.number().nonnegative(),
  kind: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
});
export type Diagnostic = z.infer<typeof DiagnosticSchema>;

export const FastPathTimingSchema = z.object({
  eventId: z.string(),
  eventReceivedAt: z.number().nonnegative(),
  decisionCompletedAt: z.number().nonnegative().optional(),
  commandDispatchedAt: z.number().nonnegative().optional(),
  feedbackObservedAt: z.number().nonnegative().optional(),
  fullConvergenceAt: z.number().nonnegative().optional(),
  eventToDecisionMs: z.number().finite().nonnegative().optional(),
  eventToFirstDispatchMs: z.number().finite().nonnegative().optional(),
  eventToFirstFeedbackMs: z.number().finite().nonnegative().optional(),
  eventToFullConvergenceMs: z.number().finite().nonnegative().optional(),
});
export type FastPathTiming = z.infer<typeof FastPathTimingSchema>;

export const RoomSessionSchema = z.object({
  id: z.string().uuid(),
  state: z.enum(['active', 'suspended', 'ended']),
  startedAt: z.number().nonnegative(),
  lastActiveAt: z.number().nonnegative(),
  suspendedAt: z.number().nonnegative().nullable(),
  expiresAt: z.number().nonnegative().nullable(),
  endedAt: z.number().nonnegative().nullable(),
});
export type RoomSession = z.infer<typeof RoomSessionSchema>;

export const RoomStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().nonnegative(),
  session: RoomSessionSchema.nullable(),
  presence: z.object({
    state: PresenceSchema,
    personCount: z.number().int().nonnegative().nullable(),
    continuityExpiresAt: z.number().nonnegative().nullable(),
    /**
     * Present only while the sensor reports the room empty but Lugn is
     * deliberately waiting before it acts (the exit grace). The room still
     * reads occupied until then.
     */
    exitPending: z
      .object({
        startedAt: z.number().nonnegative(),
        until: z.number().nonnegative(),
      })
      .optional(),
    home: z.object({
      state: HomePresenceSchema,
      observedAt: z.number().nonnegative().nullable(),
      /** When the state last changed to its current value; null while unknown. */
      since: z.number().nonnegative().nullable().optional(),
      /**
       * When the resident last came home, that is `away` followed by `home`.
       * A first observation after a restart is not an arrival. Cleared when
       * the resident leaves.
       */
      arrivedAt: z.number().nonnegative().nullable().optional(),
    }),
  }),
  lighting: z.object({
    currentScene: z.string().nullable(),
    sceneRevision: z.number().int().nonnegative(),
    devices: z.record(z.string(), DeviceLightingStateSchema),
  }),
  switches: SwitchStateSchema,
  music: MusicStateSchema,
  computer: ComputerStateSchema.default({ devices: {} }),
  /** Fused multi-device context; `mode` is `off` unless fusion is configured. */
  context: ContextStateSchema.default({ mode: 'off', estimate: null }),
  /** Plex playback; ephemeral, so it is never restored from saved state. */
  plex: PlexObservationSchema.default(unknownPlexObservation()),
  intent: z
    .object({ holds: z.array(AutomationHoldSchema) })
    .default({ holds: [] }),
  commands: z.array(CommandRecordSchema),
  diagnostics: z.array(DiagnosticSchema),
  timings: z.array(FastPathTimingSchema),
});
export type RoomState = z.infer<typeof RoomStateSchema>;

export const StateUpdateSchema = z.object({
  revision: z.number().int().positive(),
  at: z.number().nonnegative(),
  domains: z.array(
    z.enum([
      'presence',
      'session',
      'lighting',
      'switches',
      'music',
      'computer',
      'context',
      'plex',
      'intent',
      'commands',
      'diagnostics',
      'timings',
    ]),
  ),
  patch: z.object({
    presence: RoomStateSchema.shape.presence.optional(),
    session: RoomStateSchema.shape.session.optional(),
    lighting: RoomStateSchema.shape.lighting.optional(),
    switches: RoomStateSchema.shape.switches.optional(),
    music: RoomStateSchema.shape.music.optional(),
    computer: RoomStateSchema.shape.computer.removeDefault().optional(),
    context: RoomStateSchema.shape.context.removeDefault().optional(),
    plex: RoomStateSchema.shape.plex.removeDefault().optional(),
    intent: RoomStateSchema.shape.intent.removeDefault().optional(),
    commands: RoomStateSchema.shape.commands.optional(),
    diagnostics: RoomStateSchema.shape.diagnostics.optional(),
    timings: RoomStateSchema.shape.timings.optional(),
  }),
});
export type StateUpdate = z.infer<typeof StateUpdateSchema>;
