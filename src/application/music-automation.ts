import {
  calculateMusicVolume,
  defaultMusicVolumeSettings,
  MusicVolumeSettingsSchema,
  type MusicVolumeSettings,
  volumeReached,
} from '../core/music-volume-settings.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import { AutomationHolds, isHumanActor } from '../core/automation-holds.js';
import type {
  DeviceMusicState,
  HomePresence,
  MusicFadeRequest,
  MusicRequest,
  Presence,
  Provenance,
  MusicIntentSnapshot,
  MusicCommandRecord,
  ManualVolumeHold,
  RoomSession,
} from '../core/schemas.js';
import type { MusicFadeLifecycleEvent } from './music-controller.js';
import type { ComputerPlaybackControl } from './computer-playback-controller.js';
import { z } from 'zod';
import {
  AutomationHoldSchema,
  ManualVolumeHoldSchema,
  MusicVolumeActivityReasonSchema,
  MusicPlaybackActivityReasonSchema,
  SemanticMusicIdSchema,
  ProvenanceSchema,
} from '../core/schemas.js';

const automationActor = { type: 'automation' as const, id: 'lugn.music' };
const musicContinuityMs = 20 * 60_000;
// The controller steps in 0.02 and needs 250 ms per step. Smaller moves are one
// exact command; larger ones take at least 3 s and at most 30 s.
const POLICY_FADE_STEP = 0.02;
const POLICY_FADE_STEP_MS = 400;
const MIN_POLICY_FADE_DISTANCE = 0.03;
const MIN_POLICY_FADE_MS = 3_000;
const MAX_POLICY_FADE_MS = 30_000;

/**
 * A fade destination sits on whole percent: a player that truncates (the WiiM
 * through Home Assistant) would report a fractional last step below it, which a
 * fade step cannot tell apart from a human landing on the truncated value.
 */
function fadeDestination(volume: number): number {
  return Math.round(volume * 100) / 100;
}

type VolumePlan = {
  desired: number;
  hold: ManualVolumeHold | undefined;
  sourceManaged: boolean;
  operation:
    'set room volume' | 'set passive room volume' | 'set source volume';
};

export const VolumeAuthorityRequestSchema = z
  .object({ target: SemanticMusicIdSchema, mode: z.enum(['auto', 'manual']) })
  .strict();
export type VolumeAuthorityRequest = z.infer<
  typeof VolumeAuthorityRequestSchema
>;
export const VolumeAuthorityBlockReasonSchema = z.enum([
  'volume_unavailable',
  'volume_pending',
  'fade_active',
]);
export type VolumeAuthorityBlockReason = z.infer<
  typeof VolumeAuthorityBlockReasonSchema
>;

export class VolumeAuthorityError extends Error {
  constructor(
    readonly code: VolumeAuthorityBlockReason | 'human_actor_required',
  ) {
    super(code);
  }
}
const VolumeAuthorityIntentSchema = z.object({
  mode: z.enum(['auto', 'manual']),
  at: z.number().finite().nonnegative(),
  provenance: ProvenanceSchema,
});

type ActiveFade = {
  id: string;
  startVolume: number;
  targetVolume: number;
  isUser: boolean;
  manualRevision: number;
  manualPersonOffset: number;
  /** Set only for a fade the volume policy itself began. */
  policy?: { operation: VolumePlan['operation']; targetVolume: number };
};

export type { ManualVolumeHold } from '../core/schemas.js';

export type VolumeActivityReason = z.infer<
  typeof MusicVolumeActivityReasonSchema
>;
export const MusicPlaybackPolicySnapshotSchema = z.object({
  activityReason: MusicPlaybackActivityReasonSchema,
  /** Eligible for the next fresh entry, not permission to start immediately. */
  entryEligible: z.boolean(),
  quietHours: z.boolean(),
  manualPause: AutomationHoldSchema.nullable(),
  resumeExpiresAt: z.number().finite().nonnegative().nullable(),
});
export type MusicPlaybackPolicySnapshot = z.infer<
  typeof MusicPlaybackPolicySnapshotSchema
>;

export const MusicVolumePolicySnapshotSchema = z.object({
  activeOwner: z.enum(['manual', 'lugn', 'none']),
  lastIntentActor: z.enum(['manual', 'lugn', 'unknown']),
  policyEnabled: z.boolean(),
  policyActive: z.boolean(),
  activityReason: MusicVolumeActivityReasonSchema,
  manualHold: ManualVolumeHoldSchema.nullable(),
  selectorIntent: ManualVolumeHoldSchema.nullable(),
  lastAuthorityIntent: VolumeAuthorityIntentSchema.nullable(),
  authorityControlBlocked: VolumeAuthorityBlockReasonSchema.nullable(),
  controller: z.enum(['you', 'lugn']),
  automatic: z.boolean(),
  mode: z.enum(['auto', 'manual']),
  configuredBaseline: z.number(),
  manualReference: z.number().nullable(),
  passiveReductionActive: z.boolean(),
  baselineSource: z.enum(['user', 'inferred', 'unknown', 'configured']),
  baseline: z.number().nullable(),
  target: z.number().nullable(),
  effectiveTarget: z.number().nullable(),
  dailyOffset: z.number(),
  personOffset: z.number(),
  sourceOffset: z.number(),
  source: z.string().nullable(),
});
export type MusicVolumePolicySnapshot = z.infer<
  typeof MusicVolumePolicySnapshotSchema
>;

export type MusicAutomationOptions = {
  targets: string[];
  volumeSettings?: MusicVolumeSettings;
  volumeSettingsGeneration?: string;
  clock: Clock;
  holds?: AutomationHolds;
  getState: (target: string) => DeviceMusicState;
  getCommands: () => readonly MusicCommandRecord[];
  sourceForVolumeTrim?: (
    target: string,
    allowSettling?: boolean,
  ) => string | null;
  computerPlayback?: Pick<
    ComputerPlaybackControl,
    'handles' | 'getPlayback' | 'canResume' | 'needsInputOpen'
  >;
  openComputerInput?: (
    target: string,
    provenance: Provenance,
  ) => Promise<unknown>;
  request: (
    target: string,
    request: MusicRequest,
    provenance: Provenance,
  ) => Promise<unknown>;
  onError?: (target: string, operation: string) => void;
  cancelAutomaticFade?: (target: string) => void;
  /** Begin an attributed, bounded volume fade on the player's behalf. */
  startAutomaticFade?: (
    request: MusicFadeRequest,
    provenance: Provenance,
  ) => unknown;
  /** Set false to send every policy volume as one exact command. */
  automaticFades?: boolean;
  onChange?: () => void;
  onPauseReleased?: (target: string, endedAt: number) => void;
  onPolicyTick?: () => void;
  authorityControlBlocked?: (
    target: string,
  ) => VolumeAuthorityBlockReason | null;
};

/** Presence-driven playback and volume policy for configured room players. */
export class MusicAutomation {
  // Bolt optimization: Cache Intl object to avoid recreating it on frequent class method calls
  private readonly timeFormat = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Stockholm',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  private session: RoomSession | null = null;
  private readonly pauseSessions = new Map<
    string,
    Pick<RoomSession, 'id' | 'expiresAt' | 'suspendedAt'>
  >();
  private readonly restoredVisitPauses = new Set<string>();
  private readonly playbackReleasedAt = new Map<string, number>();
  private readonly manualReferences = new Map<string, number>();
  private readonly sourceReferences = new Map<string, number>();
  private readonly sourceTrimManaged = new Set<string>();
  private reconcilingSource = false;
  private readonly sourceReconciliation = new Map<string, string>();
  private readonly passiveManaged = new Map<string, boolean>();
  private readonly volumeControllers = new Map<string, 'you' | 'lugn'>();
  private readonly resumeUntil = new Map<string, number>();
  private readonly receiverPauses = new Map<
    string,
    { source: string; commandId: string; deadline: number }
  >();
  private readonly pendingReturns = new Set<string>();
  private readonly deferredComputerPauses = new Map<string, number>();
  private readonly activeFades = new Map<string, ActiveFade>();
  private pendingPolicyFade: {
    target: string;
    operation: VolumePlan['operation'];
    targetVolume: number;
  } | null = null;
  private readonly manualVolumeHolds = new Map<string, ManualVolumeHold>();
  private readonly authorityIntents = new Map<
    string,
    z.infer<typeof VolumeAuthorityIntentSchema>
  >();
  private readonly selectorIntents = new Map<string, ManualVolumeHold>();
  private readonly manualRevisions = new Map<string, number>();
  private absenceExpiresAt: number | null = null;
  private readonly holds: AutomationHolds;
  private timer: TimerHandle | undefined;
  private volumeAbsenceTimer: TimerHandle | undefined;
  private presence: Presence = 'unknown';
  private homePresence: HomePresence = 'unknown';
  private personCount: number | null = null;
  private volumeAutomationEnabled = true;
  private volumeSettings = structuredClone(defaultMusicVolumeSettings);
  private volumeSettingsGeneration: string | undefined;
  private disposed = false;
  private lastConfirmedPresence: Presence = 'unknown';
  private restoredAbsenceAwaitingPresence = false;
  private readonly restoredPlaybackContinuityTargets = new Set<string>();
  private readonly recoveryRevision = { volume: 0, playback: 0 };

  constructor(private readonly options: MusicAutomationOptions) {
    this.holds = options.holds ?? new AutomationHolds(options.clock);
    this.volumeSettingsGeneration = options.volumeSettingsGeneration;
    if (options.volumeSettings) {
      this.volumeSettings = MusicVolumeSettingsSchema.parse(
        options.volumeSettings,
      );
      this.validateVolumeSettings(this.volumeSettings);
      this.volumeAutomationEnabled = this.volumeSettings.enabled;
    }
  }

  handlePresence(
    _previous: Presence,
    presence: Presence,
    personCount: number | null,
  ): void {
    if (this.disposed) return;
    if (this.presence !== presence || this.personCount !== personCount) {
      this.recoveryRevision.volume++;
    }
    if (this.presence !== presence) this.recoveryRevision.playback++;
    this.presence = presence;
    this.personCount = personCount;

    const lastConfirmedBeforeEvent = this.lastConfirmedPresence;
    if (presence === 'confirmed_empty') {
      this.lastConfirmedPresence = 'confirmed_empty';
      const newConfirmedAbsence =
        lastConfirmedBeforeEvent !== 'confirmed_empty';
      if (newConfirmedAbsence) {
        this.receiverPauses.clear();
        this.pendingReturns.clear();
        this.absenceExpiresAt = this.options.clock.now() + musicContinuityMs;
        this.armVolumeAbsenceExpiry();
      }
      if (newConfirmedAbsence || this.restoredAbsenceAwaitingPresence) {
        this.restoredAbsenceAwaitingPresence = false;
        for (const target of this.options.targets) {
          const wasPlaying = this.isPlaying(target);
          if (newConfirmedAbsence)
            this.resumeUntil.set(
              target,
              wasPlaying && !this.holds.blocks('music.playback', target)
                ? this.options.clock.now() + musicContinuityMs
                : 0,
            );
          if (this.options.computerPlayback?.handles(target)) {
            const playback = this.options.computerPlayback.getPlayback(target);
            if (
              playback === 'unknown' &&
              this.absenceExpiresAt !== null &&
              this.absenceExpiresAt > this.options.clock.now()
            )
              this.deferredComputerPauses.set(target, this.absenceExpiresAt);
            if (playback !== 'playing') continue;
          }
          if (wasPlaying || !this.restoredPlaybackContinuityTargets.has(target))
            this.send(
              target,
              { property: 'playback', value: 'paused' },
              'pause',
            );
        }
      }
      this.cancelTimer();
      this.cancelAutomaticFades();
      return;
    }

    if (presence === 'occupied') {
      this.expireManualVolumeForAbsence();
      this.cancelVolumeAbsenceTimer();
      this.deferredComputerPauses.clear();
      this.restoredAbsenceAwaitingPresence = false;
      this.lastConfirmedPresence = 'occupied';
      // Unknown samples do not erase the last confirmed room transition.
      const returningFromEmpty = lastConfirmedBeforeEvent === 'confirmed_empty';
      if (returningFromEmpty) {
        for (const target of this.options.targets) {
          const action = this.entryAction(target);
          if (action === 'resume') {
            this.send(
              target,
              { property: 'playback', value: 'playing' },
              'resume',
            );
          } else if (
            action === null &&
            this.automaticPlaybackAllowed(target) &&
            this.receiverPausePending(target)
          ) {
            this.pendingReturns.add(target);
          } else if (action === 'preset') {
            this.send(
              target,
              { property: 'preset', value: 'spotify_dj' },
              'start Spotify DJ preset',
            );
          } else if (action === 'open_input') {
            void this.options
              .openComputerInput?.(target, {
                actor: automationActor,
                source: 'presence_music_automation',
                reason: 'open computer input',
              })
              .catch(() =>
                this.options.onError?.(target, 'open computer input'),
              );
          }
        }
      }
      this.absenceExpiresAt = null;
      this.restoredPlaybackContinuityTargets.clear();
      this.applyVolumePolicy();
      if (this.homePresence === 'away' || !this.volumeAutomationEnabled)
        this.cancelTimer();
      else this.scheduleNextMinute();
      return;
    }

    this.pendingReturns.clear();
    this.cancelTimer();
    this.cancelAutomaticFades();
  }

  handleHomePresence(homePresence: HomePresence): void {
    if (this.disposed) return;
    if (this.homePresence !== homePresence) {
      this.pendingReturns.clear();
      this.deferredComputerPauses.clear();
      this.recoveryRevision.volume++;
      this.recoveryRevision.playback++;
    }
    this.homePresence = homePresence;
    if (homePresence === 'away') {
      for (const target of this.options.targets) {
        if (this.isPlaying(target))
          this.send(
            target,
            { property: 'playback', value: 'paused' },
            'pause while away',
          );
      }
      this.cancelTimer();
      this.cancelAutomaticFades();
      return;
    }
    if (this.presence === 'occupied') {
      this.applyVolumePolicy();
      if (this.volumeAutomationEnabled) this.scheduleNextMinute();
    }
  }

  /** Human volume intent owns volume independently from explicit Pause. */
  noteExplicitRequest(
    target: string,
    request: MusicRequest,
    provenance: Provenance,
  ): void {
    if (
      isHumanActor(provenance.actor) &&
      ['source', 'preset', 'playback'].includes(request.property)
    ) {
      this.receiverPauses.delete(target);
      this.pendingReturns.delete(target);
    }
    if (
      request.property === 'source' ||
      request.property === 'preset' ||
      (request.property === 'playback' && isHumanActor(provenance.actor))
    )
      this.deferredComputerPauses.delete(target);
    if (request.property === 'volume' && isHumanActor(provenance.actor)) {
      this.claimManualVolume(target, request.value, provenance);
    } else if (
      request.property === 'volume' &&
      !this.getManualVolumeHold(target)
    ) {
      this.volumeControllers.set(target, 'lugn');
    } else if (
      request.property === 'playback' &&
      isHumanActor(provenance.actor)
    ) {
      if (request.value === 'paused') {
        this.setManualPause(target, provenance);
      } else this.clearManualPause(target);
    } else if (
      request.property === 'preset' &&
      isHumanActor(provenance.actor)
    ) {
      this.clearManualPause(target);
    }
  }

  /** Record the user's intended destination while a bounded volume fade runs. */
  noteExplicitFade(request: MusicFadeRequest, provenance: Provenance): void {
    if (
      this.disposed ||
      !Number.isFinite(request.volume) ||
      !Number.isFinite(request.durationMs) ||
      request.durationMs < 0
    )
      return;

    const activeFade = this.activeFades.get(request.target);
    if (!activeFade) return;
    activeFade.targetVolume = request.volume;
    activeFade.isUser = isHumanActor(provenance.actor);
  }

  /** Follow the controller's actual fade lifetime, including settling and terminal paths. */
  handleFadeLifecycle(event: MusicFadeLifecycleEvent): void {
    if (this.disposed) return;
    if (event.phase === 'started') {
      const isUser = isHumanActor(event.provenance.actor);
      if (isUser)
        this.claimManualVolume(
          event.target,
          event.state.targetVolume,
          event.provenance,
        );
      // A passive fade under a human hold stays the human's selected mode.
      else if (!this.getManualVolumeHold(event.target))
        this.volumeControllers.set(event.target, 'lugn');
      const policy =
        !isUser && this.pendingPolicyFade?.target === event.target
          ? {
              operation: this.pendingPolicyFade.operation,
              targetVolume: this.pendingPolicyFade.targetVolume,
            }
          : undefined;
      this.activeFades.set(event.target, {
        id: event.state.id,
        startVolume: event.state.startVolume,
        targetVolume: event.state.targetVolume,
        isUser,
        manualRevision: this.manualRevisions.get(event.target) ?? 0,
        manualPersonOffset: this.manualAdjustmentOffset(event.target),
        ...(policy === undefined ? {} : { policy }),
      });
      return;
    }

    const activeFade = this.activeFades.get(event.target);
    if (!activeFade || activeFade.id !== event.state.id) return;
    this.activeFades.delete(event.target);
    // A source transition can carry the receiver's native volume restore.
    // It must not replace the user's neutral fade destination with that value.
    if (event.state.diagnosticReason === 'Source changed') return;
    // An interrupted/superseded automatic fade cannot commit its stale actual
    // volume over newer human intent. External intent can also replace a user fade.
    if (
      activeFade.manualRevision !==
      (this.manualRevisions.get(event.target) ?? 0)
    )
      return;
    const terminalVolume =
      event.state.status === 'completed'
        ? activeFade.targetVolume
        : event.actualVolume;
    if (terminalVolume === null) return;

    if (activeFade.isUser) {
      const hold = this.getManualVolumeHold(event.target);
      if (hold) {
        hold.volume = terminalVolume;
        this.manualReferences.set(
          event.target,
          terminalVolume - activeFade.manualPersonOffset,
        );
      }
      this.volumeControllers.set(event.target, 'you');
    }
  }

  /** Preserve a physical pause so room re-entry cannot restart music over it. */
  noteExternalPlaybackChange(
    target: string,
    playback: DeviceMusicState['observed']['playback'],
    provenance: Provenance = {
      actor: { type: 'home_assistant' },
      source: 'external_observation',
    },
    changedAt?: number,
  ): void {
    if (this.disposed) return;
    this.receiverPauses.delete(target);
    this.pendingReturns.delete(target);
    if (playback === 'playing') {
      this.clearManualPause(target);
      return;
    }
    if (playback === 'paused') {
      this.setManualPause(target, provenance, changedAt);
    }
  }

  private setManualPause(
    target: string,
    provenance: Provenance,
    changedAt?: number,
  ): void {
    this.holds.set('music.playback', target, provenance);
    this.pauseSessions.delete(target);
    this.restoredVisitPauses.delete(target);
    this.resumeUntil.set(target, 0);
    if (
      this.session &&
      (this.session.state === 'active' ||
        (this.session.state === 'suspended' &&
          changedAt !== undefined &&
          this.session.suspendedAt !== null &&
          changedAt < this.session.suspendedAt))
    )
      this.bindPause(target, this.session);
  }

  private clearManualPause(target: string): void {
    this.holds.clear('music.playback', target);
    this.pauseSessions.delete(target);
    this.restoredVisitPauses.delete(target);
  }

  private bindPause(target: string, session: RoomSession): void {
    this.pauseSessions.set(target, {
      id: session.id,
      expiresAt: session.expiresAt,
      suspendedAt: session.suspendedAt,
    });
    this.holds.scopeMusicPauseToSession(target);
  }

  /** The room lifecycle alone owns visit expiry, including recovered boundaries. */
  handleRoomSession(session: RoomSession): void {
    this.session = session;
    for (const target of this.options.targets) {
      if (this.restoredVisitPauses.delete(target))
        this.bindPause(target, session);
      const binding = this.pauseSessions.get(target);
      if (session.state === 'ended') {
        if (binding?.id !== session.id) continue;
        this.clearManualPause(target);
        const endedAt = session.endedAt!;
        this.playbackReleasedAt.set(target, endedAt);
        this.options.onPauseReleased?.(target, endedAt);
      } else if (
        binding?.id === session.id ||
        (session.state === 'active' &&
          this.holds.blocks('music.playback', target))
      ) {
        this.bindPause(target, session);
      }
    }
  }

  /** External human intent changes only the manual reference. */
  noteExternalVolumeChange(
    target: string,
    volume: number,
    provenance: Provenance = {
      actor: { type: 'home_assistant' },
      source: 'external_observation',
    },
  ): void {
    if (this.disposed || !Number.isFinite(volume)) return;
    this.claimManualVolume(target, volume, provenance);
  }

  getVolumePolicySnapshot(target: string): MusicVolumePolicySnapshot {
    const offsets = this.currentOffsets();
    const baseline = this.configuredBaseline(target);
    const targetVolume = this.calculateVolume(baseline ?? null, target).target;
    const activityReason = this.volumeActivityReason(target, baseline);
    const automatic = activityReason === 'active';
    const hold = this.getManualVolumeHold(target);
    const activeFade = this.activeFades.get(target);
    return {
      activeOwner:
        hold || activeFade?.isUser
          ? 'manual'
          : automatic || activeFade
            ? 'lugn'
            : 'none',
      lastIntentActor:
        this.volumeControllers.get(target) === 'you'
          ? 'manual'
          : this.volumeControllers.has(target)
            ? 'lugn'
            : 'unknown',
      policyEnabled: this.volumeAutomationEnabled,
      policyActive: automatic,
      activityReason,
      manualHold: hold ? structuredClone(hold) : null,
      selectorIntent: structuredClone(this.selectorIntents.get(target) ?? null),
      lastAuthorityIntent: structuredClone(
        this.authorityIntents.get(target) ?? null,
      ),
      authorityControlBlocked:
        this.options.authorityControlBlocked?.(target) ?? null,
      controller: hold || activeFade?.isUser ? 'you' : 'lugn',
      automatic,
      mode: hold ? 'manual' : 'auto',
      configuredBaseline: baseline,
      manualReference: hold ? this.manualReference(target, hold) : null,
      passiveReductionActive:
        !!hold &&
        this.passiveOffset() !== 0 &&
        this.volumeAutomationEnabled &&
        this.presence === 'occupied' &&
        this.homePresence !== 'away' &&
        !activeFade &&
        this.options.getState(target).observed.volume !== null &&
        this.options.getState(target).availability === 'available',
      baselineSource: 'configured',
      baseline,
      target: targetVolume,
      effectiveTarget:
        activeFade?.targetVolume ??
        (hold ? this.manualTarget(target, hold) : null) ??
        (automatic
          ? targetVolume
          : this.isSourceVolumeManaged(target)
            ? this.sourceOnlyTarget(target)
            : null),
      dailyOffset: offsets.daily,
      personOffset: offsets.person,
      sourceOffset: this.sourceOffset(target),
      source: this.options.sourceForVolumeTrim?.(target) ?? null,
    };
  }

  /** Enabling policy preserves each player's independently selected mode. */
  setVolumeAutomationEnabled(enabled: boolean): void {
    if (this.disposed || this.volumeAutomationEnabled === enabled) return;
    this.recoveryRevision.volume++;
    if (!enabled) this.captureSourceReferences();
    this.volumeAutomationEnabled = enabled;
    if (!enabled) {
      this.cancelTimer();
      this.cancelAutomaticFades();
      return;
    }
    if (this.presence === 'occupied' && this.homePresence !== 'away') {
      this.applyVolumePolicy();
      this.scheduleNextMinute();
    }
  }

  getVolumeSettings(): MusicVolumeSettings {
    return {
      ...structuredClone(this.volumeSettings),
      enabled: this.volumeAutomationEnabled,
    };
  }

  /** Saving policy preferences never hands back manual authority or touches playback. */
  applyVolumeSettings(
    input: MusicVolumeSettings,
    generation?: string,
    preserveEnableIntent = false,
  ): void {
    const settings = MusicVolumeSettingsSchema.parse(input);
    this.validateVolumeSettings(settings);
    this.cancelAutomaticFades();
    this.recoveryRevision.volume++;
    if (
      this.volumeAutomationEnabled &&
      !settings.enabled &&
      !preserveEnableIntent
    )
      this.captureSourceReferences();
    this.volumeSettings = settings;
    this.volumeSettingsGeneration = generation;
    if (!preserveEnableIntent) this.volumeAutomationEnabled = settings.enabled;
    this.reconcilePassiveRestoration();
    this.reconcileSourceVolume();
    this.cancelTimer();
    this.applyVolumePolicy();
    if (
      this.volumeAutomationEnabled &&
      this.presence === 'occupied' &&
      this.homePresence !== 'away'
    )
      this.scheduleNextMinute();
  }

  /** A durable per-player selector never rewrites automatic base or playback. */
  setVolumeAuthority(
    request: VolumeAuthorityRequest,
    provenance: Provenance,
  ): void {
    this.authorityIntents.set(request.target, {
      mode: request.mode,
      at: this.options.clock.now(),
      provenance: structuredClone(provenance),
    });
    this.manualRevisions.set(
      request.target,
      (this.manualRevisions.get(request.target) ?? 0) + 1,
    );
    if (request.mode === 'manual') {
      // Selecting Manual again must not weaken an actual volume adjustment.
      const adjustment = this.manualVolumeHolds.get(request.target);
      if (adjustment && this.absenceExpiresAt !== null)
        adjustment.createdAt = this.options.clock.now();
      if (
        !adjustment ||
        (adjustment.expiresAt !== null &&
          adjustment.expiresAt <= this.options.clock.now())
      ) {
        this.selectorIntents.set(request.target, {
          volume: this.options.getState(request.target).observed.volume!,
          createdAt: this.options.clock.now(),
          expiresAt: null,
          provenance: structuredClone(provenance),
        });
        this.manualReferences.set(
          request.target,
          this.options.getState(request.target).observed.volume! -
            this.manualAdjustmentOffset(request.target),
        );
        this.passiveManaged.set(
          request.target,
          this.manualPersonOffset(request.target) !== 0,
        );
      }
    } else {
      this.selectorIntents.delete(request.target);
      this.manualVolumeHolds.delete(request.target);
      this.manualReferences.delete(request.target);
      this.passiveManaged.delete(request.target);
      this.applyVolumePolicy(request.target);
    }
    this.armVolumeAbsenceExpiry();
  }

  get isVolumeAutomationEnabled(): boolean {
    return this.volumeAutomationEnabled;
  }

  getPlaybackPolicySnapshot(target: string): MusicPlaybackPolicySnapshot {
    const manualPause =
      this.holds
        .snapshot()
        .find(
          (hold) => hold.scope === 'music.playback' && hold.target === target,
        ) ?? null;
    const quietHours = this.isQuietHours();
    const action = this.entryAction(target);
    const activityReason = manualPause
      ? 'manual_pause'
      : this.homePresence === 'away'
        ? 'home_away'
        : quietHours
          ? 'quiet_hours'
          : this.presence === 'unknown'
            ? 'presence_unknown'
            : this.requiresAvailableEntry(target)
              ? 'player_unavailable'
              : this.presence === 'confirmed_empty' && action === null
                ? this.options.computerPlayback?.handles(target)
                  ? 'computer_not_resumable'
                  : this.isPlaying(target)
                    ? 'already_playing'
                    : 'short_return_silent'
                : this.presence === 'confirmed_empty'
                  ? 'confirmed_empty'
                  : 'awaiting_new_entry';
    const resume = this.resumeUntil.get(target) ?? 0;
    return {
      activityReason,
      entryEligible:
        this.presence === 'confirmed_empty' &&
        this.lastConfirmedPresence === 'confirmed_empty' &&
        action !== null,
      quietHours,
      manualPause,
      resumeExpiresAt:
        this.lastConfirmedPresence === 'confirmed_empty' &&
        resume > this.options.clock.now()
          ? resume
          : null,
    };
  }

  private isQuietHours(): boolean {
    // 23:00–05:45 Stockholm; ends early enough for a wake at quarter to six.
    const hour = this.localHour();
    return hour < 5.75 || hour >= 23;
  }

  private requiresAvailableEntry(target: string): boolean {
    return (
      this.restoredPlaybackContinuityTargets.has(target) &&
      this.options.getState(target).availability !== 'available'
    );
  }

  /** Shared by dispatch and read-only eligibility; fresh entry is checked by the caller. */
  private entryAction(
    target: string,
  ): 'resume' | 'preset' | 'open_input' | null {
    if (
      this.homePresence === 'away' ||
      this.isQuietHours() ||
      this.holds.blocks('music.playback', target) ||
      this.requiresAvailableEntry(target)
    )
      return null;
    if (this.options.computerPlayback?.handles(target)) {
      if (
        (this.resumeUntil.get(target) ?? 0) > this.options.clock.now() &&
        this.options.computerPlayback.canResume(target)
      )
        return 'resume';
      return this.options.computerPlayback.getPlayback(target) === 'playing' &&
        this.options.computerPlayback.needsInputOpen?.(target) === true
        ? 'open_input'
        : null;
    }
    const device = this.options.getState(target);
    if ((this.absenceExpiresAt ?? 0) > this.options.clock.now()) {
      // A short return only restores observed playback that Lugn paused.
      // Pending/failed pauses and unresolved sources grant no permission to play.
      return (this.resumeUntil.get(target) ?? 0) > this.options.clock.now() &&
        this.receiverPauseConfirmed(target) &&
        device.availability === 'available' &&
        device.observed.source !== null &&
        device.observed.playback === 'paused' &&
        device.requested.playback === undefined
        ? 'resume'
        : null;
    }
    return this.isPlaying(target) ? null : 'preset';
  }

  private receiverPausePending(target: string): boolean {
    const proof = this.receiverPauses.get(target);
    if (!proof || proof.deadline <= this.options.clock.now()) return false;
    const device = this.options.getState(target);
    const command = this.options
      .getCommands()
      .find((item) => item.id === proof.commandId);
    return (
      device.availability === 'available' &&
      device.observed.source === proof.source &&
      command?.status === 'pending'
    );
  }

  private receiverPauseConfirmed(target: string): boolean {
    const proof = this.receiverPauses.get(target);
    if (!proof || proof.deadline <= this.options.clock.now()) return false;
    const device = this.options.getState(target);
    const command = this.options
      .getCommands()
      .find((item) => item.id === proof.commandId);
    return (
      device.observed.source === proof.source && command?.status === 'confirmed'
    );
  }

  reconcileReceiverPlayback(): void {
    if (this.disposed) return;
    for (const [target, proof] of this.receiverPauses) {
      const device = this.options.getState(target);
      const command = this.options
        .getCommands()
        .find((item) => item.id === proof.commandId);
      if (
        (device.observed.source !== null &&
          device.observed.source !== proof.source) ||
        !command ||
        ['failed', 'superseded', 'unconfirmed'].includes(command.status) ||
        proof.deadline <= this.options.clock.now()
      ) {
        this.receiverPauses.delete(target);
        this.pendingReturns.delete(target);
        continue;
      }
      if (
        !this.pendingReturns.has(target) ||
        !this.receiverPauseConfirmed(target) ||
        device.observed.playback !== 'paused' ||
        device.requested.playback !== undefined ||
        !this.automaticPlaybackAllowed(target)
      )
        continue;
      this.pendingReturns.delete(target);
      this.receiverPauses.delete(target);
      this.send(target, { property: 'playback', value: 'playing' }, 'resume');
    }
  }

  getIntentSnapshot(
    temporaryVolumeAutomationRestore: boolean | null,
  ): MusicIntentSnapshot {
    const pauses = new Map(
      this.holds
        .snapshot()
        .filter((hold) => hold.scope === 'music.playback')
        .map((hold) => [
          hold.target,
          {
            createdAt: hold.createdAt,
            provenance: hold.provenance,
            ...(this.pauseSessions.has(hold.target)
              ? {
                  sessionBoundary: {
                    expiresAt: this.pauseSessions.get(hold.target)!.expiresAt,
                    suspendedAt: this.pauseSessions.get(hold.target)!
                      .suspendedAt,
                  },
                }
              : {}),
          },
        ]),
    );
    return {
      version: 1,
      volumeAutomationEnabled: this.volumeAutomationEnabled,
      volumeSettings: structuredClone(this.volumeSettings),
      ...(this.volumeSettingsGeneration === undefined
        ? {}
        : { volumeSettingsGeneration: this.volumeSettingsGeneration }),
      temporaryVolumeAutomationRestore,
      confirmedAbsence: this.lastConfirmedPresence === 'confirmed_empty',
      absenceExpiresAt: this.absenceExpiresAt,
      targets: Object.fromEntries(
        this.options.targets.map((target) => {
          const baseline = this.configuredBaseline(target);
          return [
            target,
            {
              baseline: baseline ?? null,
              baselineSource: 'configured',
              volumeMode: this.getManualVolumeHold(target) ? 'manual' : 'auto',
              manualReference: this.manualReferences.get(target) ?? null,
              ...(this.sourceReferences.has(target)
                ? { sourceReference: this.sourceReferences.get(target)! }
                : {}),
              ...(this.sourceTrimManaged.has(target)
                ? { sourceTrimManaged: true }
                : {}),
              passiveManaged: this.passiveManaged.get(target) ?? false,
              selectorIntent: structuredClone(
                this.selectorIntents.get(target) ?? null,
              ),
              lastAuthorityIntent: structuredClone(
                this.authorityIntents.get(target) ?? null,
              ),
              lastIntentActor:
                this.volumeControllers.get(target) === 'you'
                  ? 'manual'
                  : this.volumeControllers.has(target)
                    ? 'lugn'
                    : 'unknown',
              manualVolume: structuredClone(
                this.manualVolumeHolds.get(target) ?? null,
              ),
              pause: pauses.get(target) ?? null,
              ...(this.playbackReleasedAt.has(target)
                ? { playbackReleasedAt: this.playbackReleasedAt.get(target)! }
                : {}),
              resumeUntil:
                this.lastConfirmedPresence === 'confirmed_empty'
                  ? (this.resumeUntil.get(target) ?? 0)
                  : 0,
            },
          ];
        }),
      ),
    };
  }

  /** Hydrate intent before HA seeding; current presence and device state remain unknown. */
  restoreIntent(snapshot: MusicIntentSnapshot): boolean {
    // A newer saved preference wins after a crash before intent was flushed.
    // Equal values can come from different saves (ABA). Only the same save
    // generation retains later BILRESA toggles/temporary suspension. Legacy
    // files without generation metadata retain their value-based behavior.
    const restoreEnable =
      !this.options.volumeSettings ||
      (snapshot.volumeSettingsGeneration === this.volumeSettingsGeneration &&
        JSON.stringify(snapshot.volumeSettings) ===
          JSON.stringify(this.volumeSettings));
    if (restoreEnable)
      this.volumeAutomationEnabled = snapshot.volumeAutomationEnabled;
    this.absenceExpiresAt = snapshot.absenceExpiresAt;
    this.lastConfirmedPresence = snapshot.confirmedAbsence
      ? 'confirmed_empty'
      : 'unknown';
    this.restoredAbsenceAwaitingPresence = snapshot.confirmedAbsence;
    for (const [target, intent] of Object.entries(snapshot.targets)) {
      if (intent.sourceReference !== undefined)
        this.sourceReferences.set(target, intent.sourceReference);
      if (intent.sourceTrimManaged) this.sourceTrimManaged.add(target);
      if (intent.lastIntentActor !== 'unknown')
        this.volumeControllers.set(
          target,
          intent.lastIntentActor === 'manual' ? 'you' : 'lugn',
        );
      const hold = intent.volumeMode === 'auto' ? null : intent.manualVolume;
      if (hold) {
        this.manualVolumeHolds.set(target, {
          ...structuredClone(hold),
          expiresAt: null,
        });
        this.manualRevisions.set(target, 1);
      }
      if (intent.volumeMode !== 'auto' && intent.selectorIntent) {
        this.selectorIntents.set(target, {
          ...structuredClone(intent.selectorIntent),
          expiresAt: null,
        });
        this.manualRevisions.set(target, 1);
      }
      const manual = this.getManualVolumeHold(target);
      if (manual)
        this.manualReferences.set(
          target,
          intent.manualReference ?? manual.volume,
        );
      if (manual)
        this.passiveManaged.set(target, intent.passiveManaged ?? false);
      if (intent.lastAuthorityIntent)
        this.authorityIntents.set(
          target,
          structuredClone(intent.lastAuthorityIntent),
        );
      if (intent.pause) {
        this.holds.restoreMusicPause(target, intent.pause);
        if (intent.pause.sessionBoundary !== undefined)
          this.restoredVisitPauses.add(target);
      }
      if (intent.playbackReleasedAt !== undefined)
        this.playbackReleasedAt.set(target, intent.playbackReleasedAt);
      this.resumeUntil.set(target, intent.resumeUntil);
      if (snapshot.confirmedAbsence)
        this.restoredPlaybackContinuityTargets.add(target);
    }
    this.expireManualVolumeForAbsence();
    this.armVolumeAbsenceExpiry();
    return restoreEnable;
  }

  /** Shared authority gate for capability commands and every automatic fade step. */
  recoveryAuthorization(command: MusicCommandRecord): string | null {
    if (this.disposed) return null;
    const { target, requested, provenance } = command;
    if (isHumanActor(provenance.actor)) {
      if (requested.property !== 'volume') return 'human';
      const hold = this.getManualVolumeHold(target);
      return hold &&
        hold.volume === requested.value &&
        Math.abs(this.manualTarget(target, hold) - requested.value) <=
          Number.EPSILON &&
        !this.activeFades.has(target)
        ? `manual-volume:${this.manualRevisions.get(target) ?? 0}:${this.passiveManaged.get(target) ? this.recoveryRevision.volume : 0}`
        : null;
    }
    if (requested.property === 'volume') {
      const policy = this.getVolumePolicySnapshot(target);
      return (policy.policyActive ||
        this.passiveVolumeAllowed(target, provenance, requested.value) ||
        this.sourceVolumeAllowed(target, provenance, requested.value)) &&
        policy.effectiveTarget !== null &&
        Math.abs(policy.effectiveTarget - requested.value) <= Number.EPSILON
        ? `auto-volume:${this.recoveryRevision.volume}`
        : null;
    }
    if (requested.property === 'playback' && requested.value === 'paused') {
      const valid =
        provenance.reason === 'pause'
          ? this.presence === 'confirmed_empty'
          : provenance.reason === 'pause while away' &&
            this.homePresence === 'away';
      return valid ? `auto-pause:${this.recoveryRevision.playback}` : null;
    }
    return this.presence === 'occupied' &&
      this.homePresence !== 'away' &&
      !this.isQuietHours() &&
      !this.holds.blocks('music.playback', target)
      ? `auto-play:${this.recoveryRevision.playback}`
      : null;
  }

  automaticPlaybackAllowed(target: string): boolean {
    return (
      !this.disposed &&
      this.presence === 'occupied' &&
      this.homePresence !== 'away' &&
      !this.isQuietHours() &&
      !this.holds.blocks('music.playback', target)
    );
  }

  /**
   * A wake the person set up with music: quiet hours, home/away and a
   * confirmed empty room still apply, and so does a Pause made after `since`.
   * An uncertain presence reading and an older Pause do not hold it back.
   */
  wakePlaybackAllowed(target: string, since: number): boolean {
    const pause = this.holds
      .snapshot()
      .find(
        (hold) => hold.scope === 'music.playback' && hold.target === target,
      );
    return (
      !this.disposed &&
      this.presence !== 'confirmed_empty' &&
      this.homePresence !== 'away' &&
      !this.isQuietHours() &&
      (!pause || pause.createdAt < since)
    );
  }

  /** The wake's play replaces a Pause made before the wake started. */
  releasePauseBefore(target: string, since: number): void {
    const pause = this.holds
      .snapshot()
      .find(
        (hold) => hold.scope === 'music.playback' && hold.target === target,
      );
    if (this.disposed || !pause || pause.createdAt >= since) return;
    this.clearManualPause(target);
    this.options.onChange?.();
  }

  /** A disabled passive feature may restore once, then relinquishes correction. */
  reconcilePassiveRestoration(): void {
    if (this.disposed || this.volumeSettings.passiveMultiPersonReductionEnabled)
      return;
    let changed = false;
    for (const [target, managed] of this.passiveManaged) {
      if (!managed) continue;
      const hold = this.getManualVolumeHold(target);
      const device = this.options.getState(target);
      if (
        hold &&
        device.availability === 'available' &&
        device.observed.volume !== null &&
        device.requested.volume === undefined &&
        volumeReached(device.observed.volume, this.manualTarget(target, hold))
      ) {
        this.passiveManaged.set(target, false);
        changed = true;
      }
    }
    if (changed) this.options.onChange?.();
  }

  reconcileComputerPlayback(): void {
    if (this.disposed) return;
    for (const [target, deadline] of this.deferredComputerPauses) {
      if (this.presence === 'unknown') continue;
      if (
        this.presence !== 'confirmed_empty' ||
        this.options.clock.now() >= deadline ||
        !this.options.computerPlayback?.handles(target) ||
        this.holds.blocks('music.playback', target)
      ) {
        this.deferredComputerPauses.delete(target);
        continue;
      }
      const playback = this.options.computerPlayback.getPlayback(target);
      if (playback === 'unknown') continue;
      this.deferredComputerPauses.delete(target);
      if (playback !== 'playing') continue;
      this.resumeUntil.set(target, deadline);
      this.send(target, { property: 'playback', value: 'paused' }, 'pause');
    }
  }

  assertVolumeRequestAllowed(
    target: string,
    provenance: Provenance,
    requestedVolume?: number,
    fadeStart = false,
  ): void {
    if (isHumanActor(provenance.actor)) return;
    if (this.policyFadeAllowed(target, provenance, requestedVolume, fadeStart))
      return;
    // A fade start is not a direct command: the exact-target rules below never
    // authorize one, so only the policy's own fade above can pass.
    const volume = fadeStart ? undefined : requestedVolume;
    if (this.sourceVolumeAllowed(target, provenance, volume)) return;
    if (
      (this.getManualVolumeHold(target) &&
        !this.passiveVolumeAllowed(target, provenance, volume)) ||
      this.activeFades.get(target)?.isUser
    )
      throw new Error(
        'Automatic volume is held by explicit human volume intent',
      );
    if (
      !this.volumeAutomationEnabled ||
      this.presence !== 'occupied' ||
      this.homePresence === 'away'
    )
      throw new Error('Automatic volume is suppressed by room policy');
  }

  private claimManualVolume(
    target: string,
    volume: number,
    provenance: Provenance,
  ): void {
    this.selectorIntents.delete(target);
    this.manualRevisions.set(
      target,
      (this.manualRevisions.get(target) ?? 0) + 1,
    );
    this.manualVolumeHolds.set(target, {
      volume,
      createdAt: this.options.clock.now(),
      expiresAt: null,
      provenance: structuredClone(provenance),
    });
    const offset = this.manualAdjustmentOffset(target);
    this.manualReferences.set(target, volume - offset);
    this.passiveManaged.set(target, this.manualPersonOffset(target) !== 0);
    this.volumeControllers.set(target, 'you');
    this.armVolumeAbsenceExpiry();
  }

  private volumeActivityReason(
    target: string,
    baseline: number | undefined,
    ignoreOwnFade = false,
  ): VolumeActivityReason {
    if (!this.volumeAutomationEnabled) return 'automation_disabled';
    if (this.homePresence === 'away') return 'home_away';
    if (this.presence === 'unknown') return 'presence_unknown';
    if (this.presence === 'confirmed_empty') return 'confirmed_empty';
    if (this.activeFades.has(target) && !ignoreOwnFade) return 'fade_active';
    if (
      baseline === undefined ||
      this.options.getState(target).availability !== 'available' ||
      this.options.getState(target).observed.volume === null
    )
      return 'volume_unavailable';
    if (this.getManualVolumeHold(target))
      return this.volumeSettings.passiveMultiPersonReductionEnabled &&
        this.personCount === null
        ? 'person_count_unknown'
        : 'manual_hold';
    return 'active';
  }

  private cancelAutomaticFades(): void {
    for (const [target, fade] of this.activeFades)
      if (!fade.isUser) this.options.cancelAutomaticFade?.(target);
  }

  private getManualVolumeHold(target: string): ManualVolumeHold | undefined {
    return (
      this.selectorIntents.get(target) ?? this.manualVolumeHolds.get(target)
    );
  }

  private cancelVolumeAbsenceTimer(): void {
    if (this.volumeAbsenceTimer !== undefined)
      this.options.clock.clearTimeout(this.volumeAbsenceTimer);
    this.volumeAbsenceTimer = undefined;
  }

  private manualVolumeDeadline(hold: ManualVolumeHold): number | null {
    if (this.absenceExpiresAt === null) return null;
    return Math.max(this.absenceExpiresAt, hold.createdAt + musicContinuityMs);
  }

  private armVolumeAbsenceExpiry(): void {
    this.cancelVolumeAbsenceTimer();
    const deadlines = this.options.targets.flatMap((target) => {
      const hold = this.getManualVolumeHold(target);
      const deadline = hold ? this.manualVolumeDeadline(hold) : null;
      return deadline === null ? [] : [deadline];
    });
    if (deadlines.length === 0) return;
    const delay = Math.max(
      0,
      Math.min(...deadlines) - this.options.clock.now(),
    );
    this.volumeAbsenceTimer = this.options.clock.setTimeout(() => {
      this.volumeAbsenceTimer = undefined;
      if (this.expireManualVolumeForAbsence()) this.options.onChange?.();
      this.armVolumeAbsenceExpiry();
    }, delay);
  }

  private expireManualVolumeForAbsence(): boolean {
    let changed = false;
    for (const target of this.options.targets) {
      const hold = this.getManualVolumeHold(target);
      const deadline = hold ? this.manualVolumeDeadline(hold) : null;
      if (deadline === null || this.options.clock.now() < deadline) continue;
      this.selectorIntents.delete(target);
      this.manualVolumeHolds.delete(target);
      this.manualReferences.delete(target);
      this.passiveManaged.delete(target);
      this.manualRevisions.set(
        target,
        (this.manualRevisions.get(target) ?? 0) + 1,
      );
      changed = true;
    }
    return changed;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelVolumeAbsenceTimer();
    this.deferredComputerPauses.clear();
    this.cancelTimer();
  }

  private applyVolumePolicy(onlyTarget?: string): void {
    if (this.presence !== 'occupied' || this.homePresence === 'away') return;
    for (const target of this.options.targets) {
      if (onlyTarget !== undefined && target !== onlyTarget) continue;
      const running = this.activeFades.get(target)?.policy;
      if (this.activeFades.has(target) && !running) continue;
      const plan = this.evaluateVolumePolicy(target, running !== undefined);
      if (running) {
        // The policy is the only authority over its own fade. Keep it while it
        // still wants the same destination, otherwise replace or stop it.
        if (!plan) {
          this.options.cancelAutomaticFade?.(target);
          continue;
        }
        if (
          plan.operation === running.operation &&
          Math.abs(fadeDestination(plan.desired) - running.targetVolume) <=
            Number.EPSILON
        )
          continue;
      }
      if (!plan) continue;
      const device = this.options.getState(target);
      const current = device.requested.volume ?? device.observed.volume;
      if (!running && current !== null && volumeReached(current, plan.desired))
        continue;
      if (!plan.hold) this.volumeControllers.set(target, 'lugn');
      if (!this.startPolicyFade(target, plan))
        this.send(
          target,
          { property: 'volume', value: plan.desired },
          plan.operation,
        );
      if (plan.hold)
        this.passiveManaged.set(
          target,
          this.volumeSettings.passiveMultiPersonReductionEnabled ||
            !!this.passiveManaged.get(target),
        );
    }
  }

  /**
   * The one place that decides whether, and where, the policy moves a player's
   * volume. Both dispatch and the authorization of a policy fade use it, so a
   * fade can never continue toward a destination the policy no longer wants.
   */
  private evaluateVolumePolicy(
    target: string,
    ignoreOwnFade = false,
  ): VolumePlan | null {
    const device = this.options.getState(target);
    if (
      device.availability !== 'available' ||
      device.observed.volume === null ||
      (this.activeFades.has(target) && !ignoreOwnFade)
    )
      return null;
    const sourceManaged = this.isSourceVolumeManaged(target);
    if (!this.volumeAutomationEnabled && !sourceManaged) return null;
    if (sourceManaged && this.options.sourceForVolumeTrim?.(target) == null)
      return null;
    const hold = this.getManualVolumeHold(target);
    if (
      hold &&
      this.volumeAutomationEnabled &&
      this.volumeSettings.passiveMultiPersonReductionEnabled &&
      this.personCount === null
    )
      return null;
    if (
      hold &&
      !sourceManaged &&
      (this.personCount === null ||
        (!this.volumeSettings.passiveMultiPersonReductionEnabled &&
          !this.passiveManaged.get(target)))
    )
      return null;
    const baseline = this.configuredBaseline(target);
    if (
      !hold &&
      this.volumeAutomationEnabled &&
      this.volumeActivityReason(target, baseline, ignoreOwnFade) !== 'active'
    )
      return null;
    const desired = hold
      ? this.manualTarget(target, hold)
      : this.volumeAutomationEnabled
        ? this.calculateVolume(baseline, target).target!
        : this.sourceOnlyTarget(target);
    return {
      desired,
      hold,
      sourceManaged,
      operation: sourceManaged
        ? 'set source volume'
        : hold
          ? 'set passive room volume'
          : 'set room volume',
    };
  }

  /**
   * Move a playing player to the policy's destination gradually. Only the room
   * and passive person adjustments fade: a source trim follows a receiver that
   * restores its own volume on a source change, so it stays an exact command.
   * Every step is an ordinary attributed volume command, which keeps the
   * controller's manual-change detection aware of each one.
   */
  private startPolicyFade(target: string, plan: VolumePlan): boolean {
    if (
      this.options.startAutomaticFade === undefined ||
      this.options.automaticFades === false ||
      plan.sourceManaged ||
      !this.isPlaying(target) ||
      this.options.computerPlayback?.handles(target)
    )
      return false;
    const device = this.options.getState(target);
    const start = device.observed.volume;
    if (start === null || device.requested.volume !== undefined) return false;
    const destination = fadeDestination(plan.desired);
    const distance = Math.abs(destination - start);
    if (distance < MIN_POLICY_FADE_DISTANCE - Number.EPSILON) return false;
    const steps = Math.ceil(distance / POLICY_FADE_STEP);
    const durationMs = Math.min(
      MAX_POLICY_FADE_MS,
      Math.max(MIN_POLICY_FADE_MS, steps * POLICY_FADE_STEP_MS),
    );
    this.pendingPolicyFade = {
      target,
      operation: plan.operation,
      targetVolume: destination,
    };
    try {
      this.options.startAutomaticFade(
        { target, volume: destination, durationMs },
        {
          actor: automationActor,
          source: 'presence_music_automation',
          reason: plan.operation,
        },
      );
      return true;
    } catch {
      // A stale reading or a refused guard falls back to the exact command.
      return false;
    } finally {
      this.pendingPolicyFade = null;
    }
  }

  /** Authorize the start and every step of the fade the policy itself began. */
  private policyFadeAllowed(
    target: string,
    provenance: Provenance,
    volume: number | undefined,
    fadeStart: boolean,
  ): boolean {
    if (
      volume === undefined ||
      provenance.actor.type !== 'automation' ||
      provenance.actor.id !== 'lugn.music' ||
      provenance.source !== 'presence_music_automation' ||
      this.presence !== 'occupied' ||
      this.homePresence === 'away'
    )
      return false;
    const fade = fadeStart
      ? this.pendingPolicyFade?.target === target
        ? this.pendingPolicyFade
        : undefined
      : this.activeFades.get(target)?.policy;
    if (!fade || (fadeStart && provenance.reason !== fade.operation))
      return false;
    if (!fadeStart && !provenance.reason?.startsWith('Volume fade step '))
      return false;
    const plan = this.evaluateVolumePolicy(target, true);
    if (
      !plan ||
      plan.operation !== fade.operation ||
      Math.abs(fadeDestination(plan.desired) - fade.targetVolume) >
        Number.EPSILON
    )
      return false;
    if (fadeStart)
      return Math.abs(volume - fade.targetVolume) <= Number.EPSILON;
    const start = this.activeFades.get(target)!.startVolume;
    return (
      volume >= Math.min(start, fade.targetVolume) - Number.EPSILON &&
      volume <= Math.max(start, fade.targetVolume) + Number.EPSILON
    );
  }

  validateVolumeSettings(settings: MusicVolumeSettings): void {
    for (const [target, trim] of Object.entries(settings.opticalOffsets)) {
      if (
        !this.options.targets.includes(target) ||
        !this.options.getState(target).allowedSources.includes(trim.source)
      )
        throw new Error(
          'Optical offset source must exactly match a configured source for its player',
        );
    }
  }

  sourceOffset(
    target: string,
    allowSettling = false,
    settings = this.volumeSettings,
  ): number {
    const trim = settings.opticalOffsets[target];
    return trim?.enabled &&
      this.options.sourceForVolumeTrim?.(target, allowSettling) === trim.source
      ? trim.offset
      : 0;
  }

  isSourceVolumeManaged(target: string): boolean {
    return (
      !!this.volumeSettings.opticalOffsets[target]?.enabled ||
      this.sourceTrimManaged.has(target)
    );
  }

  private captureSourceReferences(): void {
    for (const target of this.options.targets) {
      const volume = this.options.getState(target).observed.volume;
      if (
        this.isSourceVolumeManaged(target) &&
        volume !== null &&
        this.options.sourceForVolumeTrim?.(target, true) != null
      ) {
        const automatic = this.calculateVolume(this.configuredBaseline(target));
        const sourceOffset = this.sourceOffset(target, true);
        const neutral =
          automatic.baseline! + automatic.dailyOffset + automatic.personOffset;
        // Dropping daily bounds must not jump the physical level. Retain an
        // unclipped neutral reference only when trim-only clamping keeps it.
        const retainsLevel =
          Math.abs(Math.min(1, Math.max(0, neutral + sourceOffset)) - volume) <=
          Number.EPSILON;
        this.sourceReferences.set(
          target,
          !this.getManualVolumeHold(target) &&
            this.presence === 'occupied' &&
            this.homePresence !== 'away' &&
            retainsLevel
            ? neutral
            : volume - sourceOffset,
        );
      }
    }
  }

  /** Disabled daily automation retains a separate neutral source reference. */
  private sourceOnlyTarget(target: string): number {
    return Math.min(
      1,
      Math.max(
        0,
        (this.sourceReferences.get(target) ??
          this.options.getState(target).observed.volume ??
          0.3) + this.sourceOffset(target),
      ),
    );
  }

  reconcileSourceVolume(): void {
    if (this.disposed || this.reconcilingSource) return;
    this.reconcilingSource = true;
    try {
      for (const target of this.options.targets) {
        if (!this.isSourceVolumeManaged(target)) continue;
        const device = this.options.getState(target);
        if (
          this.options.sourceForVolumeTrim?.(target) == null ||
          device.observed.volume === null
        )
          continue;
        const revision = JSON.stringify([
          device.observedAt,
          device.observed.source,
          device.observed.volume,
          this.recoveryRevision.volume,
          this.manualRevisions.get(target),
        ]);
        if (this.sourceReconciliation.get(target) === revision) continue;
        this.sourceReconciliation.set(target, revision);
        if (!this.sourceReferences.has(target))
          this.sourceReferences.set(target, device.observed.volume);
        if (this.volumeSettings.opticalOffsets[target]?.enabled)
          this.sourceTrimManaged.add(target);
        this.applyVolumePolicy(target);
        if (
          !this.volumeSettings.opticalOffsets[target]?.enabled &&
          device.requested.volume === undefined &&
          volumeReached(
            device.observed.volume,
            this.getManualVolumeHold(target)
              ? this.manualTarget(target, this.getManualVolumeHold(target)!)
              : this.volumeAutomationEnabled
                ? this.calculateVolume(this.configuredBaseline(target), target)
                    .target!
                : this.sourceOnlyTarget(target),
          )
        ) {
          this.sourceTrimManaged.delete(target);
          this.sourceReferences.delete(target);
        }
      }
    } finally {
      this.reconcilingSource = false;
    }
  }

  private sourceVolumeAllowed(
    target: string,
    provenance: Provenance,
    volume?: number,
  ): boolean {
    if (
      !this.isSourceVolumeManaged(target) ||
      this.presence !== 'occupied' ||
      this.homePresence === 'away' ||
      this.activeFades.has(target) ||
      (this.getManualVolumeHold(target) &&
        this.volumeAutomationEnabled &&
        this.volumeSettings.passiveMultiPersonReductionEnabled &&
        this.personCount === null) ||
      this.options.sourceForVolumeTrim?.(target) == null ||
      provenance.actor.type !== 'automation' ||
      provenance.actor.id !== 'lugn.music' ||
      provenance.source !== 'presence_music_automation' ||
      provenance.reason !== 'set source volume' ||
      volume === undefined
    )
      return false;
    const hold = this.getManualVolumeHold(target);
    const expected = hold
      ? this.manualTarget(target, hold)
      : this.volumeAutomationEnabled
        ? this.calculateVolume(this.configuredBaseline(target), target).target!
        : this.sourceOnlyTarget(target);
    return Math.abs(expected - volume) <= Number.EPSILON;
  }

  private configuredBaseline(target: string): number {
    return this.volumeSettings.autoBaseVolumes[target] ?? 0.3;
  }

  private passiveOffset(): number {
    return this.volumeSettings.passiveMultiPersonReductionEnabled &&
      this.personCount !== null &&
      this.personCount > 1
      ? this.volumeSettings.personOffset
      : 0;
  }

  private manualAdjustmentOffset(target: string): number {
    return this.manualPersonOffset(target) + this.sourceOffset(target, true);
  }

  /** De-offset human intent only while person reduction is eligible to apply. */
  private manualPersonOffset(target: string): number {
    const device = this.options.getState(target);
    return this.volumeAutomationEnabled &&
      this.presence === 'occupied' &&
      this.homePresence !== 'away' &&
      device.availability === 'available' &&
      device.observed.volume !== null
      ? this.passiveOffset()
      : 0;
  }

  private manualReference(target: string, hold: ManualVolumeHold): number {
    return this.manualReferences.get(target) ?? hold.volume;
  }

  private manualTarget(target: string, hold: ManualVolumeHold): number {
    return Math.min(
      1,
      Math.max(
        0,
        this.manualReference(target, hold) +
          this.manualAdjustmentOffset(target),
      ),
    );
  }

  private passiveVolumeAllowed(
    target: string,
    provenance: Provenance,
    volume?: number,
  ): boolean {
    const hold = this.getManualVolumeHold(target);
    return (
      this.volumeAutomationEnabled &&
      this.presence === 'occupied' &&
      this.homePresence !== 'away' &&
      (this.volumeSettings.passiveMultiPersonReductionEnabled ||
        !!this.passiveManaged.get(target)) &&
      this.personCount !== null &&
      !!hold &&
      volume !== undefined &&
      Math.abs(this.manualTarget(target, hold) - volume) <= Number.EPSILON &&
      !this.activeFades.has(target) &&
      provenance.actor.type === 'automation' &&
      provenance.actor.id === 'lugn.music' &&
      provenance.source === 'presence_music_automation' &&
      provenance.reason === 'set passive room volume' &&
      this.options.getState(target).availability === 'available' &&
      this.options.getState(target).observed.volume !== null
    );
  }

  /** Daily offsets and preview use the same validated calculator. */
  private currentOffsets(): { daily: number; person: number } {
    const result = this.calculateVolume(null);
    return { daily: result.dailyOffset, person: result.personOffset };
  }

  private localHour(): number {
    const parts = this.timeFormat.formatToParts(
      new Date(this.options.clock.now()),
    );
    const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
    const minute = Number(
      parts.find((part) => part.type === 'minute')?.value ?? 0,
    );
    return hour + minute / 60;
  }

  private scheduleNextMinute(): void {
    this.cancelTimer();
    const now = this.options.clock.now();
    const delay = 60_000 - (now % 60_000) + 25;
    this.timer = this.options.clock.setTimeout(() => {
      this.timer = undefined;
      this.applyVolumePolicy();
      this.options.onPolicyTick?.();
      this.scheduleNextMinute();
    }, delay);
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private isPlaying(target: string): boolean {
    if (this.options.computerPlayback?.handles(target))
      return this.options.computerPlayback.getPlayback(target) === 'playing';
    const device = this.options.getState(target);
    return (
      device.availability === 'available' &&
      device.observed.playback === 'playing'
    );
  }

  private send(target: string, request: MusicRequest, operation: string): void {
    if (
      this.holds.blocks('music.playback', target) &&
      (request.property === 'preset' ||
        (request.property === 'playback' && request.value === 'playing'))
    )
      return;
    const revision = this.recoveryRevision.playback;
    const receiverSource =
      operation === 'pause' &&
      !this.options.computerPlayback?.handles(target) &&
      this.isPlaying(target)
        ? this.options.getState(target).observed.source
        : null;
    const previousCommandId = this.options.getCommands().at(-1)?.id;
    const result = this.options.request(target, request, {
      actor: automationActor,
      source: 'presence_music_automation',
      reason: operation,
    });
    if (receiverSource !== null && this.absenceExpiresAt !== null) {
      const command = this.options.getCommands().at(-1);
      if (
        command?.id !== previousCommandId &&
        command?.target === target &&
        command.provenance.reason === 'pause' &&
        command.requested.property === 'playback' &&
        command.requested.value === 'paused'
      )
        this.receiverPauses.set(target, {
          source: receiverSource,
          commandId: command.id,
          deadline: this.absenceExpiresAt,
        });
    }
    void result.catch(() => {
      if (operation === 'pause' && revision === this.recoveryRevision.playback)
        this.resumeUntil.set(target, 0);
      this.options.onError?.(target, operation);
    });
  }

  private calculateVolume(baseline: number | null, target?: string) {
    return calculateMusicVolume(
      this.volumeSettings,
      baseline,
      this.localHour() * 60,
      this.personCount,
      target === undefined ? 0 : this.sourceOffset(target),
    );
  }
}
