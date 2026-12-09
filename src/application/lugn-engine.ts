import { dialTurnReason } from '../core/command-reasons.js';
import { randomUUID } from 'node:crypto';
import { type MusicVolumeSettings } from '../core/music-volume-settings.js';
import {
  ComputerObservationSchema,
  type ComputerObservation,
} from '../core/computer.js';
import {
  DisplayPowerSnapshotSchema,
  type DisplayPowerSnapshot,
} from '../core/display-power.js';
import {
  SimulatedMusicAdapter,
  type MusicAdapter,
  type MusicObservation,
} from '../adapters/simulated-music.js';
import {
  MusicController,
  MusicTrackUnavailableError,
  type MusicOptions,
} from './music-controller.js';
import { canStepTrack } from './music-track-control.js';

import type { ComputerPlaybackControl } from './computer-playback-controller.js';
import { AutomationHolds, isHumanActor } from '../core/automation-holds.js';
import {
  MusicAutomation,
  VolumeAuthorityRequestSchema,
  VolumeAuthorityError,
  type VolumeAuthorityRequest,
  type MusicVolumePolicySnapshot,
  type MusicPlaybackPolicySnapshot,
} from './music-automation.js';
import type {
  MusicCommandRecord,
  MusicFadeRequest,
  MusicFadeState,
  MusicRequest,
  DeviceMusicState,
} from '../core/schemas.js';
import {
  isLightingDeliveryUnknownError,
  SimulatedLightingAdapter,
  type LightingAdapter,
  type LightingObservation,
} from '../adapters/simulated-lighting.js';
import {
  SimulatedSwitchAdapter,
  type SwitchAdapter,
  type SwitchObservation,
} from '../adapters/simulated-switch.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import {
  lightingFeedbackMatches,
  lightingIntentMatches,
  mergeLightingValues,
  withLightingColor,
} from '../core/lighting-feedback.js';
import { StateEventStream } from '../core/event-stream.js';
import { RoomSessions } from './room-sessions.js';
import {
  LightingProperties,
  LightingControlModesSchema,
  type LightingControlModes,
  LightingIntentSnapshotSchema,
  LightingValuesSchema,
  goveeEffectNames,
  type GoveeCapabilities,
  type GoveeSceneIntent,
  type GoveeStaticColor,
  PresenceEventSchema,
  HomePresenceSchema,
  PrelightEventSchema,
  RoomStateSchema,
  SceneSchema,
  SemanticLightingIdSchema,
  SemanticSwitchIdSchema,
  ProvenanceSchema,
  type DeviceSwitchState,
  type DeviceLightingState,
  type AutomationHold,
  type CommandRecord,
  type Provenance,
  type SwitchCommandRecord,
  type Actor,
  type Diagnostic,
  type FastPathTiming,
  type LightingScene,
  type LightingIntentSnapshot,
  type LightingValues,
  type PresenceEvent,
  type HomePresence,
  type PresenceInputEvent,
  type PrelightEvent,
  type RoomState,
  type StateUpdate,
  MusicRequestSchema,
  MusicIntentSnapshotSchema,
  type MusicIntentSnapshot,
  type MusicDecision,
  isOneOffMusicRequest,
  type MusicOneOffRequest,
} from '../core/schemas.js';
import { CommandLedger } from '../execution/command-ledger.js';
import { synchronizeSceneColorTemperature } from './dashboard-scenes.js';

import {
  WindowLightingSchema,
  seasonActive,
  windowBrightnessAt,
  windowQuietAt,
  type WindowLighting,
} from '../core/window-lighting.js';

/** Execution guards: volume, a track step, a seek, and the rest (playback). */
function musicGuardKey(target: string, property: string): string {
  return `${target}:${
    property === 'volume'
      ? 'volume'
      : property === 'track' || property === 'seek'
        ? property
        : 'playback'
  }`;
}

export type EngineOptions = {
  windowLighting?: WindowLighting;
  deviceIds?: string[];
  lightingControlModes?: LightingControlModes;
  scenes?: LightingScene[];
  defaultSceneId?: string;
  restoredLightingIntent?: LightingIntentSnapshot;
  /** Dashboard-managed presets retain applied intent until explicit activation. */
  preserveRestoredSceneIds?: readonly string[];
  restoredMusicIntent?: MusicIntentSnapshot;
  musicVolumeSettings?: MusicVolumeSettings;
  musicVolumeSettingsGeneration?: string;
  /** Policy volume changes on a playing player fade by default; false sends them at once. */
  musicAutomaticFades?: boolean;
  convergenceTimeoutMs?: number;
  /**
   * Fade of the wireless dial's brightness turns (`dialTurnReason`), in ms;
   * 0 sends them `immediate`. Default 100.
   */
  dialTurnFadeMs?: number;
  /**
   * Lamp reports publish at once when nothing has been published for this
   * long (ms); reports within it are published together when it ends. 0
   * publishes every report at once. Default 0.
   */
  reportPublicationIntervalMs?: number;
  retryDelayMs?: number;
  continuityMs?: number;
  roomSessionContinuityMs?: number;
  commandAttributionWindowMs?: number;
  adapter?: LightingAdapter;
  switchDeviceIds?: string[];
  switchAdapter?: SwitchAdapter;
  switchFeedbackTimeoutMs?: number;
  music?: MusicOptions;
  computerPlayback?: ComputerPlaybackControl;
  /** Players' computer-audio inputs (all of them, with or without playback
   * control): a player on one of these does not take track steps. */
  computerAudioInputs?: Readonly<Record<string, { source: string }>>;
  stateHistoryLimit?: number;
  prelight?: {
    targets: Record<string, LightingValues>;
    maxDurationMs?: number;
    maxHoldMs?: number | undefined;
  };
};

const systemActor: Actor = { type: 'automation', id: 'lugn.core' };
const maxLightingDeliveryAttempts = 3;
const lightingEnforcementIntervalMs = 30_000;

export const defaultScenes: LightingScene[] = [
  {
    id: 'scene.cozy',
    name: 'Cozy',
    lighting: {
      'lighting.ceiling': {
        power: true,
        brightness: 60,
        colorTemperature: 2400,
      },
      'lighting.desk': { power: true, brightness: 30, colorTemperature: 2400 },
    },
  },
  {
    id: 'scene.movie',
    name: 'Movie',
    lighting: {
      'lighting.ceiling': {
        power: true,
        brightness: 18,
        colorTemperature: 2200,
      },
      'lighting.desk': { power: false, brightness: 0, colorTemperature: 2200 },
    },
  },
];

type DeviceRuntime = RoomState['lighting']['devices'][string];
export type ExecutionGuard = () => boolean;
export type Intervention = { domain: 'lighting' | 'music'; target?: string };

type IntentProvenance = {
  actor: Actor;
  source: string;
  requestId?: string;
  reason: string;
  allowWhileEmpty?: boolean;
  lightingTargets?: ReadonlySet<string>;
};
type LightingRetryMode = 'scene' | 'confirmed_empty_off';
type ScheduledRetryMode = {
  dueAt: number;
  fastPathEventId?: string;
};
type ScheduledRetry = {
  handle?: TimerHandle;
  armedAt?: number;
  modes: Map<LightingRetryMode, ScheduledRetryMode>;
};
const prelightCommandReason = 'Possible entry: temporary prelight';
const prelightRestoreReason =
  'Prelight ended before confirmed entry; restoring prior observed intent';
const prelightHandoffGraceMs = 1_000;
// An OFF after the normal window still leaves time for the sensor's ENTRY.
const prelightPreviewOffGraceMs = 2_000;
// A failed seasonal loop is requested again, backing off while it keeps failing.
const seasonRetryMs = 60_000;
const maxSeasonRetryMs = 600_000;

const runtimeHistoryLimit = 256;

export class LugnEngine {
  private readonly windowLighting: WindowLighting | undefined;
  private sunElevation: number | undefined;
  /** Whether the sun is rising, when Home Assistant or the last two readings say. */
  private sunRising: boolean | undefined;
  /** Govee intents the season owns; scene and manual intents are never listed. */
  private readonly seasonalIntents = new WeakMap<
    object,
    { failedAt?: number }
  >();
  private seasonFailures = 0;
  /** What the window schedule last asked of each seasonal switch. */
  private readonly seasonSwitches = new Map<
    string,
    { state: boolean; settled: boolean; attempts: number; attemptedAt: number }
  >();

  async handleSunElevation(
    elevation: number | null,
    rising?: boolean,
  ): Promise<void> {
    // Brief HA outages retain the last known daylight state. At startup no
    // reading means off until HA supplies a usable sun elevation.
    if (elevation === null || !Number.isFinite(elevation)) return;
    const firstReading = this.sunElevation === undefined;
    // Without the sun entity's own direction, the last change tells it.
    this.sunRising =
      rising ??
      (this.sunElevation !== undefined && elevation !== this.sunElevation
        ? elevation > this.sunElevation
        : this.sunRising);
    this.sunElevation = elevation;
    await this.reconcileWindowLighting(firstReading);
  }

  private windowCanRunWhileEmpty(target?: string): boolean {
    return (
      this.windowLighting !== undefined &&
      !this.requireDevice(this.windowLighting.target).externalControl &&
      (target === undefined || target === this.windowLighting.target) &&
      this.windowLighting.presenceMode !== 'room'
    );
  }

  private applyWindowLightingPolicy(): boolean {
    const settings = this.windowLighting;
    if (!settings) return false;
    // Before the lamp's own hand-off: the decorations are separate fixtures.
    this.followWindowSchedule();
    const device = this.requireDevice(settings.target);
    if (device.externalControl) return false;
    const scene = this.activeSceneDefinition ?? this.defaultSceneOnOccupancy;
    // The default can supply just the window's intent before first room entry.
    // Other targets still wait for occupancy through the ordinary entry path.
    if (Object.keys(device.baselineDesired).length === 0 && scene) {
      const values = scene.lighting[settings.target];
      if (values) {
        device.baselineDesired = { ...values };
        device.effectiveDesired = { ...values };
      }
    }
    const power =
      this.windowSchedulePermits() &&
      !this.holds.blocks('lighting.activation', settings.target) &&
      !(
        device.ownership.brightness?.kind === 'override' &&
        device.effectiveDesired.brightness === 0
      );
    const brightness =
      device.ownership.brightness?.kind === 'override'
        ? (device.effectiveDesired.brightness ?? this.windowBrightness())
        : this.windowBrightness();
    const changed =
      device.effectiveDesired.power !== power ||
      device.effectiveDesired.brightness !== brightness;
    // Daylight/home/OFF policy owns power even while an app effect owns color.
    // Revoke queued steps synchronously and let the pending mode resume at dusk.
    if (device.govee && device.effectiveDesired.power !== power)
      this.invalidateLightingTarget(settings.target);
    device.effectiveDesired.power = power;
    device.effectiveDesired.brightness = brightness;
    const seasonChanged = this.applyWindowSeason(settings.target, power);
    if (
      !device.govee &&
      device.effectiveDesired.rgb === undefined &&
      device.effectiveDesired.colorTemperature === undefined
    ) {
      const colour = Object.values(scene?.lighting ?? {}).find(
        (values) =>
          values.power !== false &&
          (values.rgb !== undefined || values.colorTemperature !== undefined),
      );
      if (colour?.rgb) device.effectiveDesired.rgb = [...colour.rgb];
      else
        device.effectiveDesired.colorTemperature =
          colour?.colorTemperature ?? 2700;
    }
    return changed || seasonChanged;
  }

  /** Scene, daylight and presence: everything not specific to one fixture. */
  private windowSchedulePermits(): boolean {
    const settings = this.windowLighting!;
    return (
      !this.hasExplicitAllLightsOffScene() &&
      this.state.lighting.currentScene !== 'scene.all_off' &&
      this.state.lighting.currentScene !== 'scene.sleep' &&
      this.sunElevation !== undefined &&
      this.sunElevation <= settings.maxSunElevation &&
      !windowQuietAt(settings, this.clock.now(), {
        elevation: this.sunElevation,
        rising: this.sunRising,
      }) &&
      (settings.presenceMode === 'always' ||
        (settings.presenceMode === 'home'
          ? this.state.presence.home.state !== 'away'
          : this.lastConfirmedPresence === 'occupied'))
    );
  }

  /**
   * Seasonal switches take each change of the window schedule. A change is
   * repeated until the switch reports it; after that a hand toggle stands until
   * the next change. Outside the season the switches are left alone, apart from
   * the one OFF that ends it.
   */
  private followWindowSchedule(): void {
    const season = this.windowLighting?.seasonal;
    if (!season || this.disposed || this.sunElevation === undefined) return;
    const now = this.clock.now();
    const inSeason = seasonActive(season, now);
    const state = inSeason && this.windowSchedulePermits();
    for (const target of season.switches) {
      let scheduled = this.seasonSwitches.get(target);
      if (!inSeason && !scheduled) continue;
      const device = this.requireSwitch(target);
      if (!scheduled || scheduled.state !== state) {
        scheduled = { state, settled: false, attempts: 0, attemptedAt: 0 };
        this.seasonSwitches.set(target, scheduled);
      }
      // A switch that dropped out may come back in either position, so it is
      // asked again on return.
      if (device.observedAt !== null && device.observed === null) {
        scheduled.settled = false;
        scheduled.attempts = 0;
        if (!inSeason) this.seasonSwitches.delete(target);
        continue;
      }
      if (device.observed === state) scheduled.settled = true;
      if (scheduled.settled) {
        if (!inSeason) this.seasonSwitches.delete(target);
        continue;
      }
      const delay = Math.min(
        seasonRetryMs * 2 ** (scheduled.attempts - 1),
        maxSeasonRetryMs,
      );
      if (scheduled.attempts > 0 && now - scheduled.attemptedAt < delay)
        continue;
      scheduled.attempts += 1;
      scheduled.attemptedAt = now;
      void this.setSwitch(target, state, {
        actor: systemActor,
        source: 'window_season',
        reason: 'Window schedule',
      }).catch(() => undefined);
    }
  }

  private windowBrightness(): number {
    return windowBrightnessAt(
      this.windowLighting!,
      this.sunElevation,
      this.clock.now(),
    );
  }

  private isSeasonal(target: string): boolean {
    const govee = this.state.lighting.devices[target]?.govee;
    return govee !== undefined && this.seasonalIntents.has(govee);
  }

  /**
   * In season the window shows the effect loop in every scene that lights it.
   * Daylight, off intent, external control and a hand-picked colour still win.
   */
  private applyWindowSeason(target: string, power: boolean): boolean {
    const season = this.windowLighting?.seasonal;
    if (!season) return false;
    const device = this.requireDevice(target);
    const current = device.govee && this.seasonalIntents.get(device.govee);
    const available = this.adapter.goveeCapabilities?.[target]?.effects ?? [];
    const effects = season.effects.filter((name) => available.includes(name));
    const wanted =
      power &&
      effects.length >= 2 &&
      device.ownership.rgb?.kind !== 'override' &&
      device.ownership.colorTemperature?.kind !== 'override' &&
      seasonActive(season, this.clock.now());
    if (!wanted) {
      if (!current) return false;
      this.invalidateLightingTarget(target);
      const intent = this.activeSceneDefinition?.govee?.[target];
      this.setGoveeIntent(target, intent);
      if (!intent) {
        const scene = this.sceneColour(device);
        Object.assign(device.effectiveDesired, scene.values);
        Object.assign(device.ownership, scene.ownership);
      }
      return true;
    }
    const now = this.clock.now();
    if (current) {
      if (device.govee!.status !== 'failed') return false;
      current.failedAt ??= now;
      const delay = Math.min(
        seasonRetryMs * 2 ** this.seasonFailures,
        maxSeasonRetryMs,
      );
      if (now - current.failedAt < delay) return false;
      this.seasonFailures += 1;
    }
    this.invalidateLightingTarget(target);
    // The clock picks the first effect, so a new scene or a restart does not
    // always begin the loop from the same one.
    const first =
      Math.floor(now / (season.intervalSeconds * 1000)) % effects.length;
    this.setGoveeIntent(target, {
      rotation: {
        effects: [...effects.slice(first), ...effects.slice(0, first)],
        intervalSeconds: season.intervalSeconds,
      },
    });
    this.seasonalIntents.set(device.govee!, {});
    delete device.effectiveDesired.rgb;
    delete device.effectiveDesired.colorTemperature;
    delete device.ownership.rgb;
    delete device.ownership.colorTemperature;
    return true;
  }

  /** The active scene's own colour for a lamp, as scene-owned intent. */
  private sceneColour(device: DeviceRuntime): {
    values: LightingValues;
    ownership: DeviceRuntime['ownership'];
  } {
    const { rgb, colorTemperature } = device.baselineDesired;
    const owner = {
      kind: 'scene' as const,
      revision: this.state.lighting.sceneRevision,
    };
    if (rgb) return { values: { rgb }, ownership: { rgb: owner } };
    return colorTemperature === undefined
      ? { values: {}, ownership: {} }
      : {
          values: { colorTemperature },
          ownership: { colorTemperature: owner },
        };
  }

  private async reconcileWindowLighting(force = false): Promise<void> {
    this.followWindowSchedule();
    if (
      !this.windowLighting ||
      this.requireDevice(this.windowLighting.target).externalControl
    )
      return;
    const guard = this.lightingExecutionGuards.get(this.windowLighting.target);
    if (guard && !guard())
      this.lightingExecutionGuards.delete(this.windowLighting.target);
    const changed = this.applyWindowLightingPolicy();
    const target = this.windowLighting.target;
    // A new mode can find the previous step still in flight; it has no
    // generation yet and is requested on the next pass.
    const { govee, effectiveDesired } = this.requireDevice(target);
    const unsent =
      govee?.status === 'pending' &&
      !govee.controlId &&
      effectiveDesired.power === true;
    if (!changed && !force && !unsent) return;
    this.ledger.supersedePending('Window lighting conditions changed', target);
    this.startConvergenceAttempt(this.state.lighting.sceneRevision, target);
    this.publish(['lighting', 'commands']);
    await this.reconcileScene(
      this.state.lighting.sceneRevision,
      undefined,
      new Set(),
      {
        onlyTargets: new Set([target]),
        allowInFlight: true,
      },
    );
  }

  readonly stream: StateEventStream;
  readonly ledger: CommandLedger;
  readonly adapter: LightingAdapter;
  readonly switchAdapter: SwitchAdapter;
  private readonly sceneDefinitions: Map<string, LightingScene>;
  get goveeCapabilities(): GoveeCapabilities {
    return structuredClone(this.adapter.goveeCapabilities ?? {});
  }

  private readonly goveeTransitionTargets = new Set<string>();
  /**
   * The zone mask Lugn last delivered to a zoned fixture. Fixtures remember their
   * mask through whole OFF/ON, and a zone ON while lit can relight an OFF zone,
   * so transitions send only the toggles that change, and an ON from OFF into
   * the stored mask needs no staging. Absent means unknown.
   */
  private readonly goveeZoneMasks = new Map<
    string,
    { main: boolean; ring: boolean }
  >();
  /**
   * The vendor static white/RGB Lugn last delivered. A zones-only preset skips an
   * unchanged one: every cloud write while the fixture comes up is another
   * chance to disturb its mask. Effects and handoffs make it unknown.
   */
  private readonly goveeStaticColors = new Map<string, string>();
  private readonly lightingTargetGenerations = new Map<string, number>();
  private readonly goveeRotationTimers = new Map<string, TimerHandle>();
  private invalidateLightingTarget(target: string): void {
    this.clearGoveeRotation(target);
    const device = this.state?.lighting.devices[target];
    if (device) delete device.goveeStaticControlId;
    this.lightingTargetGenerations.set(
      target,
      (this.lightingTargetGenerations.get(target) ?? 0) + 1,
    );
    const govee = this.state?.lighting.devices[target]?.govee;
    if (govee) {
      delete govee.controlId;
      delete govee.activeEffect;
      govee.status = 'pending';
    }
  }

  private clearGoveeRotation(target: string): void {
    const timer = this.goveeRotationTimers.get(target);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.goveeRotationTimers.delete(target);
  }

  /** Timers are session state; durable intent alone never grants illumination. */
  private scheduleGoveeRotation(
    target: string,
    govee: NonNullable<DeviceLightingState['govee']>,
    permitted: ExecutionGuard,
    index: number,
  ): void {
    this.clearGoveeRotation(target);
    const rotation = govee.intent.rotation;
    const controlId = govee.controlId;
    if (!rotation || !controlId || !permitted()) return;
    const current = () => {
      const device = this.requireDevice(target);
      return (
        permitted() &&
        device.govee === govee &&
        govee.controlId === controlId &&
        !device.externalControl &&
        device.effectiveDesired.power === true &&
        !this.holds.blocks('lighting.activation', target)
      );
    };
    const timer = this.clock.setTimeout(() => {
      if (this.goveeRotationTimers.get(target) !== timer) return;
      this.goveeRotationTimers.delete(target);
      if (!current()) return;
      void this.advanceGoveeRotation(
        target,
        govee,
        permitted,
        (index + 1) % rotation.effects.length,
      );
    }, rotation.intervalSeconds * 1000);
    this.goveeRotationTimers.set(target, timer);
  }

  private async advanceGoveeRotation(
    target: string,
    govee: NonNullable<DeviceLightingState['govee']>,
    permitted: ExecutionGuard,
    index: number,
  ): Promise<void> {
    const effect = govee.intent.rotation?.effects[index];
    if (!effect || !permitted() || this.requireDevice(target).govee !== govee)
      return;
    const controlId = randomUUID();
    const id = `govee-rotation-${controlId}`;
    govee.controlId = controlId;
    govee.activeEffect = effect;
    govee.status = 'pending';
    const current = () => {
      const device = this.requireDevice(target);
      return (
        permitted() &&
        device.govee === govee &&
        govee.controlId === controlId &&
        !device.externalControl &&
        device.effectiveDesired.power === true &&
        !this.holds.blocks('lighting.activation', target)
      );
    };
    // Register before dispatch/publication can yield to an external handoff.
    const promise = Promise.resolve().then(async () => {
      if (!current()) return;
      const capability = this.adapter.goveeCapabilities?.[target];
      if (
        !capability?.effects.includes(effect) ||
        (govee.intent.zones && !capability.zones)
      )
        throw new Error('Govee rotation capability unavailable');
      // A running effect is not reconciled, so the window's daylight
      // brightness travels with the next step.
      const device = this.requireDevice(target);
      const brightness = device.effectiveDesired.brightness;
      const dim =
        target === this.windowLighting?.target &&
        brightness !== undefined &&
        device.observed.power === true &&
        !lightingFeedbackMatches(
          'brightness',
          brightness,
          device.observed.brightness,
        );
      await this.adapter.dispatch({
        id,
        target,
        ...(dim
          ? { values: { power: true, brightness } }
          : { values: {}, goveeOnly: true as const }),
        isCurrent: current,
        govee: {
          effect,
          ...(govee.intent.zones ? { zones: govee.intent.zones } : {}),
          ...(this.seasonalIntents.has(govee)
            ? { keepLitOnFailure: true as const }
            : {}),
          controlId,
        },
      });
    });
    this.lightingTransportsInFlight.set(id, target);
    this.lightingTransportPromises.set(id, { target, promise });
    this.publish(['lighting']);
    let sent = false;
    try {
      await promise;
      if (current()) {
        govee.status = 'sent';
        sent = true;
        if (this.seasonalIntents.has(govee)) this.seasonFailures = 0;
        this.addDiagnostic(
          'lighting.govee_sent',
          `Govee rotation step sent for ${target}; scene feedback unavailable`,
          { target, controlId, effect },
        );
      }
    } catch {
      if (current()) {
        govee.status = 'failed';
        this.addDiagnostic(
          'lighting.govee_failed',
          `Govee rotation stopped for ${target}; delivery failed`,
          { target, controlId, effect },
        );
      }
    } finally {
      this.lightingTransportPromises.delete(id);
      this.lightingTransportsInFlight.delete(id);
    }
    if (current()) this.publish(['lighting', 'diagnostics']);
    if (sent && current())
      this.scheduleGoveeRotation(target, govee, permitted, index);
  }

  private clampLightingTemperature(
    target: string,
    values: LightingValues,
  ): LightingValues {
    const range = this.adapter.goveeCapabilities?.[target]?.colorTemperature;
    return range && values.colorTemperature !== undefined
      ? {
          ...values,
          colorTemperature: Math.max(
            range.min,
            Math.min(range.max, values.colorTemperature),
          ),
        }
      : values;
  }

  private normalizeGoveeScene(scene: LightingScene): LightingScene {
    return {
      ...scene,
      lighting: Object.fromEntries(
        Object.entries(scene.lighting).map(([target, values]) => [
          target,
          this.clampLightingTemperature(target, values),
        ]),
      ),
    };
  }

  /** Refresh editor metadata without actuating or replacing applied intent. */
  refreshGoveeCapabilities(): void {
    if (this.disposed) return;
    for (const [id, scene] of this.sceneDefinitions)
      this.sceneDefinitions.set(id, this.normalizeGoveeScene(scene));
    for (const [target, device] of Object.entries(
      this.state.lighting.devices,
    )) {
      device.baselineDesired = this.clampLightingTemperature(
        target,
        device.baselineDesired,
      );
      device.effectiveDesired = this.clampLightingTemperature(
        target,
        device.effectiveDesired,
      );
    }
    if (this.activeSceneDefinition)
      this.activeSceneDefinition = this.normalizeGoveeScene(
        this.activeSceneDefinition,
      );
    this.publish(['lighting']);
  }

  private validateGoveeScene(scene: LightingScene): void {
    for (const [target, intent] of Object.entries(scene.govee ?? {})) {
      const capability = this.adapter.goveeCapabilities?.[target];
      if (
        !capability ||
        goveeEffectNames(intent).some(
          (effect) => !capability.effects.includes(effect),
        ) ||
        (intent.zones && !capability.zones)
      )
        throw new Error(`Unsupported Govee scene for ${target}`);
    }
  }

  private setGoveeIntent(target: string, intent?: GoveeSceneIntent): void {
    const device = this.requireDevice(target);
    if (device.govee || intent) this.goveeTransitionTargets.add(target);
    if (intent)
      device.govee = { intent: structuredClone(intent), status: 'pending' };
    else delete device.govee;
  }

  /**
   * True when the vendor static colour reset would repeat the one Lugn last
   * delivered: no effect, handoff, explicit static preset or mismatching
   * report since, and both ceiling zones known to be lit. Each reset is a
   * cloud call in the lamp's queue, so a dial turn must not send one a step.
   */
  private goveeStaticColorDelivered(
    target: string,
    color: GoveeStaticColor,
  ): boolean {
    if (this.goveeTransitionTargets.has(target)) return false;
    if (this.goveeStaticColors.get(target) !== JSON.stringify(color))
      return false;
    if (!this.adapter.goveeCapabilities?.[target]?.zones) return true;
    const zones = this.goveeZoneMasks.get(target);
    return zones?.main === true && zones.ring === true;
  }

  /**
   * A report whose colour differs from the delivered vendor static colour
   * (another app, a vendor scene that Matter happens to show) makes it
   * unknown, so the next positive command resets the vendor mode again.
   */
  private forgetMismatchedGoveeStaticColor(
    observation: LightingObservation,
  ): void {
    const delivered = this.goveeStaticColors.get(observation.target);
    if (delivered === undefined) return;
    const color = JSON.parse(delivered) as GoveeStaticColor;
    const { rgb, colorTemperature } = observation.values;
    if (
      (rgb !== undefined && !lightingFeedbackMatches('rgb', color.rgb, rgb)) ||
      (colorTemperature !== undefined &&
        !lightingFeedbackMatches(
          'colorTemperature',
          color.colorTemperature,
          colorTemperature,
        ))
    )
      this.goveeStaticColors.delete(observation.target);
  }

  /** The requested white/RGB for a vendor static mode; the adapter clamps Kelvin. */
  private goveeStaticColor(
    target: string,
    values: LightingValues,
  ): GoveeStaticColor {
    const desired = this.requireDevice(target).effectiveDesired;
    return values.rgb
      ? { rgb: values.rgb }
      : values.colorTemperature !== undefined
        ? { colorTemperature: values.colorTemperature }
        : desired.rgb
          ? { rgb: desired.rgb }
          : {
              colorTemperature:
                desired.colorTemperature ??
                this.adapter.goveeCapabilities?.[target]?.colorTemperature
                  ?.min ??
                2700,
            };
  }

  get scenes(): ReadonlyMap<string, LightingScene> {
    return this.sceneDefinitions;
  }
  readonly state: RoomState;
  private readonly holds: AutomationHolds;
  private readonly musicController: MusicController;
  private readonly musicAutomation: MusicAutomation;
  private readonly computerPlayback: ComputerPlaybackControl | undefined;
  private readonly computerAudioInputs: Readonly<
    Record<string, { source: string }>
  >;
  private readonly roomSessions: RoomSessions;
  private lastNonOffSceneId: string | null = null;
  private bilresaPriorVolumeAutomation: boolean | null = null;
  private musicVolumeEnableIntentRevision = 0;
  private readonly lastMusicDecisionContexts = new Map<string, string>();
  private readonly convergenceTimeoutMs: number;
  private readonly dialTurnFadeMs: number;
  private readonly retryDelayMs: number;
  private readonly continuityMs: number;
  private readonly switchFeedbackTimeoutMs: number;
  private readonly lightingFeedbackTimers = new Map<string, TimerHandle>();
  private readonly lightingDeliveryAttempts = new Map<string, number>();
  private readonly exhaustedLightingDeliveryKeys = new Set<string>();
  private readonly forceOffTargetsByRevision = new Map<number, Set<string>>();
  private readonly switchFeedbackTimers = new Map<string, TimerHandle>();
  private nextSwitchCommandId = 0;
  private readonly prelightTargets: Readonly<Record<string, LightingValues>>;
  private readonly prelightMaxDurationMs: number;
  private readonly prelightMaxHoldMs: number;
  private normalDefaultScene: LightingScene | undefined;
  private activeSceneDefinition: LightingScene | undefined;
  private defaultSceneOnOccupancy: LightingScene | undefined;
  private nextDiagnosticId = 0;
  private nextEventId = 0;
  private readonly unsubscribers: Array<() => void> = [];
  private readonly retryTimers = new Map<string, ScheduledRetry>();
  private continuityTimer: TimerHandle | undefined;
  private continuityTimerGeneration = 0;
  private readonly convergenceStartedAt = new Map<number, number>();
  private readonly targetConvergenceStartedAt = new Map<string, number>();
  private readonly manualLightingWhileEmpty = new Set<string>();
  private externalLightingEmptyBoundary = 0;
  private readonly externalLightingIntent = new Map<
    string,
    {
      effectiveDesired: DeviceLightingState['effectiveDesired'];
      ownership: DeviceLightingState['ownership'];
      activationHold?: AutomationHold;
      manualWhileEmpty: boolean;
      explicitPower: boolean;
      executionGuard?: ExecutionGuard;
      emptyBoundary: number;
    }
  >();
  private readonly lightingTransportPromises = new Map<
    string,
    { target: string; promise: Promise<void> }
  >();
  private lastConfirmedPresence: 'occupied' | 'confirmed_empty' | 'unknown' =
    'unknown';
  private presenceTransitionGeneration = 0;
  private readonly enforcedLightingTargets = new Set<string>();
  private lightingEnforcementTimer: TimerHandle | undefined;
  private disposed = false;
  private readonly acquiringMusicFades = new Set<string>();
  private readonly musicFadeOwners = new Map<
    string,
    { requestId: string | undefined; id: string; isCurrent: ExecutionGuard }
  >();
  private readonly selectorFeedbackTargets = new Set<string>();
  private readonly attributedMusicSourceCommands = new Set<string>();
  private readonly interventionListeners = new Set<
    (event: Intervention) => void
  >();
  private readonly lightingExecutionGuards = new Map<string, ExecutionGuard>();
  private readonly bedtimeMorningLighting = new Map<
    string,
    {
      routineId: string;
      targets: ReadonlySet<string>;
      /** The scene the morning hands the room back to at its end. */
      returnScene: string | undefined;
      isCurrent: ExecutionGuard;
    }
  >();
  private readonly musicExecutionGuards = new Map<
    string,
    { requestId: string | undefined; isCurrent: ExecutionGuard }
  >();
  private publicationBatchDepth = 0;
  private readonly pendingPublicationDomains = new Set<
    StateUpdate['domains'][number]
  >();
  private readonly reportPublicationIntervalMs: number;
  /** Monotonic time of the last state publication. */
  private lastPublishedAt = Number.NEGATIVE_INFINITY;
  private reportPublicationTimer: TimerHandle | undefined;
  private readonly intentByRevision = new Map<number, IntentProvenance>();
  private readonly fastPathEventByCommand = new Map<string, string>();
  private readonly acceptedLightingCommandIds = new Set<string>();
  private readonly inFlightLightingCommandIds = new Set<string>();
  // Pending commands whose adapter could not confirm delivery, with the
  // values observed before they were issued. A later report of exactly those
  // values shows the light never changed, which counts as a recovery.
  private readonly undeliveredLightingCommands = new Map<
    string,
    { deliveryKey: string; observedBefore: LightingValues }
  >();
  // Delivery keys that already used that recovery; cleared when feedback
  // confirms a command for the light, so an endpoint that keeps failing cannot
  // grant unlimited retries.
  private readonly undeliveredRecoveryKeys = new Set<string>();
  private readonly lightingTransportsInFlight = new Map<string, string>();
  private readonly fastPathMonotonicOrigins = new Map<string, number>();
  private readonly fastPathTimeoutTimers = new Map<string, TimerHandle>();
  private readonly fastPathPrelightExpectedValues = new Map<
    string,
    Readonly<Record<string, LightingValues>>
  >();
  private activePrelightFastPathEventId: string | undefined;
  private confirmedEmptyFastPathEventId: string | undefined;
  private prelightActive = false;
  private prelightPreviewActive = false;
  private prelightTimer: TimerHandle | undefined;
  private prelightStartedAt = 0;
  private prelightFinishPromise: Promise<Set<string>> | undefined;
  private prelightFinishTargets = new Set<string>();
  private prelightSnapshot = new Map<string, LightingValues>();
  private prelightAppliedValues = new Map<string, LightingValues>();
  private restoredIntentAwaitingOccupancy = false;
  private readonly explicitPowerWhileAwaitingOccupancy = new Set<string>();
  private restoredContinuityPending = false;
  private suppressInitialEmptyContinuity = false;

  constructor(
    private readonly clock: Clock,
    options: EngineOptions = {},
  ) {
    this.convergenceTimeoutMs = options.convergenceTimeoutMs ?? 60_000;
    this.dialTurnFadeMs = options.dialTurnFadeMs ?? 100;
    this.reportPublicationIntervalMs = options.reportPublicationIntervalMs ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 2_000;
    this.holds = new AutomationHolds(clock);
    this.continuityMs = options.continuityMs ?? 20 * 60_000;
    this.switchFeedbackTimeoutMs = options.switchFeedbackTimeoutMs ?? 10_000;
    if (
      !Number.isFinite(this.switchFeedbackTimeoutMs) ||
      this.switchFeedbackTimeoutMs < 1 ||
      this.switchFeedbackTimeoutMs > 60_000
    )
      throw new Error('switchFeedbackTimeoutMs must be between 1 and 60000');
    this.prelightTargets = Object.fromEntries(
      Object.entries(options.prelight?.targets ?? {}).map(
        ([target, values]) => [
          SemanticLightingIdSchema.parse(target),
          LightingValuesSchema.parse(values),
        ],
      ),
    );
    this.prelightMaxDurationMs = options.prelight?.maxDurationMs ?? 5_000;
    if (
      !Number.isFinite(this.prelightMaxDurationMs) ||
      this.prelightMaxDurationMs < 1_000 ||
      this.prelightMaxDurationMs > 30_000
    )
      throw new Error('prelight.maxDurationMs must be between 1000 and 30000');
    this.prelightMaxHoldMs =
      options.prelight?.maxHoldMs ??
      Math.max(15_000, this.prelightMaxDurationMs);
    if (
      !Number.isFinite(this.prelightMaxHoldMs) ||
      this.prelightMaxHoldMs < this.prelightMaxDurationMs ||
      this.prelightMaxHoldMs > 60_000
    )
      throw new Error(
        'prelight.maxHoldMs must be between prelight.maxDurationMs and 60000',
      );
    this.adapter = options.adapter ?? new SimulatedLightingAdapter(clock);
    this.switchAdapter =
      options.switchAdapter ?? new SimulatedSwitchAdapter(clock);
    this.stream = new StateEventStream(options.stateHistoryLimit);
    this.ledger = new CommandLedger(clock, options.commandAttributionWindowMs);
    const scenes = (options.scenes ?? defaultScenes).map((scene) =>
      this.normalizeGoveeScene(SceneSchema.parse(scene)),
    );
    this.sceneDefinitions = new Map(scenes.map((scene) => [scene.id, scene]));
    const restoredIntent =
      options.restoredLightingIntent === undefined
        ? undefined
        : LightingIntentSnapshotSchema.parse(options.restoredLightingIntent);
    if (
      restoredIntent &&
      restoredIntent.currentScene !== null &&
      !this.scenes.has(restoredIntent.currentScene)
    )
      throw new Error(`Unknown restored scene: ${restoredIntent.currentScene}`);
    this.normalDefaultScene =
      options.defaultSceneId === undefined
        ? undefined
        : this.scenes.get(options.defaultSceneId);
    if (options.defaultSceneId !== undefined) {
      if (!this.normalDefaultScene)
        throw new Error(`Unknown default scene: ${options.defaultSceneId}`);
    }
    this.defaultSceneOnOccupancy = this.normalDefaultScene;
    const devices: Record<string, DeviceRuntime> = {};
    for (const id of options.deviceIds ?? [
      'lighting.ceiling',
      'lighting.desk',
    ]) {
      const semanticId = SemanticLightingIdSchema.parse(id);
      devices[semanticId] = {
        observed: {},
        baselineDesired: {},
        effectiveDesired: {},
        ownership: {},
        availability: 'available',
      };
    }
    for (const target of Object.keys(this.prelightTargets))
      if (!devices[target])
        throw new Error(
          `Prelight target is not a configured device: ${target}`,
        );
    this.windowLighting =
      options.windowLighting === undefined
        ? undefined
        : WindowLightingSchema.parse(options.windowLighting);
    if (this.windowLighting) {
      if (!devices[this.windowLighting.target])
        throw new Error(
          `Window light is not a configured device: ${this.windowLighting.target}`,
        );
      this.enforcedLightingTargets.add(this.windowLighting.target);
      for (const id of this.windowLighting.seasonal?.switches ?? [])
        if (!options.switchDeviceIds?.includes(id))
          throw new Error(`Seasonal switch is not a configured device: ${id}`);
    }
    const controlModes = LightingControlModesSchema.parse(
      options.lightingControlModes ?? {},
    );
    for (const [target, mode] of Object.entries(controlModes)) {
      if (!devices[target])
        throw new Error(
          `Lighting control target is not a configured device: ${target}`,
        );
      if (mode === 'enforce') this.enforcedLightingTargets.add(target);
    }
    if (
      restoredIntent &&
      Object.keys(restoredIntent.devices).sort().join('\0') !==
        Object.keys(devices).sort().join('\0')
    )
      throw new Error('Restored lighting devices do not match engine devices');
    if (
      restoredIntent?.appliedScene &&
      Object.keys(restoredIntent.appliedScene.lighting).some(
        (target) => !Object.hasOwn(devices, target),
      )
    )
      throw new Error(
        'Restored applied scene targets do not match engine devices',
      );
    if (
      restoredIntent?.activationHolds?.some(
        (hold) => !Object.hasOwn(devices, hold.target),
      )
    )
      throw new Error('Restored activation holds do not match engine devices');
    if (
      restoredIntent?.appliedScene &&
      restoredIntent.currentScene !== null &&
      restoredIntent.appliedScene.id !== restoredIntent.currentScene
    )
      throw new Error(
        'Restored applied scene does not match its active scene ID',
      );
    const preserveRestoredDefinition =
      restoredIntent?.currentScene != null &&
      options.preserveRestoredSceneIds?.includes(
        restoredIntent.currentScene,
      ) === true;
    const preservedAppliedScene: LightingScene | undefined =
      restoredIntent &&
      (preserveRestoredDefinition || restoredIntent.currentScene === null)
        ? (restoredIntent.appliedScene ??
          (restoredIntent.currentScene
            ? {
                id: restoredIntent.currentScene,
                name: this.scenes.get(restoredIntent.currentScene)!.name,
                lighting: Object.fromEntries(
                  Object.entries(restoredIntent.devices)
                    .filter(
                      ([, device]) =>
                        Object.keys(device.baselineDesired).length > 0,
                    )
                    .map(([target, device]) => [
                      target,
                      { ...device.baselineDesired },
                    ]),
                ),
              }
            : undefined))
        : undefined;
    // A deadline that passed while Lugn was down no longer applies, but the
    // lighting it belonged to is still what the room returns to.
    const restoredContinuityExpired =
      restoredIntent?.continuityExpiresAt !== null &&
      restoredIntent?.continuityExpiresAt !== undefined &&
      restoredIntent.continuityExpiresAt <= clock.now();
    const restoredWindowEffect =
      this.windowLighting?.presenceMode !== 'room' &&
      this.windowLighting !== undefined &&
      restoredIntent?.devices[this.windowLighting.target]?.govee != null;
    const detachedOffDefinition: LightingScene | undefined =
      restoredIntent?.detachedOffScene === true &&
      restoredIntent.currentScene === null &&
      Object.keys(devices).length > 0 &&
      Object.values(restoredIntent.devices).every(
        (device) => device.effectiveDesired.power === false,
      )
        ? {
            id: 'scene.all_off',
            name: 'Helt släckt',
            lighting: Object.fromEntries(
              Object.entries(restoredIntent.devices).map(([target, device]) => [
                target,
                { ...device.baselineDesired, power: false },
              ]),
            ),
          }
        : undefined;
    const hasRestoredIntent =
      restoredIntent !== undefined &&
      ((restoredIntent.sceneRevision > 0 &&
        restoredIntent.currentScene !== null) ||
        Object.entries(restoredIntent.devices).some(
          ([target, device]) =>
            target !== this.windowLighting?.target &&
            (Object.keys(device.baselineDesired).length > 0 ||
              Object.keys(device.effectiveDesired).length > 0 ||
              Object.keys(device.ownership).length > 0),
        ));
    if (hasRestoredIntent) {
      // After a long gap, intent that is off everywhere is safe to reassert
      // at once. Anything that lights a lamp waits for a confirmed entry.
      this.restoredIntentAwaitingOccupancy =
        !restoredContinuityExpired ||
        Object.values(restoredIntent!.devices).some(
          ({ effectiveDesired }) =>
            effectiveDesired.power === true ||
            (effectiveDesired.power !== false &&
              (effectiveDesired.brightness ?? 0) > 0),
        );
      this.defaultSceneOnOccupancy = undefined;
    }
    this.restoredContinuityPending =
      restoredIntent !== undefined &&
      !restoredContinuityExpired &&
      restoredIntent.continuityExpiresAt !== null;
    this.suppressInitialEmptyContinuity = restoredContinuityExpired;
    if (restoredIntent) {
      for (const [target, intent] of Object.entries(restoredIntent.devices)) {
        const device = devices[target];
        if (!device)
          throw new Error(`Unknown restored lighting device: ${target}`);
        if (
          Object.values(intent.ownership).some(
            (ownership) =>
              ownership.kind === 'scene' &&
              ownership.revision > restoredIntent.sceneRevision,
          )
        )
          throw new Error('Restored ownership exceeds its scene revision');
        if (
          hasRestoredIntent ||
          (target === this.windowLighting?.target &&
            (restoredWindowEffect ||
              Object.values(intent.ownership).some(
                (owner) => owner.kind === 'override',
              )))
        ) {
          device.baselineDesired = {
            ...this.clampLightingTemperature(target, intent.baselineDesired),
          };
          device.effectiveDesired = {
            ...this.clampLightingTemperature(target, intent.effectiveDesired),
          };
          device.ownership = structuredClone(intent.ownership);
        }
      }
      if (hasRestoredIntent && !preserveRestoredDefinition) {
        const restoredScene = restoredIntent.currentScene
          ? this.scenes.get(restoredIntent.currentScene)
          : undefined;
        for (const [target, values] of Object.entries(
          restoredScene?.lighting ?? {},
        )) {
          const device = devices[target];
          if (!device) continue;
          // Scene edits may change color mode. Baseline follows the saved scene;
          // an explicit override in the other color mode remains human intent.
          if (
            values.rgb !== undefined ||
            values.colorTemperature !== undefined
          ) {
            const color =
              values.rgb !== undefined
                ? { rgb: values.rgb }
                : { colorTemperature: values.colorTemperature! };
            device.baselineDesired = mergeLightingValues(
              device.baselineDesired,
              color,
            );
            const property =
              values.rgb !== undefined ? 'rgb' : 'colorTemperature';
            const opposite = property === 'rgb' ? 'colorTemperature' : 'rgb';
            const manualOpposite =
              device.ownership[opposite]?.kind === 'override';
            const ownsColor =
              device.ownership[property]?.kind === 'scene' ||
              device.ownership[opposite]?.kind === 'scene';
            const synchronizeCct =
              property === 'colorTemperature' && values.power !== false;
            if (!manualOpposite && (ownsColor || synchronizeCct)) {
              device.effectiveDesired = mergeLightingValues(
                device.effectiveDesired,
                color,
              );
              delete device.ownership[opposite];
              device.ownership[property] = {
                kind: 'scene',
                revision: restoredIntent.sceneRevision,
              };
            }
          }
          for (const property of ['power', 'brightness'] as const) {
            const sceneValue = values[property];
            if (
              sceneValue === undefined ||
              device.ownership[property]?.kind !== 'scene'
            )
              continue;
            Object.assign(device.baselineDesired, { [property]: sceneValue });
            Object.assign(device.effectiveDesired, { [property]: sceneValue });
            device.ownership[property] = {
              kind: 'scene',
              revision: restoredIntent.sceneRevision,
            };
          }
        }
      }
    }
    const switches: Record<string, DeviceSwitchState> = {};
    for (const id of options.switchDeviceIds ?? []) {
      const target = SemanticSwitchIdSchema.parse(id);
      if (switches[target])
        throw new Error(`Duplicate semantic switch: ${target}`);
      switches[target] = {
        observed: null,
        requested: null,
        availability: 'unavailable',
        observedAt: null,
        observedProvenance: null,
        requestedProvenance: null,
        latestCommandId: null,
      };
    }
    this.computerPlayback = options.computerPlayback;
    this.computerAudioInputs = options.computerAudioInputs ?? {};
    const musicAdapter: MusicAdapter =
      options.music?.adapter ?? new SimulatedMusicAdapter(clock);
    const guardedMusicAdapter: MusicAdapter = {
      dispatch: (command, signal) => {
        const record = this.musicController.state.commands.find(
          (item) => item.id === command.id,
        );
        const guard = this.musicExecutionGuards.get(
          musicGuardKey(command.target, command.requested.property),
        );
        if (guard && guard.requestId === record?.provenance.requestId)
          this.assertExecution(guard.isCurrent);
        return musicAdapter.dispatch(command, signal);
      },
      subscribe: (listener) =>
        musicAdapter.subscribe((observation) => {
          const previous =
            this.musicController?.state.devices[observation.target]?.observed;
          const changed =
            previous &&
            (previous.source !== observation.values.source ||
              previous.playback !== observation.values.playback);
          const selector = changed
            ? this.attributeMusicSelectorFeedback(
                observation,
                previous,
                options.music?.feedbackTimeoutMs ?? 10_000,
              )
            : undefined;
          if (
            selector &&
            observation.values.playback === 'playing' &&
            previous?.playback !== 'playing'
          )
            this.selectorFeedbackTargets.add(observation.target);
          try {
            listener(observation);
          } finally {
            this.selectorFeedbackTargets.delete(observation.target);
          }
          if (
            !selector &&
            previous?.source != null &&
            observation.available &&
            observation.values.source !== null &&
            observation.values.source !== previous.source &&
            this.musicController.state.devices[observation.target]?.observed
              .source === observation.values.source
          )
            this.noteIntervention({
              domain: 'music',
              target: observation.target,
            });
        }),
    };
    // Preserve optional live adapter status support (including simulated adapters
    // whose readStatus implementation is installed after engine construction).
    Object.defineProperty(guardedMusicAdapter, 'readStatus', {
      get: () => musicAdapter.readStatus?.bind(musicAdapter),
    });
    this.musicController = new MusicController(
      clock,
      { ...options.music, adapter: guardedMusicAdapter },
      () => {
        this.computerPlayback?.observe();
        this.musicAutomation?.reconcileComputerPlayback();
        this.musicAutomation?.reconcileReceiverPlayback();
        this.musicAutomation?.reconcilePassiveRestoration();
        this.musicAutomation?.reconcileSourceVolume();
        this.publish(['music']);
      },
    );
    this.musicAutomation = new MusicAutomation({
      targets: Object.keys(options.music?.targets ?? {}),
      ...(options.musicVolumeSettings === undefined
        ? {}
        : { volumeSettings: options.musicVolumeSettings }),
      ...(options.musicVolumeSettingsGeneration === undefined
        ? {}
        : { volumeSettingsGeneration: options.musicVolumeSettingsGeneration }),
      clock,
      holds: this.holds,
      authorityControlBlocked: (target) =>
        this.musicController.volumeAuthorityBlocked(target),
      getState: (target) => this.musicController.getState(target),
      getCommands: () => this.musicController.state.commands,
      sourceForVolumeTrim: (target, allowSettling) =>
        this.musicController.sourceForVolumeTrim(target, allowSettling),
      ...(options.computerPlayback === undefined
        ? {}
        : { computerPlayback: options.computerPlayback }),
      request: (target, request, provenance) =>
        this.dispatchMusicRequest(target, request, provenance),
      openComputerInput: (target, provenance) =>
        this.openComputerInput(target, provenance),
      cancelAutomaticFade: (target) => this.musicController.cancelFade(target),
      startAutomaticFade: (request, provenance) =>
        this.startMusicFade(request, provenance),
      ...(options.musicAutomaticFades === undefined
        ? {}
        : { automaticFades: options.musicAutomaticFades }),
      onChange: () => this.publish(['music', 'intent']),
      onPauseReleased: (target, endedAt) => {
        this.musicController.releasePauseIntent(target, endedAt);
        this.addDiagnostic(
          'music.pause_released',
          `Manual Pause released for ${target}: room session ended`,
          { target, endedAt },
        );
      },
      onPolicyTick: () => {
        if (this.refreshMusicDecisions()) this.publish(['music']);
      },
      onError: (target, operation) => {
        this.addDiagnostic(
          'music.automation_unconfirmed',
          `Music automation could not ${operation} for ${target}`,
          { target, operation },
        );
        this.publish(['music', 'diagnostics']);
      },
    });
    this.musicController.setSourceTrimConfigured((target) =>
      this.musicAutomation.isSourceVolumeManaged(target),
    );
    this.musicController.setVolumeRequestGuard(
      (target, provenance, volume, fadeStart) => {
        const guard = this.musicExecutionGuards.get(`${target}:volume`);
        if (guard && guard.requestId === provenance.requestId)
          this.assertExecution(guard.isCurrent);
        this.musicAutomation.assertVolumeRequestAllowed(
          target,
          provenance,
          volume,
          fadeStart,
        );
      },
    );
    this.musicController.setRecoveryPolicyGuard((command) => {
      const guard = this.musicExecutionGuards.get(
        musicGuardKey(command.target, command.requested.property),
      );
      if (
        guard?.requestId === command.provenance.requestId &&
        guard &&
        !guard.isCurrent()
      )
        return null;
      if (
        command.provenance.reason === 'open computer input' &&
        (this.computerPlayback?.needsInputOpen?.(command.target) !== true ||
          this.holds.blocks('music.playback', command.target))
      )
        return null;
      return this.musicAutomation.recoveryAuthorization(command);
    });
    this.musicController.setExternalVolumeChangeHandler(
      (target, volume, provenance) => {
        this.noteIntervention({ domain: 'music', target });
        this.musicAutomation.noteExternalVolumeChange(
          target,
          volume,
          provenance,
        );
      },
    );
    this.musicController.setExternalPlaybackChangeHandler(
      (target, playback, provenance, changedAt) => {
        // A selector's attributed Playing feedback is no new human permission.
        if (this.selectorFeedbackTargets.has(target)) return;
        this.noteIntervention({ domain: 'music', target });
        // Receiver transport state does not describe desktop playback intent.
        if (this.computerPlayback?.handles(target)) return;
        this.musicAutomation.noteExternalPlaybackChange(
          target,
          playback,
          provenance,
          changedAt,
        );
      },
    );
    this.musicController.setFadeLifecycleHandler((event) =>
      this.musicAutomation.handleFadeLifecycle(event),
    );
    this.state = {
      revision: 0,
      updatedAt: clock.now(),
      session: null,
      presence: {
        state: 'unknown',
        personCount: null,
        continuityExpiresAt:
          restoredContinuityExpired || restoredIntent === undefined
            ? null
            : restoredIntent.continuityExpiresAt,
        home: { state: 'unknown', observedAt: null },
      },
      lighting: {
        currentScene:
          restoredIntent === undefined
            ? (this.defaultSceneOnOccupancy?.id ?? null)
            : hasRestoredIntent
              ? restoredIntent.currentScene
              : null,
        sceneRevision: restoredIntent?.sceneRevision ?? 0,
        devices,
      },
      switches: { devices: switches, commands: [] },
      music: this.musicController.state,
      computer: { devices: {} },
      intent: { holds: [] },
      commands: this.ledger.records,
      diagnostics: [],
      timings: [],
    };
    if (options.computerPlayback?.state)
      this.state.music.computerPlayback = options.computerPlayback.state;
    // Validate the initial snapshot once. Later publications validate each
    // changed domain through the same schemas in StateUpdateSchema.
    RoomStateSchema.parse(this.state);
    if (options.restoredMusicIntent) {
      const restoredMusic = MusicIntentSnapshotSchema.parse(
        options.restoredMusicIntent,
      );
      const targets = Object.keys(this.musicController.state.devices);
      if (
        Object.keys(restoredMusic.targets).length !== targets.length ||
        targets.some((target) => !Object.hasOwn(restoredMusic.targets, target))
      )
        throw new Error(
          'Restored music intent targets do not match configuration',
        );
      const restoredEnable = this.musicAutomation.restoreIntent(restoredMusic);
      this.bilresaPriorVolumeAutomation = restoredEnable
        ? restoredMusic.temporaryVolumeAutomationRestore
        : null;
      for (const [target, intent] of Object.entries(restoredMusic.targets)) {
        if (intent.playbackReleasedAt !== undefined)
          this.musicController.releasePauseIntent(
            target,
            intent.playbackReleasedAt,
          );
        if (intent.pause)
          this.musicController.restorePauseIntent(
            target,
            intent.pause.createdAt,
          );
      }
    }
    this.roomSessions = new RoomSessions(
      clock,
      options.roomSessionContinuityMs ?? 20 * 60_000,
      (session, transition, recoveringPauseBoundary) => {
        this.musicAutomation.handleRoomSession(session);
        if (recoveringPauseBoundary) {
          this.publish(['music', 'intent', 'diagnostics']);
          return;
        }
        this.state.session = session;
        if (transition)
          this.addDiagnostic(
            `session.${transition}`,
            `Room session ${transition}`,
            { ...session },
          );
        this.publish(['presence', 'session', 'diagnostics']);
      },
    );
    const restoredPause = Object.values(
      options.restoredMusicIntent?.targets ?? {},
    ).find((intent) => intent.pause?.sessionBoundary !== undefined)?.pause;
    if (restoredPause?.sessionBoundary !== undefined)
      this.roomSessions.restorePauseBoundary(restoredPause.sessionBoundary);
    const restoredScene = this.state.lighting.currentScene;
    const appliedSceneToRestore = hasRestoredIntent
      ? preservedAppliedScene
      : undefined;
    this.activeSceneDefinition = restoredScene
      ? (appliedSceneToRestore ?? this.scenes.get(restoredScene))
      : appliedSceneToRestore;
    if (appliedSceneToRestore && this.activeSceneDefinition) {
      // Complete legacy applied presets from their own values, not a newer
      // saved edit. Power, brightness and existing manual Kelvin stay intact.
      const completed = synchronizeSceneColorTemperature(
        this.activeSceneDefinition,
        2700,
      );
      for (const [target, values] of Object.entries(completed.lighting)) {
        const device = devices[target];
        if (!device || values.power === false) continue;
        const cct = values.colorTemperature;
        if (cct === undefined) continue;
        if (
          device.baselineDesired.colorTemperature === undefined &&
          device.baselineDesired.rgb === undefined
        )
          device.baselineDesired.colorTemperature = cct;
        if (
          device.effectiveDesired.power !== false &&
          device.effectiveDesired.colorTemperature === undefined &&
          device.effectiveDesired.rgb === undefined
        ) {
          device.effectiveDesired.colorTemperature = cct;
          device.ownership.colorTemperature = {
            kind: 'scene',
            revision: this.state.lighting.sceneRevision,
          };
        }
        const original = this.activeSceneDefinition.lighting[target]!;
        if (
          original.colorTemperature === undefined &&
          original.rgb === undefined
        )
          original.colorTemperature = cct;
      }
    }
    // A deleted active all-off preset keeps its lamp intent with a null label.
    // Recover its off semantics without resurrecting the deleted definition.
    const restoredDetachedOff =
      detachedOffDefinition !== undefined && restoredScene === null;
    if (restoredDetachedOff) this.activeSceneDefinition = detachedOffDefinition;
    if (hasRestoredIntent || restoredWindowEffect) {
      for (const [target, device] of Object.entries(devices)) {
        if (!hasRestoredIntent && target !== this.windowLighting?.target)
          continue;
        const saved = restoredIntent?.devices[target];
        const intent =
          saved && Object.hasOwn(saved, 'govee')
            ? saved.govee
            : this.activeSceneDefinition?.govee?.[target];
        if (
          intent &&
          (device.effectiveDesired.power !== false ||
            target === this.windowLighting?.target)
        )
          this.setGoveeIntent(target, intent);
      }
    }
    if (
      restoredScene !== null &&
      restoredScene !== 'scene.all_off' &&
      restoredScene !== 'scene.sleep'
    )
      this.lastNonOffSceneId = restoredScene;
    if (this.state.presence.continuityExpiresAt !== null)
      this.scheduleContinuityExpiry(this.state.presence.continuityExpiresAt);
    if (
      restoredScene === 'scene.all_off' ||
      restoredScene === 'scene.sleep' ||
      restoredDetachedOff
    ) {
      for (const [target, device] of Object.entries(devices)) {
        if (device.effectiveDesired.power === false)
          this.holds.set('lighting.activation', target, {
            actor: { type: 'automation', id: 'lugn.restore' },
            source: 'restored_lighting_intent',
            reason: 'Retained off scene; original actor is not persisted',
          });
      }
    }
    for (const hold of restoredIntent?.activationHolds ?? [])
      this.holds.restoreLightingActivation(hold);
    this.unsubscribers.push(
      // A lamp's report and the reconciliation it starts (synchronous unless
      // it sends something) publish once together, and reports in quick
      // succession share one publication (`reportPublicationIntervalMs`).
      this.adapter.subscribe((observation) =>
        this.batchReportPublications(() => this.handleObservation(observation)),
      ),
      this.switchAdapter.subscribe((observation) =>
        this.handleSwitchObservation(observation),
      ),
    );
    this.scheduleLightingEnforcement();
    this.publish([
      'presence',
      'session',
      'lighting',
      'switches',
      'music',
      'commands',
      'diagnostics',
      'timings',
    ]);
  }

  /** Orchestrators subscribe to attributed human intent, never raw telemetry. */
  subscribeInterventions(listener: (event: Intervention) => void): () => void {
    this.interventionListeners.add(listener);
    return () => this.interventionListeners.delete(listener);
  }

  private noteIntervention(event: Intervention): void {
    for (const listener of this.interventionListeners) listener(event);
  }

  /** Invalidate only transport work owned by this orchestration request. */
  cancelExecution(requestId: string): void {
    for (const [key, guard] of this.musicExecutionGuards) {
      if (
        guard.requestId === requestId &&
        !guard.isCurrent() &&
        key.endsWith(':playback')
      )
        this.computerPlayback?.invalidate(key.slice(0, -':playback'.length));
    }
    for (const [target, owner] of this.musicFadeOwners) {
      if (
        owner.requestId === requestId &&
        !owner.isCurrent() &&
        !this.acquiringMusicFades.has(target) &&
        this.musicController.state.fades[target]?.id === owner.id
      )
        this.musicController.cancelFade(target);
    }
  }

  private attributeMusicSelectorFeedback(
    observation: MusicObservation,
    previous: DeviceMusicState['observed'] | undefined,
    attributionMs: number,
  ): MusicCommandRecord | undefined {
    if (!observation.available) return undefined;
    const source = observation.values.source;
    const commands = this.musicController.state.commands;
    let command: MusicCommandRecord | undefined;

    // Bolt optimization: Iterating backward avoids O(N) allocation overhead compared to [...arr].reverse().find()
    for (let i = commands.length - 1; i >= 0; i--) {
      const item = commands[i]!;
      if (
        item.target === observation.target &&
        !['failed', 'superseded'].includes(item.status) &&
        observation.observedAt >= item.issuedAt &&
        this.clock.now() - item.issuedAt <= attributionMs &&
        (observation.commandId === item.id ||
          (observation.commandId === undefined &&
            !this.attributedMusicSourceCommands.has(item.id))) &&
        ((item.requested.property === 'source' &&
          previous?.source !== source &&
          item.requested.value === source) ||
          (item.requested.property === 'preset' &&
            observation.values.playback === 'playing' &&
            (observation.commandId === item.id ||
              source?.toLowerCase() ===
                (item.requested.value === 'spotify_dj'
                  ? 'spotify'
                  : 'optical'))))
      ) {
        command = item;
        break;
      }
    }

    if (command) {
      this.attributedMusicSourceCommands.add(command.id);
      for (const id of this.attributedMusicSourceCommands)
        if (!commands.some((item) => item.id === id))
          this.attributedMusicSourceCommands.delete(id);
    }
    return command;
  }

  automaticMusicPlaybackAllowed(target: string): boolean {
    return this.musicAutomation.automaticPlaybackAllowed(target);
  }

  /** Whether a running wake that started at `since` may start its music. */
  wakeMusicAllowed(target: string, since: number): boolean {
    return this.musicAutomation.wakePlaybackAllowed(target, since);
  }

  /** Lets the wake's play replace a Pause made before the wake started. */
  releaseWakeMusicPause(target: string, since: number): void {
    this.musicAutomation.releasePauseBefore(target, since);
  }

  private assertExecution(isCurrent?: ExecutionGuard): void {
    if (this.disposed || (isCurrent && !isCurrent()))
      throw new Error('Capability execution cancelled');
  }

  getMusicState(target: string): DeviceMusicState {
    return this.musicController.getState(target);
  }

  /** Adds a validated desktop observation to room state without driving automation. */
  acceptComputerObservation(observation: ComputerObservation): void {
    const parsed = ComputerObservationSchema.parse(observation);
    this.state.computer.devices[parsed.deviceId] = structuredClone(parsed);
    this.computerPlayback?.observe();
    this.musicAutomation.reconcileComputerPlayback();
    this.publish(['computer']);
  }

  /** Records display power policy status; it never drives other automation. */
  acceptComputerDisplay(snapshot: DisplayPowerSnapshot): void {
    const parsed = DisplayPowerSnapshotSchema.parse(snapshot);
    this.state.computer.displays = {
      ...this.state.computer.displays,
      [parsed.deviceId]: structuredClone(parsed),
    };
    this.publish(['computer']);
  }

  notifyComputerPlaybackChanged(): void {
    this.musicAutomation.reconcileComputerPlayback();
    this.publish(['music']);
  }

  getMusicVolumeSettings(): MusicVolumeSettings {
    return this.musicAutomation.getVolumeSettings();
  }

  validateMusicVolumeSettings(settings: MusicVolumeSettings): void {
    this.musicAutomation.validateVolumeSettings(settings);
  }

  getMusicSourceOffset(target: string, settings: MusicVolumeSettings): number {
    return this.musicAutomation.sourceOffset(target, false, settings);
  }

  getMusicVolumeEnableIntentRevision(): number {
    return this.musicVolumeEnableIntentRevision;
  }

  applyMusicVolumeSettings(
    settings: MusicVolumeSettings,
    generation?: string,
    expectedEnableIntentRevision = this.musicVolumeEnableIntentRevision,
  ): void {
    const preserveEnableIntent =
      expectedEnableIntentRevision !== this.musicVolumeEnableIntentRevision;
    this.musicAutomation.applyVolumeSettings(
      settings,
      generation,
      preserveEnableIntent,
    );
    if (!preserveEnableIntent && this.bilresaPriorVolumeAutomation !== null)
      this.bilresaPriorVolumeAutomation = settings.enabled;
    this.publish(['music', 'intent']);
  }

  getMusicVolumePolicySnapshots(): Record<string, MusicVolumePolicySnapshot> {
    return Object.fromEntries(
      Object.keys(this.state.music.devices).map((target) => [
        target,
        this.musicAutomation.getVolumePolicySnapshot(target),
      ]),
    );
  }

  getMusicPlaybackPolicySnapshots(): Record<
    string,
    MusicPlaybackPolicySnapshot
  > {
    return Object.fromEntries(
      Object.keys(this.musicController.state.devices).map((target) => [
        target,
        this.musicAutomation.getPlaybackPolicySnapshot(target),
      ]),
    );
  }

  getMusicPolicySnapshot(target: string) {
    this.musicController.getState(target);
    return structuredClone({
      volume: this.musicAutomation.getVolumePolicySnapshot(target),
      playback: this.musicAutomation.getPlaybackPolicySnapshot(target),
      lastVolumeChange: this.state.music.volumeChanges?.[target] ?? null,
      decisions: (this.state.music.decisions ?? []).filter(
        (decision) => decision.target === target,
      ),
    });
  }

  async handleBilresaPress(
    button: '1' | '2',
    gesture: 'multi_press_1' | 'multi_press_2' | 'long_press',
  ): Promise<void> {
    const actor: Actor = { type: 'physical_remote', id: `bilresa-${button}` };
    const source = `bilresa.button_${button}.${gesture}`;
    this.noteIntervention({ domain: button === '1' ? 'lighting' : 'music' });
    if (button === '1' && gesture === 'multi_press_1') {
      const sceneId =
        this.state.lighting.currentScene === 'scene.all_off' ||
        this.state.lighting.currentScene === 'scene.sleep'
          ? (this.lastNonOffSceneId ?? this.fallbackRemoteSceneId())
          : 'scene.all_off';
      await this.activateScene(sceneId, actor, source);
      return;
    }
    if (button === '2' && gesture === 'multi_press_1') {
      this.musicVolumeEnableIntentRevision++;
      const enabled = !this.musicAutomation.isVolumeAutomationEnabled;
      this.musicAutomation.setVolumeAutomationEnabled(enabled);
      this.addDiagnostic(
        'music.volume_automation_changed',
        enabled
          ? 'Automatic music volume control enabled from BILRESA'
          : 'Automatic music volume control paused from BILRESA',
        { enabled, source },
      );
      this.publish(['music', 'diagnostics']);
      return;
    }
    if (button === '1' && gesture === 'long_press') {
      const sleepScene = this.scenes.has('scene.sleep')
        ? 'scene.sleep'
        : 'scene.all_off';
      const sceneId =
        this.state.lighting.currentScene === sleepScene ||
        this.state.lighting.currentScene === 'scene.all_off'
          ? (this.lastNonOffSceneId ?? this.fallbackRemoteSceneId())
          : sleepScene;
      await this.activateScene(sceneId, actor, source);
      return;
    }
    if (button === '2' && gesture === 'long_press') {
      this.musicVolumeEnableIntentRevision++;
      if (this.bilresaPriorVolumeAutomation === null) {
        this.bilresaPriorVolumeAutomation =
          this.musicAutomation.isVolumeAutomationEnabled;
        this.musicAutomation.setVolumeAutomationEnabled(false);
        await this.activateScene('scene.all_off', actor, source);
      } else {
        const restoreVolumeAutomation = this.bilresaPriorVolumeAutomation;
        this.bilresaPriorVolumeAutomation = null;
        this.musicAutomation.setVolumeAutomationEnabled(
          restoreVolumeAutomation,
        );
        await this.activateScene(
          this.lastNonOffSceneId ?? this.fallbackRemoteSceneId(),
          actor,
          source,
        );
      }
      this.publish(['music', 'diagnostics']);
      return;
    }
    if (button === '1' && gesture === 'multi_press_2') {
      await this.activateScene(
        this.lastNonOffSceneId ?? this.fallbackRemoteSceneId(),
        actor,
        source,
      );
      return;
    }
    if (button === '2' && gesture === 'multi_press_2') {
      await this.activateScene('scene.all_off', actor, source);
    }
  }

  private fallbackRemoteSceneId(): string {
    for (const sceneId of ['scene.everyday_light', 'scene.soft_light'])
      if (this.scenes.has(sceneId)) return sceneId;
    const firstUsableScene = [...this.scenes.keys()].find(
      (sceneId) => sceneId !== 'scene.all_off' && sceneId !== 'scene.sleep',
    );
    if (firstUsableScene) return firstUsableScene;
    throw new Error('BILRESA needs at least one restorable lighting scene');
  }

  getLightingIntentSnapshot(): LightingIntentSnapshot {
    const activationHolds = [
      ...this.holds
        .snapshot()
        .filter(
          (hold) =>
            hold.scope === 'lighting.activation' &&
            !this.externalLightingIntent.has(hold.target),
        ),
      ...[...this.externalLightingIntent.values()].flatMap((intent) =>
        intent.activationHold ? [intent.activationHold] : [],
      ),
    ];
    return LightingIntentSnapshotSchema.parse({
      ...(this.activeSceneDefinition
        ? { appliedScene: this.activeSceneDefinition }
        : {}),
      ...(activationHolds.length > 0 ? { activationHolds } : {}),
      ...(this.state.lighting.currentScene === null &&
      this.hasExplicitAllLightsOffScene()
        ? { detachedOffScene: true }
        : {}),
      currentScene: this.state.lighting.currentScene,
      sceneRevision: this.state.lighting.sceneRevision,
      continuityExpiresAt: this.state.presence.continuityExpiresAt,
      devices: Object.fromEntries(
        Object.entries(this.state.lighting.devices).map(([id, device]) => {
          const external = this.externalLightingIntent.get(id);
          // The season is never saved: a restart after it ends must find the
          // scene's own intent.
          const seasonal = this.isSeasonal(id);
          const sceneIntent = this.activeSceneDefinition?.govee?.[id];
          const scene =
            seasonal && !sceneIntent ? this.sceneColour(device) : undefined;
          return [
            id,
            {
              govee: (seasonal ? sceneIntent : device.govee?.intent) ?? null,
              baselineDesired: device.baselineDesired,
              effectiveDesired: {
                ...(external?.effectiveDesired ?? device.effectiveDesired),
                ...scene?.values,
              },
              ownership: {
                ...(external?.ownership ?? device.ownership),
                ...scene?.ownership,
              },
            },
          ];
        }),
      ),
    });
  }

  getMusicIntentSnapshot(): MusicIntentSnapshot {
    return MusicIntentSnapshotSchema.parse(
      this.musicAutomation.getIntentSnapshot(this.bilresaPriorVolumeAutomation),
    );
  }

  /** True while the configured default is waiting for the first confirmed entry. */
  get defaultScenePending(): boolean {
    return (
      this.defaultSceneOnOccupancy !== undefined &&
      !this.restoredIntentAwaitingOccupancy
    );
  }

  setMusicVolumeAuthority(
    request: VolumeAuthorityRequest,
    provenance: Provenance,
  ): MusicVolumePolicySnapshot {
    request = VolumeAuthorityRequestSchema.parse(request);
    provenance = ProvenanceSchema.parse(provenance);
    this.musicController.getState(request.target);
    if (!isHumanActor(provenance.actor))
      throw new VolumeAuthorityError('human_actor_required');
    const blocked = this.musicController.volumeAuthorityBlocked(request.target);
    if (blocked) throw new VolumeAuthorityError(blocked);
    this.noteIntervention({ domain: 'music', target: request.target });
    this.musicController.noteVolumeAuthorityIntent(request.target);
    if (request.mode === 'auto') {
      this.musicVolumeEnableIntentRevision++;
      // An explicit Auto choice also supersedes a temporary volume suspension.
      if (this.bilresaPriorVolumeAutomation !== null)
        this.bilresaPriorVolumeAutomation = true;
    }
    this.musicAutomation.setVolumeAuthority(request, provenance);
    if (request.mode === 'auto')
      this.musicAutomation.setVolumeAutomationEnabled(true);
    this.publish(['music', 'intent']);
    return this.musicAutomation.getVolumePolicySnapshot(request.target);
  }

  requestMusic(
    target: string,
    requested: MusicRequest,
    provenance: Provenance,
    isCurrent?: ExecutionGuard,
  ): Promise<MusicCommandRecord> {
    this.assertExecution(isCurrent);
    requested = MusicRequestSchema.parse(requested);
    provenance = ProvenanceSchema.parse(provenance);
    this.musicController.getState(target);
    // A track step or seek is refused before anything else happens, and it is
    // not a playback or volume intent: it notes no intervention and has its
    // own execution guard.
    if (
      isOneOffMusicRequest(requested) &&
      !this.canTransport(target, requested)
    )
      throw new MusicTrackUnavailableError(target);
    if (
      isHumanActor(provenance.actor) &&
      !isCurrent &&
      !isOneOffMusicRequest(requested)
    )
      this.noteIntervention({ domain: 'music', target });
    const key = musicGuardKey(target, requested.property);
    if (isCurrent)
      this.musicExecutionGuards.set(key, {
        requestId: provenance.requestId,
        isCurrent,
      });
    else this.musicExecutionGuards.delete(key);

    if (
      !isHumanActor(provenance.actor) &&
      this.holds.blocks('music.playback', target) &&
      (requested.property === 'preset' ||
        (requested.property === 'playback' && requested.value === 'playing'))
    )
      throw new Error('Automatic playback is held by explicit human pause');
    if (requested.property === 'volume')
      this.musicAutomation.assertVolumeRequestAllowed(
        target,
        provenance,
        requested.value,
      );
    this.musicAutomation.noteExplicitRequest(target, requested, provenance);
    const command = this.dispatchMusicRequest(
      target,
      requested,
      provenance,
      isCurrent,
    );
    this.publish(['intent']);
    return command;
  }

  /** Whether the playing source can take this track step or seek now. */
  private canTransport(target: string, request: MusicOneOffRequest): boolean {
    if (this.computerPlayback?.handles(target))
      return this.computerPlayback.canTransport?.(target, request) === true;
    if (!canStepTrack(this.state, target, this.computerAudioInputs))
      return false;
    if (request.property === 'track') return true;
    const duration = this.state.music.devices[target]?.observed.durationSeconds;
    return duration !== undefined && request.value <= duration;
  }

  private async dispatchMusicRequest(
    target: string,
    requested: MusicRequest,
    provenance: Provenance,
    isCurrent?: ExecutionGuard,
  ): Promise<MusicCommandRecord> {
    this.assertExecution(isCurrent);
    // Behind a computer input, the step or seek goes to the computer's media.
    if (
      isOneOffMusicRequest(requested) &&
      this.computerPlayback?.handles(target) &&
      this.computerPlayback.transport
    )
      return this.computerPlayback.transport(
        target,
        requested,
        provenance,
        isCurrent,
      );
    if (
      requested.property === 'playback' &&
      this.computerPlayback?.handles(target)
    ) {
      if (
        requested.value === 'playing' &&
        isHumanActor(provenance.actor) &&
        !this.computerPlayback.canResume(target) &&
        this.computerPlayback.getPlayback(target) === 'playing' &&
        this.computerPlayback.needsInputOpen?.(target) === true
      ) {
        const opened = await this.openComputerInput(target, provenance);
        if (opened) return opened;
      }
      const command = await this.computerPlayback.request(
        target,
        requested,
        provenance,
        isCurrent,
      );
      this.assertExecution(isCurrent);
      if (requested.value === 'playing' && command.status === 'confirmed')
        await this.openComputerInput(target, provenance);
      return command;
    }
    if (requested.property === 'source' || requested.property === 'preset')
      this.computerPlayback?.invalidate(target);
    return this.musicController.request(target, requested, provenance);
  }

  private async openComputerInput(
    target: string,
    provenance: Provenance,
  ): Promise<MusicCommandRecord | null> {
    if (
      this.computerPlayback?.needsInputOpen?.(target) !== true ||
      this.holds.blocks('music.playback', target) ||
      (!isHumanActor(provenance.actor) &&
        !this.musicAutomation.automaticPlaybackAllowed(target))
    )
      return null;
    return this.musicController.request(
      target,
      { property: 'playback', value: 'playing' },
      { ...provenance, reason: 'open computer input' },
    );
  }

  startMusicFade(
    request: MusicFadeRequest,
    provenance: Provenance,
    isCurrent?: ExecutionGuard,
  ): MusicFadeState {
    this.assertExecution(isCurrent);
    if (isHumanActor(provenance.actor) && !isCurrent)
      this.noteIntervention({ domain: 'music', target: request.target });
    const previousGuard = this.musicExecutionGuards.get(
      `${request.target}:volume`,
    );
    if (isCurrent)
      this.musicExecutionGuards.set(`${request.target}:volume`, {
        requestId: provenance.requestId,
        isCurrent,
      });
    this.acquiringMusicFades.add(request.target);
    let fade: MusicFadeState;
    try {
      fade = this.musicController.startFade(request, provenance);
    } catch (error) {
      if (previousGuard)
        this.musicExecutionGuards.set(
          `${request.target}:volume`,
          previousGuard,
        );
      else this.musicExecutionGuards.delete(`${request.target}:volume`);
      throw error;
    } finally {
      this.acquiringMusicFades.delete(request.target);
    }
    if (isCurrent)
      this.musicFadeOwners.set(request.target, {
        requestId: provenance.requestId,
        id: fade.id,
        isCurrent,
      });
    else this.musicFadeOwners.delete(request.target);
    if (isCurrent && !isCurrent()) {
      if (this.musicController.state.fades[request.target]?.id === fade.id)
        this.musicController.cancelFade(request.target);
      throw new Error('Capability execution cancelled');
    }
    this.musicAutomation.noteExplicitFade(request, provenance);
    return fade;
  }

  cancelMusicFade(
    target: string,
    provenance?: Provenance,
  ): MusicFadeState | null {
    if (provenance && isHumanActor(provenance.actor))
      this.noteIntervention({ domain: 'music', target });
    return this.musicController.cancelFade(target);
  }

  getSwitchState(target: string): DeviceSwitchState {
    return structuredClone(this.requireSwitch(target));
  }

  async setSwitch(
    target: string,
    state: boolean,
    provenance: Provenance,
  ): Promise<SwitchCommandRecord> {
    const device = this.requireSwitch(target);
    if (typeof state !== 'boolean')
      throw new Error('Switch state must be a boolean');
    const normalizedProvenance = ProvenanceSchema.parse(provenance);
    for (const prior of this.state.switches.commands) {
      if (prior.target === target && prior.status === 'pending') {
        prior.status = 'superseded';
        this.clearSwitchFeedbackTimer(prior.id);
      }
    }
    const command: SwitchCommandRecord = {
      id: `switch-command-${++this.nextSwitchCommandId}`,
      target,
      requested: state,
      issuedAt: this.clock.now(),
      status: 'pending',
      provenance: {
        ...normalizedProvenance,
        source: normalizedProvenance.source ?? 'capability',
        reason: normalizedProvenance.reason ?? 'Explicit switch adjustment',
      },
    };
    device.requested = state;
    device.requestedProvenance = structuredClone(command.provenance);
    device.latestCommandId = command.id;
    this.state.switches.commands.push(command);
    this.switchFeedbackTimers.set(
      command.id,
      this.clock.setTimeout(() => {
        this.switchFeedbackTimers.delete(command.id);
        if (command.status !== 'pending') return;
        command.status = 'unconfirmed';
        command.diagnosticReason = 'No matching switch feedback before timeout';
        this.addDiagnostic(
          'switch.unconfirmed',
          `Switch command for ${target} was not confirmed before timeout`,
          { commandId: command.id, target },
        );
        this.publish(['switches', 'diagnostics']);
      }, this.switchFeedbackTimeoutMs),
    );
    this.publish(['switches']);
    try {
      await this.switchAdapter.dispatch({ id: command.id, target, state });
      command.acceptedAt = this.clock.now();
    } catch {
      // Adapters may include tokens in thrown request errors. Keep diagnostics fixed.
      if (command.status === 'pending' || command.status === 'unconfirmed') {
        command.status = 'failed';
        command.diagnosticReason =
          'Switch adapter rejected or failed the request';
        this.clearSwitchFeedbackTimer(command.id);
      }
      this.addDiagnostic(
        'switch.failed',
        `Switch command for ${target} failed`,
        { commandId: command.id, target },
      );
      this.publish(['switches', 'diagnostics']);
      throw new Error(`Switch command failed for ${target}`);
    }
    this.publish(['switches']);
    return structuredClone(command);
  }

  /** Definitions are edited independently of the currently applied lighting. */
  saveSceneDefinition(scene: LightingScene): void {
    const parsed = this.normalizeGoveeScene(SceneSchema.parse(scene));
    for (const target of Object.keys(parsed.lighting))
      this.requireDevice(target);
    this.sceneDefinitions.set(parsed.id, parsed);
    if (this.normalDefaultScene?.id === parsed.id)
      this.normalDefaultScene = parsed;
    if (this.defaultSceneOnOccupancy?.id === parsed.id)
      this.defaultSceneOnOccupancy = parsed;
    this.publish([]);
  }

  sceneProtection(
    sceneId: string,
  ): 'all_off' | 'automation_default' | undefined {
    if (sceneId === 'scene.all_off') return 'all_off';
    if (sceneId === this.normalDefaultScene?.id) return 'automation_default';
    return undefined;
  }

  /** Deleting an active definition keeps lamp intent and detaches its scene label. */
  deleteSceneDefinition(sceneId: string): void {
    if (this.sceneProtection(sceneId)) throw new Error('Scene is protected');
    if (!this.sceneDefinitions.delete(sceneId))
      throw new Error('Unknown scene');
    if (this.lastNonOffSceneId === sceneId) this.lastNonOffSceneId = null;
    if (this.state.lighting.currentScene === sceneId) {
      this.state.lighting.currentScene = null;
    }
    this.publish(['lighting', 'intent']);
  }

  async activateScene(
    sceneId: string,
    actor: Actor = systemActor,
    source = 'capability',
    requestId?: string,
    isCurrent?: ExecutionGuard,
    options?: { awaitReconcile?: boolean },
  ): Promise<number> {
    this.assertExecution(isCurrent);
    const scene = this.scenes.get(sceneId);
    if (!scene) throw new Error(`Unknown scene: ${sceneId}`);
    this.validateGoveeScene(scene);
    // The window follows scene changes even when omitted; other omitted targets
    // retain their intent and guards when reconciliation retries them.
    if (isHumanActor(actor) && !isCurrent)
      for (const target of new Set([
        ...Object.keys(scene.lighting),
        ...(this.windowLighting ? [this.windowLighting.target] : []),
      ]))
        this.noteIntervention({ domain: 'lighting', target });
    const heldTargets = Object.entries(scene.lighting)
      .filter(
        ([target, values]) =>
          Object.keys(values).length > 0 &&
          values.power !== false &&
          this.holds.blocks('lighting.activation', target),
      )
      .map(([target]) => target);
    if (!isHumanActor(actor) && heldTargets.length > 0) {
      // A confirmed morning hands the room back to its chosen scene; the night's Släck ends there.
      const grant = requestId
        ? this.bedtimeMorningLighting.get(requestId)
        : undefined;
      if (
        !grant ||
        grant.returnScene !== sceneId ||
        actor.type !== 'routine' ||
        actor.id !== grant.routineId ||
        !isCurrent?.() ||
        !grant.isCurrent()
      )
        throw new Error(
          'Automatic lighting is held by explicit human off intent',
        );
      for (const target of heldTargets)
        this.holds.clear('lighting.activation', target);
    }
    for (const target of Object.keys(scene.lighting))
      this.invalidateLightingTarget(target);
    const restoredTargets =
      this.prelightActive || this.prelightFinishPromise
        ? await this.finishPrelight(true, scene)
        : new Set<string>();
    this.assertExecution(isCurrent);
    // The dashboard can delete a definition while prelight restoration awaits
    // device feedback. Never attach an already deleted scene to logical intent.
    if (!this.scenes.has(sceneId)) throw new Error(`Unknown scene: ${sceneId}`);
    if (sceneId !== 'scene.all_off' && sceneId !== 'scene.sleep')
      this.lastNonOffSceneId = sceneId;
    const revision = this.beginScene(
      scene,
      {
        actor,
        source,
        ...(requestId === undefined ? {} : { requestId }),
        reason: 'Scene explicitly selected',
        allowWhileEmpty: this.shouldRemainPhysicallyEmpty(),
      },
      isCurrent,
    );
    this.assertExecution(isCurrent);
    if (revision !== this.state.lighting.sceneRevision) return revision;
    if (sceneId === 'scene.all_off')
      this.forceOffTargetsByRevision.set(
        revision,
        new Set(
          Object.entries(scene.lighting)
            .filter(([, values]) => values.power === false)
            .map(([target]) => target),
        ),
      );
    const reconciling = this.reconcileScene(
      revision,
      undefined,
      restoredTargets,
      {
        allowInFlight: isHumanActor(actor),
        ...(isCurrent ? { isCurrent } : {}),
      },
    );
    if (options?.awaitReconcile === false) {
      // Every target's pending command is already in the ledger and its adapter
      // dispatch has started before the first await inside reconcileScene.
      void reconciling.catch(() => undefined);
    } else {
      await reconciling;
    }
    return revision;
  }

  async reapplyScene(
    actor: Actor = systemActor,
    source = 'capability',
    requestId?: string,
    isCurrent?: ExecutionGuard,
    options?: { awaitReconcile?: boolean },
  ): Promise<number> {
    const sceneId = this.state.lighting.currentScene;
    if (!sceneId) throw new Error('There is no active scene to reapply');
    return this.activateScene(
      sceneId,
      actor,
      source,
      requestId,
      isCurrent,
      options,
    );
  }

  /**
   * Returns lamps that an automation steered to the active scene's own values,
   * and touches nothing else. A lamp with any property a person set, a lamp
   * under external control, the window light and lamps the scene does not
   * include are skipped, so a hand adjustment is never overwritten or delayed.
   */
  async releaseAutomaticLighting(
    targets: readonly string[],
    source: string,
  ): Promise<string[]> {
    const sceneId = this.state.lighting.currentScene;
    const scene = sceneId ? this.scenes.get(sceneId) : undefined;
    if (!scene) return [];
    const revision = this.state.lighting.sceneRevision;
    const released = new Set<string>();
    for (const target of targets) {
      const device = this.state.lighting.devices[target];
      const owners = device ? Object.values(device.ownership) : [];
      if (
        !device ||
        device.externalControl ||
        target === this.windowLighting?.target ||
        scene.lighting[target] === undefined ||
        owners.some(
          (owner) => owner.kind === 'override' && isHumanActor(owner.actor),
        ) ||
        !owners.some((owner) => owner.kind === 'override')
      )
        continue;
      this.invalidateLightingTarget(target);
      device.effectiveDesired = { ...device.baselineDesired };
      device.ownership = {};
      for (const property of LightingProperties) {
        if (device.baselineDesired[property] !== undefined)
          device.ownership[property] = { kind: 'scene', revision };
      }
      this.setGoveeIntent(target, scene.govee?.[target]);
      if (
        !scene.govee?.[target] &&
        scene.lighting[target]?.power === true &&
        this.adapter.goveeCapabilities?.[target]?.staticColor
      )
        this.goveeTransitionTargets.add(target);
      this.lightingExecutionGuards.delete(target);
      this.ledger.supersedePending(
        `Released by ${source}: back to the scene`,
        target,
      );
      this.startConvergenceAttempt(revision, target);
      released.add(target);
    }
    if (released.size === 0) return [];
    this.addDiagnostic(
      'lighting.released',
      `Automatic lighting released for ${released.size} lamp(s)`,
      { source, targets: [...released] },
    );
    this.publish(['lighting', 'commands', 'diagnostics']);
    await this.reconcileScene(revision, undefined, new Set(), {
      onlyTargets: released,
      allowInFlight: true,
    });
    return [...released];
  }

  /** Internal run-scoped authority, issued only after RoutineService consumes a confirmed owned plan.
   * No capability input or actor identity can request this grant. It only supersedes lighting OFF holds.
   */
  authorizeBedtimeMorningLighting(
    requestId: string,
    routineId: string,
    targets: ReadonlySet<string>,
    returnScene: string | undefined,
    isCurrent: ExecutionGuard,
  ): () => void {
    const grant = {
      routineId,
      targets: new Set(targets),
      returnScene,
      isCurrent,
    };
    this.bedtimeMorningLighting.set(requestId, grant);
    return () => {
      if (this.bedtimeMorningLighting.get(requestId) === grant)
        this.bedtimeMorningLighting.delete(requestId);
    };
  }

  /** Transfer one lamp to an external effect controller; never persist the lease. */
  async beginExternalLightingControl(
    target: string,
    actor: Actor,
    source = 'external',
    activate = true,
  ): Promise<string> {
    if (!isHumanActor(actor))
      throw new Error('External control requires a human actor');
    const device = this.requireDevice(target);
    this.invalidateLightingTarget(target);
    this.noteIntervention({ domain: 'lighting', target });
    const priorIntent = structuredClone({
      effectiveDesired: device.effectiveDesired,
      ownership: device.ownership,
    });
    const priorControl = device.externalControl
      ? structuredClone(device.externalControl)
      : undefined;
    const priorSavedIntent = this.externalLightingIntent.get(target);
    const priorActivationHold = this.holds
      .snapshot()
      .find(
        (hold) =>
          hold.scope === 'lighting.activation' && hold.target === target,
      );
    const priorManualWhileEmpty = this.manualLightingWhileEmpty.has(target);
    const priorExplicitPower =
      this.explicitPowerWhileAwaitingOccupancy.has(target);
    const priorExecutionGuard = this.lightingExecutionGuards.get(target);
    if (!this.externalLightingIntent.has(target))
      this.externalLightingIntent.set(target, {
        ...structuredClone({
          effectiveDesired: device.effectiveDesired,
          ownership: device.ownership,
        }),
        ...(priorActivationHold ? { activationHold: priorActivationHold } : {}),
        manualWhileEmpty: priorManualWhileEmpty,
        explicitPower: priorExplicitPower,
        ...(priorExecutionGuard ? { executionGuard: priorExecutionGuard } : {}),
        emptyBoundary: this.externalLightingEmptyBoundary,
      });
    const emptyBoundary = this.externalLightingEmptyBoundary;
    const control = {
      id: randomUUID(),
      source,
      startedAt: this.clock.now(),
      canActivate: true,
    };
    device.externalControl = control;
    // Explicit zone buttons and app effects can leave either zone dark.
    this.goveeZoneMasks.delete(target);
    this.goveeStaticColors.delete(target);
    device.effectiveDesired = { power: true };
    device.ownership = {
      power: {
        kind: 'override',
        actor,
        source,
        reason: 'Explicit external lighting control',
        createdAt: this.clock.now(),
      },
    };
    this.lightingExecutionGuards.delete(target);
    this.holds.clear('lighting.activation', target);
    this.explicitPowerWhileAwaitingOccupancy.add(target);
    if (this.shouldRemainPhysicallyEmpty())
      this.manualLightingWhileEmpty.add(target);
    this.ledger.supersedePending('External controller owns this light', target);
    this.clearLightingDeliveryAttempts(target);
    let powerAttempted = false;
    try {
      await this.finishPrelight(
        true,
        undefined,
        new Map([[target, new Set(LightingProperties)]]),
      );
      let timeout: TimerHandle | undefined;
      try {
        await Promise.race([
          Promise.allSettled(
            [...this.lightingTransportPromises.values()]
              .filter((item) => item.target === target)
              .map((item) => item.promise),
          ),
          new Promise<never>((_, reject) => {
            timeout = this.clock.setTimeout(
              () =>
                reject(new Error('External control transport drain timed out')),
              10000,
            );
          }),
        ]);
      } finally {
        if (timeout !== undefined) this.clock.clearTimeout(timeout);
      }
      if (device.externalControl !== control)
        throw new Error('External lighting control superseded');
      if (this.externalLightingEmptyBoundary !== emptyBoundary)
        throw new Error(
          'External lighting control cancelled by confirmed exit',
        );
      // Zone writes must not implicitly switch on the other zone of a fixture.
      // The caller owns physical activation when it requests a handoff only.
      if (activate) {
        // Power only: the companion selects the animation after this transport settles.
        powerAttempted = true;
        await this.dispatch(
          target,
          { power: true },
          this.state.lighting.sceneRevision,
          source,
          'Explicit external lighting control',
          actor,
          control.id,
        );
        if (this.externalLightingEmptyBoundary !== emptyBoundary) {
          if (this.shouldRemainPhysicallyEmpty())
            await this.dispatch(
              target,
              { power: false },
              this.state.lighting.sceneRevision,
              'presence',
              'Confirmed exit superseded external handoff',
              systemActor,
              undefined,
              undefined,
              'confirmed_empty_off',
            );
          throw new Error(
            'External lighting control cancelled by confirmed exit',
          );
        }
        if (device.externalControl !== control)
          throw new Error('External lighting control superseded');
        const powerCommand = this.ledger.records.find(
          (command) =>
            command.target === target && command.requestId === control.id,
        );
        const deliveryUnknown =
          powerCommand &&
          this.state.diagnostics.some(
            (diagnostic) =>
              diagnostic.kind === 'command.delivery_unknown' &&
              diagnostic.details['commandId'] === powerCommand.id,
          );
        if (
          !powerCommand ||
          deliveryUnknown ||
          (powerCommand.status !== 'confirmed' &&
            !this.acceptedLightingCommandIds.has(powerCommand.id))
        )
          throw new Error('External lighting power command was not accepted');
      }
      this.publish(['lighting', 'commands', 'diagnostics']);
      return control.id;
    } catch (error) {
      // A rejected handoff must not strand ownership or activation permission.
      // An explicit newer command owns its own rollback and must remain intact.
      if (device.externalControl === control) {
        device.effectiveDesired = priorIntent.effectiveDesired;
        device.ownership = priorIntent.ownership;
        if (priorControl) {
          if (this.externalLightingEmptyBoundary !== emptyBoundary)
            priorControl.canActivate = false;
          device.externalControl = priorControl;
        } else delete device.externalControl;
        if (priorSavedIntent)
          this.externalLightingIntent.set(target, priorSavedIntent);
        else this.externalLightingIntent.delete(target);
        if (priorActivationHold)
          this.holds.restoreLightingActivation(priorActivationHold);
        else this.holds.clear('lighting.activation', target);
        // An exit boundary revokes all former permission to illuminate an empty room.
        if (
          this.externalLightingEmptyBoundary === emptyBoundary &&
          priorManualWhileEmpty
        )
          this.manualLightingWhileEmpty.add(target);
        else this.manualLightingWhileEmpty.delete(target);
        if (
          this.externalLightingEmptyBoundary === emptyBoundary &&
          priorExplicitPower
        )
          this.explicitPowerWhileAwaitingOccupancy.add(target);
        else this.explicitPowerWhileAwaitingOccupancy.delete(target);
        if (priorExecutionGuard)
          this.lightingExecutionGuards.set(target, priorExecutionGuard);
        else this.lightingExecutionGuards.delete(target);
        this.publish(['lighting', 'commands', 'diagnostics']);
        // A lost HA acknowledgement can still mean the physical ON was applied.
        // Reassert this target's restored intent even if cached feedback matches it.
        if (powerAttempted) {
          const restored = device.effectiveDesired;
          const values =
            this.shouldRemainPhysicallyEmpty() &&
            !this.manualLightingWhileEmpty.has(target)
              ? { power: false }
              : priorControl
                ? { power: restored.power ?? false }
                : { ...restored };
          await this.dispatch(
            target,
            values,
            this.state.lighting.sceneRevision,
            source,
            'Restore lighting after rejected external handoff',
            actor,
            undefined,
            undefined,
            'scene',
            () => device.effectiveDesired === restored,
          );
        }
      }
      throw error;
    }
  }

  async endExternalLightingControl(
    target: string,
    actor: Actor,
    expectedControlId?: string,
  ): Promise<void> {
    if (!isHumanActor(actor))
      throw new Error('External control requires a human actor');
    const device = this.requireDevice(target);
    if (
      expectedControlId !== undefined &&
      device.externalControl?.id !== expectedControlId
    )
      throw new Error('External lighting control superseded');
    if (!device.externalControl) return;
    this.noteIntervention({ domain: 'lighting', target });
    this.restoreExternalLightingIntent(target);
    this.ledger.supersedePending(
      'Resume lighting after external control',
      target,
    );
    this.clearLightingDeliveryAttempts(target);
    this.startConvergenceAttempt(this.state.lighting.sceneRevision, target);
    if (
      this.shouldRemainPhysicallyEmpty() &&
      !this.targetIntentCanRunWhileEmpty(
        this.state.lighting.sceneRevision,
        target,
      )
    ) {
      await this.dispatch(
        target,
        { power: false },
        this.state.lighting.sceneRevision,
        'external.resume',
        'Resume empty-room OFF after external control',
        actor,
        undefined,
        undefined,
        'confirmed_empty_off',
      );
    } else {
      await this.reconcileScene(
        this.state.lighting.sceneRevision,
        undefined,
        new Set([target]),
        {
          onlyTargets: new Set([target]),
          allowInFlight: true,
        },
      );
    }
    this.publish(['lighting', 'commands', 'diagnostics']);
  }

  private restoreExternalLightingIntent(target: string): void {
    const device = this.requireDevice(target);
    const intent = this.externalLightingIntent.get(target);
    if (intent) {
      device.effectiveDesired = structuredClone(intent.effectiveDesired);
      device.ownership = structuredClone(intent.ownership);
      if (intent.activationHold)
        this.holds.restoreLightingActivation(intent.activationHold);
      else this.holds.clear('lighting.activation', target);
      if (
        intent.emptyBoundary === this.externalLightingEmptyBoundary &&
        intent.manualWhileEmpty
      )
        this.manualLightingWhileEmpty.add(target);
      else this.manualLightingWhileEmpty.delete(target);
      if (
        intent.emptyBoundary === this.externalLightingEmptyBoundary &&
        intent.explicitPower
      )
        this.explicitPowerWhileAwaitingOccupancy.add(target);
      else this.explicitPowerWhileAwaitingOccupancy.delete(target);
      if (intent.executionGuard)
        this.lightingExecutionGuards.set(target, intent.executionGuard);
      else this.lightingExecutionGuards.delete(target);
      this.externalLightingIntent.delete(target);
    }
    delete device.externalControl;
    if (device.govee) {
      device.govee.status = 'pending';
      delete device.govee.controlId;
    }
  }

  async setLighting(
    target: string,
    values: LightingValues,
    provenance: {
      actor: Actor;
      source?: string;
      reason?: string;
      requestId?: string;
    },
    isCurrent?: ExecutionGuard,
    temperatureScope: 'target' | 'scene' = 'scene',
    /** Called once the change is committed and its dispatches have started. */
    committed?: () => void,
  ): Promise<void> {
    this.assertExecution(isCurrent);
    values = this.clampLightingTemperature(
      target,
      LightingValuesSchema.parse(values),
    );
    const targetDevice = this.requireDevice(target);
    if (
      targetDevice.externalControl &&
      !isHumanActor(provenance.actor) &&
      values.power !== false
    )
      throw new Error('Automatic lighting is held by external control');
    this.restoreExternalLightingIntent(target);
    if (
      targetDevice.govee &&
      !this.isSeasonal(target) &&
      values.power !== false &&
      values.rgb === undefined &&
      values.colorTemperature === undefined
    )
      values = {
        colorTemperature:
          this.adapter.goveeCapabilities?.[target]?.colorTemperature?.min ??
          2700,
        ...values,
      };
    const morningGrant = provenance.requestId
      ? this.bedtimeMorningLighting.get(provenance.requestId)
      : undefined;
    const confirmedMorning = () =>
      !!morningGrant &&
      provenance.actor.type === 'routine' &&
      provenance.actor.id === morningGrant.routineId &&
      temperatureScope === 'target' &&
      morningGrant.targets.has(target) &&
      !!isCurrent &&
      isCurrent() &&
      morningGrant.isCurrent();
    if (
      !isHumanActor(provenance.actor) &&
      Object.keys(values).length > 0 &&
      values.power !== false &&
      this.holds.blocks('lighting.activation', target) &&
      !confirmedMorning()
    )
      throw new Error(
        'Automatic lighting is held by explicit human off intent',
      );
    const scene = this.activeSceneDefinition;
    const physicallyEmpty = this.shouldRemainPhysicallyEmpty();
    const synchronizedTemperatureTargets =
      values.colorTemperature === undefined || temperatureScope === 'target'
        ? []
        : Object.entries(scene?.lighting ?? {})
            .filter(
              ([sceneTarget, sceneValues]) =>
                (sceneValues.power !== false ||
                  (sceneTarget === this.windowLighting?.target &&
                    this.requireDevice(sceneTarget).effectiveDesired.power ===
                      true)) &&
                !this.requireDevice(sceneTarget).externalControl &&
                (sceneTarget === target || !this.isSeasonal(sceneTarget)) &&
                (sceneValues.colorTemperature !== undefined ||
                  (sceneTarget === this.windowLighting?.target &&
                    this.requireDevice(sceneTarget).effectiveDesired
                      .colorTemperature !== undefined)) &&
                (!physicallyEmpty ||
                  this.windowCanRunWhileEmpty(sceneTarget) ||
                  this.manualLightingWhileEmpty.has(sceneTarget)),
            )
            .map(([sceneTarget]) => sceneTarget);
    const targets = synchronizedTemperatureTargets.includes(target)
      ? synchronizedTemperatureTargets
      : this.windowLighting &&
          synchronizedTemperatureTargets.includes(this.windowLighting.target) &&
          scene?.lighting[target]?.power !== false &&
          scene?.lighting[target]?.colorTemperature !== undefined
        ? [...new Set([target, ...synchronizedTemperatureTargets])]
        : [target];
    // Attribute every affected target before yielding, so pending and running routines
    // cannot overwrite a human temperature adjustment expanded through the scene.
    if (isHumanActor(provenance.actor) && !isCurrent)
      for (const lightingTarget of targets)
        this.noteIntervention({ domain: 'lighting', target: lightingTarget });
    const updates = new Map<string, LightingValues>(
      targets.map((lightingTarget) => [
        lightingTarget,
        this.clampLightingTemperature(
          lightingTarget,
          lightingTarget === target
            ? { ...values }
            : { colorTemperature: values.colorTemperature },
        ),
      ]),
    );
    for (const lightingTarget of targets)
      this.invalidateLightingTarget(lightingTarget);
    await this.finishPrelight(
      true,
      undefined,
      new Map(
        [...updates].map(([lightingTarget, targetValues]) => [
          lightingTarget,
          new Set(Object.keys(targetValues)),
        ]),
      ),
    );
    this.assertExecution(isCurrent);
    // The hold remains intact while prelight restoration yields. A new human intent
    // invalidates the grant before we replace either the hold or the target intent.
    if (morningGrant && !confirmedMorning())
      throw new Error('Bedtime morning lighting authorization expired');
    for (const lightingTarget of targets) {
      this.invalidateLightingTarget(lightingTarget);
      this.setGoveeIntent(lightingTarget);
      if (isCurrent)
        this.lightingExecutionGuards.set(lightingTarget, isCurrent);
      else this.lightingExecutionGuards.delete(lightingTarget);
    }
    this.terminateAllFastPathEvents();
    const source = provenance.source ?? 'capability';
    const reason = provenance.reason ?? 'Explicit lighting adjustment';
    for (const lightingTarget of targets) {
      this.ledger.supersedePending(
        'Superseded by explicit property adjustment',
        lightingTarget,
      );
      this.clearLightingDeliveryAttempts(lightingTarget);
      const device = this.requireDevice(lightingTarget);
      if (device.availability === 'degraded') device.availability = 'available';
    }
    const now = this.clock.now();
    const deviceBeforeUpdate = this.requireDevice(target);
    if (
      target === this.windowLighting?.target &&
      values.power === true &&
      values.brightness === undefined &&
      deviceBeforeUpdate.effectiveDesired.brightness === 0
    ) {
      delete deviceBeforeUpdate.ownership.brightness;
      deviceBeforeUpdate.effectiveDesired.brightness = this.windowBrightness();
    }
    if (
      values.power === true &&
      values.rgb === undefined &&
      values.colorTemperature === undefined &&
      deviceBeforeUpdate.effectiveDesired.rgb === undefined &&
      deviceBeforeUpdate.effectiveDesired.colorTemperature === undefined &&
      this.hasExplicitAllLightsOffScene()
    ) {
      const white =
        this.scenes.get('scene.everyday_light')?.lighting[target]
          ?.colorTemperature ??
        [...this.scenes.values()]
          .map((scene) => scene.lighting[target]?.colorTemperature)
          .find((temperature) => temperature !== undefined);
      if (white !== undefined) updates.get(target)!.colorTemperature = white;
    }
    if (
      isHumanActor(provenance.actor) &&
      values.power === true &&
      deviceBeforeUpdate.effectiveDesired.power === false
    ) {
      for (const property of ['brightness'] as const) {
        if (
          values[property] === undefined &&
          deviceBeforeUpdate.ownership[property]?.kind === 'scene'
        ) {
          delete deviceBeforeUpdate.effectiveDesired[property];
          delete deviceBeforeUpdate.ownership[property];
        }
      }
    }
    if (this.shouldRemainPhysicallyEmpty() && isHumanActor(provenance.actor))
      for (const [lightingTarget, targetValues] of updates) {
        if (targetValues.power === true)
          this.manualLightingWhileEmpty.add(lightingTarget);
        else if (targetValues.power === false)
          this.manualLightingWhileEmpty.delete(lightingTarget);
      }
    for (const lightingTarget of targets)
      this.targetConvergenceStartedAt.set(
        this.lightingDeliveryKey(
          this.state.lighting.sceneRevision,
          lightingTarget,
        ),
        now,
      );
    for (const [lightingTarget, targetValues] of updates) {
      if (isHumanActor(provenance.actor) && targetValues.power !== undefined) {
        this.holds.clear('lighting.activation', lightingTarget);
        if (this.restoredIntentAwaitingOccupancy)
          this.explicitPowerWhileAwaitingOccupancy.add(lightingTarget);
      } else if (confirmedMorning() && targetValues.power === true)
        this.holds.clear('lighting.activation', lightingTarget);
      const device = this.requireDevice(lightingTarget);
      if (
        lightingTarget === this.windowLighting?.target &&
        targetValues.power !== undefined
      ) {
        // Persist explicit OFF through the existing activation-hold mechanism.
        // Policy-owned power must not be published as a property override after
        // daylight changes it.
        if (targetValues.power === false)
          this.holds.set('lighting.activation', lightingTarget, {
            actor: provenance.actor,
            source,
            reason,
            ...(provenance.requestId === undefined
              ? {}
              : { requestId: provenance.requestId }),
          });
        else this.holds.clear('lighting.activation', lightingTarget);
        delete device.ownership.power;
      }
      if (targetValues.rgb !== undefined) {
        delete device.effectiveDesired.colorTemperature;
        delete device.ownership.colorTemperature;
      }
      if (targetValues.colorTemperature !== undefined) {
        delete device.effectiveDesired.rgb;
        delete device.ownership.rgb;
      }
      for (const property of LightingProperties) {
        const value = targetValues[property];
        if (value === undefined) continue;
        Object.assign(device.effectiveDesired, { [property]: value });
        if (
          lightingTarget === this.windowLighting?.target &&
          property === 'power'
        )
          continue;
        device.ownership[property] = {
          kind: 'override',
          actor: provenance.actor,
          ...(provenance.source === undefined
            ? {}
            : { source: provenance.source }),
          reason,
          createdAt: now,
        };
      }
    }
    this.addDiagnostic(
      'lighting.set',
      `Explicit property adjustment for ${target}`,
      {
        target,
        values,
        source,
        reason,
        ...(targets.length > 1 ? { synchronizedTargets: targets } : {}),
      },
    );
    const revision = this.state.lighting.sceneRevision;
    if (this.windowLighting && updates.has(this.windowLighting.target)) {
      this.applyWindowLightingPolicy();
      const windowValues = updates.get(this.windowLighting.target)!;
      const desired = this.requireDevice(
        this.windowLighting.target,
      ).effectiveDesired;
      if (desired.power === false) {
        updates.set(this.windowLighting.target, { power: false });
      } else if (windowValues.brightness !== undefined) {
        windowValues.brightness = desired.brightness;
      }
    }
    this.publish(['lighting', 'commands', 'diagnostics']);
    const dispatches = Promise.all(
      [...updates].map(([lightingTarget, targetValues]) =>
        !this.shouldRemainPhysicallyEmpty() ||
        targetValues.power === false ||
        this.windowCanRunWhileEmpty(lightingTarget) ||
        (isHumanActor(provenance.actor) &&
          (targetValues.power === true ||
            (targetValues.power === undefined &&
              this.manualLightingWhileEmpty.has(lightingTarget))))
          ? this.dispatch(
              lightingTarget,
              withLightingColor(
                targetValues,
                this.requireDevice(lightingTarget).effectiveDesired,
              ),
              revision,
              source,
              reason,
              provenance.actor,
              provenance.requestId,
              undefined,
              'scene',
              isCurrent,
            )
          : Promise.resolve(),
      ),
    );
    committed?.();
    await dispatches;
  }

  /**
   * Several `setLighting` changes with one publication for all their commits
   * and dispatch starts, instead of a few per light: a publication clones and
   * validates the state and runs every subscriber, so on the Pi a change to
   * seven lights one by one held the event loop for most of a second. The
   * batch ends as soon as every change has committed (or failed); lamp
   * feedback publishes as usual. During prelight the changes run one by one,
   * since finishing prelight may wait for lamps.
   */
  async setLightingMany(
    changes: ReadonlyArray<{ target: string; values: LightingValues }>,
    provenance: {
      actor: Actor;
      source?: string;
      reason?: string;
      requestId?: string;
    },
    isCurrent?: ExecutionGuard,
  ): Promise<void> {
    for (const { target } of changes) this.requireDevice(target);
    if (this.prelightActive || this.prelightFinishPromise) {
      await Promise.all(
        changes.map(({ target, values }) =>
          this.setLighting(target, values, provenance, isCurrent),
        ),
      );
      return;
    }
    this.publicationBatchDepth += 1;
    let waiting = changes.length;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.publicationBatchDepth -= 1;
      this.flushPublicationBatch();
    };
    if (waiting === 0) release();
    const results = changes.map(({ target, values }) => {
      let counted = false;
      const settle = () => {
        if (counted) return;
        counted = true;
        if (--waiting === 0) release();
      };
      return this.setLighting(
        target,
        values,
        provenance,
        isCurrent,
        'scene',
        settle,
      ).finally(settle);
    });
    const outcomes = await Promise.allSettled(results);
    const failure = outcomes.find(
      (outcome): outcome is PromiseRejectedResult =>
        outcome.status === 'rejected',
    );
    if (failure) throw failure.reason;
  }

  async adjustBrightness(
    target: string,
    delta: number,
    actor: Actor,
    source = 'capability',
    requestId?: string,
    isCurrent?: ExecutionGuard,
  ): Promise<number> {
    const current =
      this.state.lighting.devices[target]?.observed.brightness ?? 0;
    const next = Math.min(100, Math.max(0, current + delta));
    await this.setLighting(
      target,
      { brightness: next },
      {
        actor,
        source,
        reason: `Brightness adjusted by ${delta}`,
        ...(requestId === undefined ? {} : { requestId }),
      },
      isCurrent,
    );
    return next;
  }

  async deviceBecameAvailable(target: string): Promise<void> {
    const device = this.requireDevice(target);
    device.availability = 'available';
    this.clearLightingDeliveryAttempts(target);
    this.targetConvergenceStartedAt.set(
      this.lightingDeliveryKey(this.state.lighting.sceneRevision, target),
      this.clock.now(),
    );
    this.addDiagnostic(
      'device.available',
      this.restoredIntentAwaitingOccupancy
        ? `${target} is available again; restored intent waits for confirmed occupancy`
        : `${target} is available again; reconciling current desired state`,
      { target },
    );
    this.publish(['lighting', 'diagnostics']);
    if (
      !this.restoredIntentAwaitingOccupancy ||
      this.windowCanRunWhileEmpty(target)
    )
      await this.reconcileScene(this.state.lighting.sceneRevision);
  }

  /**
   * Publications from the handler's synchronous prefix (through starting its
   * lighting transports) are flushed together after those transports start.
   */
  handlePresence(event: PresenceEvent): Promise<void> {
    return this.batchPublications(() => this.applyPresence(event));
  }

  /**
   * The sensor reports the room empty and the exit grace is holding the
   * decision. Presence itself is unchanged; every presence report clears the
   * marker again, so there is no separate cancel path.
   */
  setPresenceExitPending(pending: { startedAt: number; until: number }): void {
    this.state.presence.exitPending = { ...pending };
    this.addDiagnostic(
      'presence.exit_pending',
      'The sensor reports the room empty; lights and music wait for the exit grace',
      { until: pending.until },
    );
    this.publish(['presence', 'diagnostics']);
  }

  private async applyPresence(event: PresenceEvent): Promise<void> {
    const normalizedEvent = PresenceEventSchema.parse(event);
    // Every branch below publishes presence, which carries this removal.
    delete this.state.presence.exitPending;
    const transitionGeneration =
      normalizedEvent.presence === 'occupied' ||
      normalizedEvent.presence === 'confirmed_empty'
        ? ++this.presenceTransitionGeneration
        : this.presenceTransitionGeneration;
    const receivedAt = this.clock.now();
    const previous = this.state.presence.state;
    const lastConfirmedBeforeEvent = this.lastConfirmedPresence;
    const prelightWasActive = this.prelightActive;
    let restoredTargets = new Set<string>();
    const createsEmptyTiming =
      normalizedEvent.presence === 'confirmed_empty' &&
      (lastConfirmedBeforeEvent !== 'confirmed_empty' || prelightWasActive);
    if (normalizedEvent.presence === 'confirmed_empty') {
      if (lastConfirmedBeforeEvent !== 'confirmed_empty') {
        this.externalLightingEmptyBoundary++;
        for (const [target, device] of Object.entries(
          this.state.lighting.devices,
        )) {
          const retainWindowEffect =
            device.govee &&
            this.windowCanRunWhileEmpty(target) &&
            device.effectiveDesired.power === true;
          if (!retainWindowEffect) this.invalidateLightingTarget(target);
          if (device.externalControl)
            device.externalControl.canActivate = false;
          if (device.govee && !retainWindowEffect) {
            device.govee.status = 'pending';
            delete device.govee.controlId;
          }
        }
        this.manualLightingWhileEmpty.clear();
      }
      this.state.presence.state = normalizedEvent.presence;
      this.state.presence.personCount = normalizedEvent.personCount ?? 0;
      this.lastConfirmedPresence = normalizedEvent.presence;
      this.roomSessions.handlePresence(normalizedEvent.presence);
      this.clearPrelight();
      if (this.prelightFinishPromise) await this.prelightFinishPromise;
    } else if (normalizedEvent.presence === 'occupied') {
      // Publish occupancy to concurrent event handlers before waiting for
      // any prelight restoration already in flight.
      this.state.presence.state = normalizedEvent.presence;
      this.state.presence.personCount = normalizedEvent.personCount ?? null;
      this.lastConfirmedPresence = normalizedEvent.presence;
      this.roomSessions.handlePresence(normalizedEvent.presence);
      this.prelightPreviewActive = false;
      if (this.prelightActive || this.prelightFinishPromise) {
        void this.finishPrelight(true, this.entryLighting());
        restoredTargets = new Set(this.prelightFinishTargets);
      }
    }
    if (transitionGeneration !== this.presenceTransitionGeneration) return;
    if (normalizedEvent.presence === 'occupied' || createsEmptyTiming)
      this.terminateAllFastPathEvents();
    this.state.presence.state = normalizedEvent.presence;
    if (
      normalizedEvent.presence === 'occupied' ||
      normalizedEvent.presence === 'confirmed_empty'
    )
      this.lastConfirmedPresence = normalizedEvent.presence;
    this.state.presence.personCount =
      normalizedEvent.personCount ??
      (normalizedEvent.presence === 'confirmed_empty' ? 0 : null);
    this.musicAutomation.handlePresence(
      previous,
      normalizedEvent.presence,
      this.state.presence.personCount,
    );
    if (createsEmptyTiming) {
      const fastPathEventId = `presence-${++this.nextEventId}`;
      this.confirmedEmptyFastPathEventId = fastPathEventId;
      this.state.timings.push(
        this.createFastPathTiming(
          fastPathEventId,
          receivedAt,
          normalizedEvent.localReceivedMonotonicAt,
        ),
      );
      const keepRestoredExpiry =
        this.restoredContinuityPending &&
        this.state.presence.continuityExpiresAt !== null;
      if (this.suppressInitialEmptyContinuity) {
        this.state.presence.continuityExpiresAt = null;
        this.suppressInitialEmptyContinuity = false;
      } else if (!keepRestoredExpiry) {
        this.state.presence.continuityExpiresAt =
          receivedAt + this.continuityMs;
        this.scheduleContinuityExpiry(this.state.presence.continuityExpiresAt);
      }
      this.restoredContinuityPending = false;
      this.cancelRetryTimers();
      this.clearLightingDeliveryAttempts();
      const pendingOnTargets = new Set(
        this.ledger.records
          .filter(
            (command) =>
              command.status === 'pending' && command.desired.power === true,
          )
          .map((command) => command.target),
      );
      const currentSceneIntent = this.intentByRevision.get(
        this.state.lighting.sceneRevision,
      );
      if (currentSceneIntent) currentSceneIntent.allowWhileEmpty = false;
      this.ledger.supersedePending('Room became confirmed empty');
      this.addDiagnostic(
        'presence.empty',
        'Room confirmed empty; physical lights are switching off while logical state is retained',
        {
          currentScene: this.state.lighting.currentScene,
          expiresAt: this.state.presence.continuityExpiresAt,
          sessionId: this.state.session?.id ?? null,
        },
      );
      // Physical-off commands start before this event's publication runs.
      await this.batchPublications(() => {
        this.publish(['presence', 'commands', 'diagnostics', 'timings']);
        this.applyWindowLightingPolicy();
        return Promise.all(
          Object.entries(this.state.lighting.devices).map(
            async ([target, device]) => {
              if (this.windowCanRunWhileEmpty(target)) {
                await this.reconcileScene(
                  this.state.lighting.sceneRevision,
                  undefined,
                  new Set(),
                  {
                    onlyTargets: new Set([target]),
                  },
                );
                return;
              }
              if (
                device.observed.power === false &&
                !prelightWasActive &&
                !pendingOnTargets.has(target)
              )
                return;
              await this.dispatch(
                target,
                { power: false },
                this.state.lighting.sceneRevision,
                'presence',
                'Confirmed empty: physical off',
                systemActor,
                undefined,
                fastPathEventId,
                'confirmed_empty_off',
              );
            },
          ),
        );
      });
      if (transitionGeneration !== this.presenceTransitionGeneration) return;
      this.tryCompleteConfirmedEmptyFastPath();
      this.publish(['commands', 'diagnostics', 'timings']);
      return;
    }
    if (normalizedEvent.presence === 'unknown') {
      this.addDiagnostic(
        'presence.unknown',
        'Presence is unknown; logical state and continuity were left unchanged',
        { previous },
      );
      this.publish(['presence', 'diagnostics']);
      return;
    }
    if (normalizedEvent.presence === 'occupied') {
      this.manualLightingWhileEmpty.clear();
      this.suppressInitialEmptyContinuity = false;
      this.restoredContinuityPending = false;
      const expiry = this.state.presence.continuityExpiresAt;
      const withinContinuity = expiry !== null && receivedAt < expiry;
      this.cancelContinuityTimer();
      if (expiry !== null && receivedAt >= expiry) this.expireContinuity();
      const returned = withinContinuity;
      this.state.presence.continuityExpiresAt = null;
      if (this.restoredIntentAwaitingOccupancy) {
        this.defaultSceneOnOccupancy = undefined;
        this.restoredIntentAwaitingOccupancy = false;
      }
      this.addDiagnostic(
        returned ? 'presence.returned' : 'presence.occupied',
        returned
          ? 'Room occupied again; restoring remembered effective lighting'
          : 'Room is occupied',
        {
          restoredContinuity: returned,
          sessionId: this.state.session?.id ?? null,
        },
      );
      const eventId = `presence-${++this.nextEventId}`;
      const timing = this.createFastPathTiming(
        eventId,
        receivedAt,
        normalizedEvent.localReceivedMonotonicAt,
      );
      this.state.timings.push(timing);
      this.publish(['presence', 'diagnostics', 'timings']);
      if (this.state.presence.home.state === 'away') {
        this.addDiagnostic(
          'presence.lighting_suppressed_home_away',
          'Automatic lighting was suppressed because Home Assistant reports that the resident is away',
          { currentScene: this.state.lighting.currentScene },
        );
        this.publish(['diagnostics']);
        return;
      }
      const newConfirmedEntry = lastConfirmedBeforeEvent !== 'occupied';
      if (newConfirmedEntry)
        this.startConvergenceAttempt(this.state.lighting.sceneRevision);
      const defaultScene = this.defaultSceneOnOccupancy;
      if (defaultScene) {
        this.defaultSceneOnOccupancy = undefined;
        this.beginScene(defaultScene, {
          actor: systemActor,
          source: 'presence',
          reason: 'Configured default scene activated on confirmed occupancy',
        });
      }
      await this.reconcileScene(
        this.state.lighting.sceneRevision,
        timing.eventId,
        restoredTargets,
      );
      return;
    }
    this.publish(['presence']);
  }

  async handleHomePresence(
    state: HomePresence,
    observedAt = this.clock.now(),
  ): Promise<void> {
    const normalized = HomePresenceSchema.parse(state);
    const { state: previous, since: previousSince } = this.state.presence.home;
    const arrivedAt =
      previous === 'away' && normalized === 'home'
        ? observedAt
        : normalized === 'away'
          ? null
          : (this.state.presence.home.arrivedAt ?? null);
    this.state.presence.home = {
      state: normalized,
      observedAt: normalized === 'unknown' ? null : observedAt,
      since:
        normalized === 'unknown'
          ? null
          : normalized === previous && typeof previousSince === 'number'
            ? previousSince
            : observedAt,
      arrivedAt,
    };
    this.musicAutomation.handleHomePresence(normalized);
    if (normalized === 'away' && previous !== 'away') {
      if (this.prelightActive) await this.finishPrelight(true);
      this.terminateAllFastPathEvents();
      const currentIntent = this.intentByRevision.get(
        this.state.lighting.sceneRevision,
      );
      if (currentIntent?.source === 'presence')
        this.clearRetryTimer(this.state.lighting.sceneRevision);
      this.addDiagnostic(
        'home_presence.away',
        'Home Assistant reports that the resident is away; automatic room activation is blocked',
        {},
      );
    } else if (normalized !== previous) {
      this.addDiagnostic(
        'home_presence.changed',
        `Home Assistant home presence changed to ${normalized}`,
        {},
      );
    }
    this.publish(['presence', 'music', 'diagnostics']);
    await this.reconcileWindowLighting();
    if (
      normalized !== 'away' &&
      previous === 'away' &&
      this.state.presence.state === 'occupied'
    ) {
      const defaultScene = this.defaultSceneOnOccupancy;
      if (defaultScene) {
        this.defaultSceneOnOccupancy = undefined;
        this.beginScene(defaultScene, {
          actor: systemActor,
          source: 'presence',
          reason: 'Configured default scene activated after returning home',
        });
      }
      this.startConvergenceAttempt(this.state.lighting.sceneRevision);
      await this.reconcileScene(this.state.lighting.sceneRevision);
    }
  }

  async handleEvent(event: PresenceInputEvent): Promise<void> {
    const normalizedEvent = PrelightEventSchema.safeParse(event);
    if (normalizedEvent.success) {
      await this.handlePrelight(normalizedEvent.data);
      return;
    }
    await this.handlePresence(PresenceEventSchema.parse(event));
  }

  async handlePrelight(event: PrelightEvent): Promise<void> {
    const normalizedEvent = PrelightEventSchema.parse(event);
    if (normalizedEvent.active === this.prelightPreviewActive) return;

    this.prelightPreviewActive = normalizedEvent.active;

    if (!normalizedEvent.active) {
      if (!this.prelightActive) return;
      if (this.state.presence.state === 'occupied') {
        await this.finishPrelight(false);
        return;
      }
      const now = this.clock.now();
      if (now - this.prelightStartedAt >= this.prelightMaxDurationMs)
        // The normal window already passed while the approach continued.
        this.schedulePrelightDeadline(
          Math.min(
            now + prelightPreviewOffGraceMs,
            this.prelightStartedAt + this.prelightMaxHoldMs,
          ),
        );
      this.addDiagnostic(
        'presence.prelight_waiting_for_confirmation',
        'Preview ended; holding temporary lighting until entry is confirmed or its existing maximum duration expires',
        { maximumDurationMs: this.prelightMaxDurationMs },
      );
      this.publish(['diagnostics']);
      return;
    }

    if (this.prelightActive) return;
    if (this.prelightFinishPromise) {
      this.addDiagnostic(
        'presence.prelight_suppressed',
        'Temporary prelight was suppressed while a prior prelight restore is still completing',
        { reason: 'prelight_restore_pending' },
      );
      this.publish(['diagnostics']);
      // The sensor reports level changes only, so a still-active preview
      // would otherwise never light the approach that arrived mid-restore.
      const finishing = this.prelightFinishPromise;
      void finishing.then(async () => {
        if (
          this.disposed ||
          !this.prelightPreviewActive ||
          this.prelightActive ||
          this.prelightFinishPromise
        )
          return;
        this.prelightPreviewActive = false;
        await this.handlePrelight(normalizedEvent);
      });
      return;
    }

    const scene = this.entryLighting();
    const targetValues = scene
      ? Object.fromEntries(
          Object.entries(scene.lighting)
            .filter(
              ([target, values]) =>
                target !== this.windowLighting?.target && values.power === true,
            )
            .map(([target, values]) => [target, { ...values }]),
        )
      : Object.fromEntries(
          Object.entries(this.prelightTargets).filter(
            ([target]) => target !== this.windowLighting?.target,
          ),
        );
    // Judged on the selected scene: lamps that are off in the remembered
    // light only through the resident's own adjustments are `explicitly_off`.
    const selected = this.activeSceneDefinition ?? scene;
    const allLightsOffScene =
      this.hasExplicitAllLightsOffScene() ||
      (selected !== undefined &&
        !Object.entries(selected.lighting).some(
          ([target, values]) =>
            target !== this.windowLighting?.target && values.power === true,
        ));
    // Prelight lights what a confirmed entry would light, at any hour. Lamps
    // the resident switched off by hand (a retained activation hold or an
    // external OFF override) stay dark, like they do on entry.
    for (const target of Object.keys(targetValues)) {
      const device = this.state.lighting.devices[target];
      if (
        scene?.govee?.[target] !== undefined ||
        device?.govee !== undefined ||
        device?.externalControl !== undefined ||
        this.holds.blocks('lighting.activation', target) ||
        (device?.ownership.power?.kind === 'override' &&
          device.effectiveDesired.power === false)
      )
        delete targetValues[target];
    }
    const explicitlyOff =
      !allLightsOffScene && Object.keys(targetValues).length === 0;
    const roomAlreadyLit = this.hasAnyLightOn();
    const homeAway = this.state.presence.home.state === 'away';
    if (
      allLightsOffScene ||
      explicitlyOff ||
      roomAlreadyLit ||
      homeAway ||
      this.state.presence.state === 'occupied'
    ) {
      this.addDiagnostic(
        'presence.prelight_suppressed',
        'Temporary prelight was suppressed by the active lighting policy',
        {
          currentScene: this.state.lighting.currentScene,
          reason: allLightsOffScene
            ? 'all_lights_off_scene'
            : explicitlyOff
              ? 'explicitly_off'
              : roomAlreadyLit
                ? 'room_already_lit'
                : homeAway
                  ? 'home_away'
                  : 'already_occupied',
        },
      );
      this.publish(['diagnostics']);
      return;
    }

    this.terminateAllFastPathEvents();
    this.prelightActive = true;
    const eventId = `prelight-${++this.nextEventId}`;
    this.activePrelightFastPathEventId = eventId;
    const receivedAt = this.clock.now();
    this.state.timings.push(
      this.createFastPathTiming(
        eventId,
        receivedAt,
        normalizedEvent.localReceivedMonotonicAt,
      ),
    );
    this.fastPathPrelightExpectedValues.set(
      eventId,
      structuredClone(targetValues),
    );
    this.prelightSnapshot = new Map();
    this.prelightAppliedValues = new Map();
    for (const [target, values] of Object.entries(targetValues)) {
      const device = this.requireDevice(target);
      const snapshot = mergeLightingValues(
        device.effectiveDesired,
        device.observed,
      );
      this.prelightSnapshot.set(target, snapshot);
      this.prelightAppliedValues.set(target, { ...values });
    }
    // Initialize restoration and its deadline before adapters or subscribers
    // can synchronously report feedback or confirm occupancy.
    this.prelightStartedAt = receivedAt;
    this.schedulePrelightDeadline(receivedAt + this.prelightMaxDurationMs);
    const dispatches: Promise<void>[] = [];
    this.batchPublications(() => {
      for (const [target, values] of Object.entries(targetValues)) {
        dispatches.push(
          this.dispatch(
            target,
            values,
            this.state.lighting.sceneRevision,
            normalizedEvent.source ?? 'prelight',
            prelightCommandReason,
            systemActor,
            undefined,
            eventId,
          ),
        );
      }
      this.addDiagnostic(
        'presence.prelight',
        'Possible entry; temporary prelight dispatched',
        {
          source: normalizedEvent.source,
          targets: Object.keys(targetValues),
        },
      );
      this.publish(['diagnostics', 'timings']);
    });
    await Promise.all(dispatches);
    this.tryCompletePrelightFastPath(eventId);
  }

  /**
   * The light a confirmed entry will apply: the pending default scene, else
   * the remembered intent including its adjustments. Only a room with neither
   * falls back to a scene definition.
   */
  private entryLighting(): LightingScene | undefined {
    if (this.defaultSceneOnOccupancy && !this.restoredIntentAwaitingOccupancy)
      return this.defaultSceneOnOccupancy;
    const currentScene = this.scenes.get(
      this.state.lighting.currentScene ?? this.lastNonOffSceneId ?? '',
    );
    const remembered = Object.entries(this.state.lighting.devices)
      .filter(([, device]) => Object.keys(device.effectiveDesired).length > 0)
      .map(([target, device]) => [target, { ...device.effectiveDesired }]);
    if (remembered.length === 0)
      return currentScene ?? this.scenes.get('scene.everyday_light');
    return {
      id: this.state.lighting.currentScene ?? 'scene.remembered',
      name: currentScene?.name ?? 'Senaste ljuset',
      lighting: Object.fromEntries(remembered),
    };
  }

  private startConvergenceAttempt(revision: number, target?: string): void {
    const now = this.clock.now();
    if (target === undefined) this.convergenceStartedAt.set(revision, now);
    const targets = target
      ? [target]
      : Object.keys(this.state.lighting.devices);
    for (const lightingTarget of targets) {
      const device = this.state.lighting.devices[lightingTarget];
      if (!device) continue;
      this.clearLightingDeliveryAttempts(lightingTarget);
      this.targetConvergenceStartedAt.set(
        this.lightingDeliveryKey(revision, lightingTarget),
        now,
      );
      if (device.availability === 'degraded') device.availability = 'available';
    }
  }

  async reconcileScene(
    revision = this.state.lighting.sceneRevision,
    eventId?: string,
    forceTargets: ReadonlySet<string> = new Set(),
    options: {
      onlyTargets?: ReadonlySet<string>;
      allowInFlight?: boolean;
      isCurrent?: ExecutionGuard;
    } = {},
  ): Promise<void> {
    this.applyWindowLightingPolicy();
    const executionGuards = new Map(this.lightingExecutionGuards);
    if (
      (options.isCurrent && !options.isCurrent()) ||
      revision !== this.state.lighting.sceneRevision ||
      (this.shouldRemainPhysicallyEmpty() &&
        !this.sceneIntentCanRunWhileEmpty(revision) &&
        !this.windowCanRunWhileEmpty() &&
        this.manualLightingWhileEmpty.size === 0)
    )
      return;
    const retryEventId = this.retryTimers
      .get(String(revision))
      ?.modes.get('scene')?.fastPathEventId;
    const candidateEventId =
      eventId && this.fastPathMonotonicOrigins.has(eventId)
        ? eventId
        : retryEventId;
    const timingEventId =
      candidateEventId && this.fastPathMonotonicOrigins.has(candidateEventId)
        ? candidateEventId
        : undefined;
    const startedAt =
      this.convergenceStartedAt.get(revision) ?? this.clock.now();
    this.convergenceStartedAt.set(revision, startedAt);
    const dispatches: Promise<void>[] = [];
    const now = this.clock.now();
    let timedOut = false;
    for (const [target, device] of Object.entries(
      this.state.lighting.devices,
    )) {
      const executionGuard = options.isCurrent ?? executionGuards.get(target);
      if (
        revision !== this.state.lighting.sceneRevision ||
        (executionGuard && !executionGuard())
      )
        continue;
      if (!this.canReconcileLightingTarget(target)) continue;
      if (
        device.govee &&
        device.effectiveDesired.power !== false &&
        device.govee.status === 'pending'
      ) {
        const capability = this.adapter.goveeCapabilities?.[target];
        const intent = device.govee.intent;
        if (
          !capability ||
          goveeEffectNames(intent).some(
            (effect) => !capability.effects.includes(effect),
          ) ||
          (intent.zones && !capability.zones)
        ) {
          device.govee.status = 'failed';
          delete device.govee.controlId;
          device.availability = 'unavailable';
          this.addDiagnostic(
            'lighting.govee_unavailable',
            `Govee capabilities unavailable for ${target}`,
            { target },
          );
          this.publish(['lighting', 'diagnostics']);
          continue;
        }
      }
      // App-scene feedback is unavailable; accepted mode requests must not be
      // replayed merely because animation changes its reported brightness/color.
      if (
        device.govee &&
        device.effectiveDesired.power !== false &&
        (device.govee.status !== 'pending' ||
          [...this.lightingTransportsInFlight.values()].includes(target)) &&
        !forceTargets.has(target)
      )
        continue;
      if (options.onlyTargets && !options.onlyTargets.has(target)) continue;
      if (!options.allowInFlight && this.hasEnforcedLightingTransport(target))
        continue;
      if (
        this.shouldRemainPhysicallyEmpty() &&
        !this.targetIntentCanRunWhileEmpty(revision, target)
      )
        continue;
      const targetStartedAt =
        this.targetConvergenceStartedAt.get(
          this.lightingDeliveryKey(revision, target),
        ) ?? startedAt;
      const desired: LightingValues = {};
      const forceOffTargets = this.forceOffTargetsByRevision.get(revision);
      const forceOff = forceOffTargets?.has(target) === true;
      for (const property of LightingProperties) {
        if (device.effectiveDesired.power === false && property !== 'power')
          continue;
        const value = device.effectiveDesired[property];
        if (
          value === undefined ||
          (lightingFeedbackMatches(
            property,
            value,
            device.observed[property],
          ) &&
            !forceTargets.has(target) &&
            !(forceOff && property === 'power' && value === false))
        )
          continue;
        const pending = this.ledger.latestPending(target, property, value);
        const acceptedPrelightHandoff =
          pending?.reason === prelightCommandReason &&
          (this.acceptedLightingCommandIds.has(pending.id) ||
            this.inFlightLightingCommandIds.has(pending.id));
        const prelightGraceRemaining = acceptedPrelightHandoff
          ? Math.max(0, prelightHandoffGraceMs - (now - pending.issuedAt))
          : 0;
        if (
          pending &&
          (prelightGraceRemaining > 0 ||
            (!acceptedPrelightHandoff &&
              (now - pending.issuedAt < this.retryDelayMs ||
                this.inFlightLightingCommandIds.has(pending.id))))
        )
          continue;
        Object.assign(desired, { [property]: value });
      }
      if (
        this.goveeTransitionTargets.has(target) ||
        (device.govee &&
          device.effectiveDesired.power !== false &&
          device.govee.status === 'pending')
      )
        Object.assign(desired, device.effectiveDesired);
      if (Object.keys(desired).length === 0) continue;
      // Off observations deliberately omit brightness/CCT. The remembered
      // values are not evidence of what a lamp will restore on its next ON.
      if (desired.power === true)
        Object.assign(desired, device.effectiveDesired);
      // Brightness-only scene corrections can otherwise select a cached RGB
      // mode in HA/Tuya. Kelvin must accompany every active scene write, even
      // when its last reported value already matches the room temperature.
      if (
        device.effectiveDesired.power !== false &&
        device.effectiveDesired.colorTemperature !== undefined
      )
        desired.colorTemperature = device.effectiveDesired.colorTemperature;
      if (
        device.effectiveDesired.power !== false &&
        device.effectiveDesired.rgb !== undefined
      )
        desired.rgb = device.effectiveDesired.rgb;
      if (device.availability === 'degraded') continue;
      if (now - targetStartedAt >= this.convergenceTimeoutMs) {
        device.availability = 'degraded';
        timedOut = true;
        this.ledger.cancelTargetRevision(
          revision,
          target,
          'Target convergence timeout reached',
        );
        this.addDiagnostic(
          'convergence.degraded',
          `${target} did not converge before timeout`,
          { target, revision },
        );
        continue;
      }
      if (forceOffTargets && forceOff) {
        forceOffTargets.delete(target);
        if (forceOffTargets.size === 0)
          this.forceOffTargetsByRevision.delete(revision);
      }
      const deliveryKey = this.lightingDeliveryKey(revision, target);
      const deliveryAttempts =
        this.lightingDeliveryAttempts.get(deliveryKey) ?? 0;
      if (deliveryAttempts >= maxLightingDeliveryAttempts) {
        this.markLightingDeliveryExhausted(
          deliveryKey,
          target,
          deliveryAttempts,
        );
        continue;
      }
      this.ledger.supersedePending(
        'Retrying an unconfirmed property command',
        target,
      );
      const intent = this.intentByRevision.get(revision) ?? {
        actor: systemActor,
        source: 'convergence',
        reason: 'Converge current desired state',
      };
      dispatches.push(
        this.dispatch(
          target,
          desired,
          revision,
          intent.source,
          intent.reason,
          intent.actor,
          intent.requestId,
          timingEventId,
          'scene',
          executionGuard,
        ),
      );
    }
    if (dispatches.length > 0) await Promise.all(dispatches);
    if (
      revision !== this.state.lighting.sceneRevision ||
      (options.isCurrent && !options.isCurrent())
    )
      return;
    const converged = Object.values(this.state.lighting.devices).every(
      (device) =>
        device.effectiveDesired.power === false
          ? device.observed.power === false
          : LightingProperties.every((property) => {
              const desired = device.effectiveDesired[property];
              return (
                desired === undefined ||
                lightingFeedbackMatches(
                  property,
                  desired,
                  device.observed[property],
                )
              );
            }),
    );
    if (converged) {
      this.clearRetryTimer(revision);
      this.addDiagnostic(
        'convergence.complete',
        'Effective lighting state matches observed state',
        { revision },
      );
      if (timingEventId && this.isFastPathEventConverged(timingEventId)) {
        this.recordFastPathStage(
          timingEventId,
          'fullConvergenceAt',
          'eventToFullConvergenceMs',
        );
        this.terminateFastPathEvent(timingEventId);
      }
      this.publish(['lighting', 'commands', 'diagnostics', 'timings']);
      return;
    }
    const hasRetryableMismatch = this.hasRetryableLightingMismatch(revision);
    const hasUnavailableMismatch =
      this.hasUnavailableLightingMismatch(revision);
    if (hasRetryableMismatch || hasUnavailableMismatch) {
      const remaining = this.minimumRemainingConvergenceMs(revision, startedAt);
      const handoffGraceRemaining = this.ledger.records.reduce(
        (minimum, command) => {
          if (
            command.status !== 'pending' ||
            command.reason !== prelightCommandReason ||
            (!this.acceptedLightingCommandIds.has(command.id) &&
              !this.inFlightLightingCommandIds.has(command.id))
          )
            return minimum;
          return Math.min(
            minimum,
            Math.max(0, prelightHandoffGraceMs - (now - command.issuedAt)),
          );
        },
        Number.POSITIVE_INFINITY,
      );
      this.scheduleRetry(
        revision,
        Math.min(this.retryDelayMs, remaining, handoffGraceRemaining),
        timingEventId,
      );
    } else {
      this.clearRetryTimer(revision);
      if (timedOut && timingEventId) this.terminateFastPathEvent(timingEventId);
    }
    this.publish(['lighting', 'commands', 'diagnostics']);
  }

  dispose(): void {
    this.disposed = true;
    if (this.reportPublicationTimer !== undefined)
      this.clock.clearTimeout(this.reportPublicationTimer);
    this.reportPublicationTimer = undefined;
    for (const device of Object.values(this.state.lighting.devices))
      delete device.goveeStaticControlId;
    for (const target of this.goveeRotationTimers.keys())
      this.clearGoveeRotation(target);
    if (this.lightingEnforcementTimer !== undefined)
      this.clock.clearTimeout(this.lightingEnforcementTimer);
    this.lightingEnforcementTimer = undefined;
    this.roomSessions.dispose();
    this.cancelRetryTimers();
    this.cancelContinuityTimer();
    this.clearPrelight();
    this.terminateAllFastPathEvents();
    this.musicAutomation.dispose();
    this.musicController.dispose();
    this.computerPlayback?.dispose();
    for (const handle of this.lightingFeedbackTimers.values())
      this.clock.clearTimeout(handle);
    this.lightingFeedbackTimers.clear();
    for (const handle of this.switchFeedbackTimers.values())
      this.clock.clearTimeout(handle);
    this.switchFeedbackTimers.clear();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.interventionListeners.clear();
    this.lightingExecutionGuards.clear();
    this.musicExecutionGuards.clear();
    this.musicFadeOwners.clear();
    this.attributedMusicSourceCommands.clear();
    this.selectorFeedbackTargets.clear();
  }

  private requireSwitch(target: string): DeviceSwitchState {
    SemanticSwitchIdSchema.parse(target);
    const device = this.state.switches.devices[target];
    if (!device) throw new Error(`Unknown semantic switch: ${target}`);
    return device;
  }

  private clearSwitchFeedbackTimer(id: string): void {
    const timer = this.switchFeedbackTimers.get(id);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.switchFeedbackTimers.delete(id);
  }

  private handleSwitchObservation(observation: SwitchObservation): void {
    const device = this.state.switches.devices[observation.target];
    if (!device) return;
    const now = this.clock.now();
    if (
      !Number.isFinite(observation.observedAt) ||
      observation.observedAt < 0 ||
      observation.observedAt > now ||
      (device.observedAt !== null && observation.observedAt < device.observedAt)
    )
      return;
    device.availability =
      observation.available && typeof observation.state === 'boolean'
        ? 'available'
        : 'unavailable';
    device.observed =
      device.availability === 'available' ? observation.state : null;
    device.observedAt = observation.observedAt;
    const command = this.state.switches.commands.find(
      (candidate) => candidate.id === device.latestCommandId,
    );
    const matches =
      command?.status === 'pending' &&
      command.requested === device.observed &&
      device.availability === 'available' &&
      observation.observedAt >= command.issuedAt &&
      now - command.issuedAt < this.switchFeedbackTimeoutMs &&
      (observation.commandId === undefined ||
        observation.commandId === command.id);
    if (matches && command) {
      command.status = 'confirmed';
      command.confirmedAt = observation.observedAt;
      device.observedProvenance = structuredClone(command.provenance);
      this.clearSwitchFeedbackTimer(command.id);
      this.addDiagnostic(
        'switch.confirmed',
        `Switch command for ${observation.target} confirmed by feedback`,
        { commandId: command.id, target: observation.target },
      );
    } else {
      device.observedProvenance = ProvenanceSchema.parse(
        observation.provenance ?? {
          actor: { type: 'home_assistant' },
          source: 'external_observation',
        },
      );
    }
    this.publish(['switches', 'diagnostics']);
    // Settle at once, so a hand toggle right after confirmation is respected.
    if (this.seasonSwitches.has(observation.target))
      this.followWindowSchedule();
  }

  private schedulePrelightDeadline(at: number): void {
    if (this.prelightTimer !== undefined)
      this.clock.clearTimeout(this.prelightTimer);
    this.prelightTimer = this.clock.setTimeout(
      () => {
        this.prelightTimer = undefined;
        this.onPrelightDeadline();
      },
      Math.max(0, at - this.clock.now()),
    );
  }

  private onPrelightDeadline(): void {
    if (!this.prelightActive) return;
    const occupied = this.state.presence.state === 'occupied';
    const holdEndsAt = this.prelightStartedAt + this.prelightMaxHoldMs;
    if (
      !occupied &&
      this.prelightPreviewActive &&
      this.clock.now() < holdEndsAt
    ) {
      // A slow or pausing approach keeps the preview active; restoring now
      // would switch off just before the confirmed entry switches back on.
      this.schedulePrelightDeadline(holdEndsAt);
      this.addDiagnostic(
        'presence.prelight_extended',
        'Preview still active at the maximum duration; holding temporary lighting until the approach ends',
        { maximumHoldMs: this.prelightMaxHoldMs },
      );
      this.publish(['diagnostics']);
      return;
    }
    void this.finishPrelight(!occupied);
  }

  private clearPrelight(): void {
    if (this.prelightTimer !== undefined)
      this.clock.clearTimeout(this.prelightTimer);
    this.prelightTimer = undefined;
    this.prelightActive = false;
    this.prelightPreviewActive = false;
    this.prelightSnapshot.clear();
    this.prelightAppliedValues.clear();
    if (this.activePrelightFastPathEventId)
      this.terminateFastPathEvent(this.activePrelightFastPathEventId);
    this.activePrelightFastPathEventId = undefined;
  }

  private finishPrelight(
    restore: boolean,
    scene?: LightingScene,
    excludedProperties: Map<string, Set<string>> = new Map(),
  ): Promise<Set<string>> {
    if (this.prelightFinishPromise) return this.prelightFinishPromise;
    if (!this.prelightActive) return Promise.resolve(new Set());
    if (this.prelightTimer !== undefined)
      this.clock.clearTimeout(this.prelightTimer);
    this.prelightTimer = undefined;
    this.prelightActive = false;
    this.prelightPreviewActive = false;
    if (this.activePrelightFastPathEventId)
      this.terminateFastPathEvent(this.activePrelightFastPathEventId);
    this.activePrelightFastPathEventId = undefined;
    const snapshot = this.prelightSnapshot;
    this.prelightSnapshot = new Map();
    const appliedValues = this.prelightAppliedValues;
    this.prelightAppliedValues = new Map();
    const restoredTargets = new Set<string>();
    this.prelightFinishTargets = restoredTargets;
    const finish = this.restorePrelightSnapshot(
      restore,
      scene,
      excludedProperties,
      snapshot,
      appliedValues,
      restoredTargets,
    );
    this.prelightFinishPromise = finish.finally(() => {
      this.prelightFinishPromise = undefined;
      if (this.prelightFinishTargets === restoredTargets)
        this.prelightFinishTargets = new Set();
    });
    return this.prelightFinishPromise;
  }

  private async restorePrelightSnapshot(
    restore: boolean,
    scene: LightingScene | undefined,
    excludedProperties: Map<string, Set<string>>,
    snapshot: Map<string, LightingValues>,
    appliedValues: Map<string, LightingValues>,
    restoredTargets: Set<string>,
  ): Promise<Set<string>> {
    if (!restore) return restoredTargets;
    const dispatches: Promise<void>[] = [];
    for (const [target, previousValues] of snapshot) {
      const device = this.state.lighting.devices[target];
      if (!device) continue;
      const values: LightingValues = {};
      const excluded = excludedProperties.get(target) ?? new Set<string>();
      const sceneValues = scene?.lighting[target] ?? {};
      const prelightValues = appliedValues.get(target) ?? {};
      for (const property of LightingProperties) {
        if (
          excluded.has(property) ||
          (property === 'rgb' &&
            (sceneValues.colorTemperature !== undefined ||
              excluded.has('colorTemperature'))) ||
          (property === 'colorTemperature' &&
            (sceneValues.rgb !== undefined || excluded.has('rgb'))) ||
          sceneValues[property] !== undefined ||
          previousValues[property] === undefined
        )
          continue;
        const current = device.observed[property];
        if (
          current !== undefined &&
          !lightingFeedbackMatches(
            property,
            prelightValues[property],
            current,
          ) &&
          !lightingFeedbackMatches(property, previousValues[property], current)
        )
          continue;
        Object.assign(values, { [property]: previousValues[property] });
      }
      if (Object.keys(values).length > 0) {
        restoredTargets.add(target);
        dispatches.push(
          this.dispatch(
            target,
            values,
            this.state.lighting.sceneRevision,
            'prelight.restore',
            prelightRestoreReason,
            systemActor,
          ),
        );
      }
    }
    await Promise.all(dispatches);
    return restoredTargets;
  }

  private beginScene(
    scene: LightingScene,
    intent: IntentProvenance,
    isCurrent?: ExecutionGuard,
  ): number {
    // Automatic scene activation must not reclaim a lamp explicitly handed to an
    // effect controller. Automatic OFF remains a valid boundary.
    if (!isHumanActor(intent.actor))
      scene = {
        ...scene,
        lighting: Object.fromEntries(
          Object.entries(scene.lighting).filter(
            ([target, values]) =>
              !this.requireDevice(target).externalControl ||
              values.power === false,
          ),
        ),
      };
    if (scene.govee)
      scene = {
        ...scene,
        govee: Object.fromEntries(
          Object.entries(scene.govee).filter(
            ([target]) => scene.lighting[target] !== undefined,
          ),
        ),
      };
    this.validateGoveeScene(scene);
    const includedTargets = new Set([
      ...Object.keys(scene.lighting),
      ...(this.windowLighting &&
      (isHumanActor(intent.actor) ||
        !this.requireDevice(this.windowLighting.target).externalControl ||
        scene.lighting[this.windowLighting.target]?.power === false)
        ? [this.windowLighting.target]
        : []),
    ]);
    for (const target of includedTargets) {
      this.invalidateLightingTarget(target);
      this.restoreExternalLightingIntent(target);
      if (
        this.requireDevice(target).govee &&
        !scene.govee?.[target]?.effect &&
        !scene.govee?.[target]?.rotation
      ) {
        const values = scene.lighting[target];
        if (
          values &&
          values.power !== false &&
          values.rgb === undefined &&
          values.colorTemperature === undefined
        )
          values.colorTemperature =
            this.adapter.goveeCapabilities?.[target]?.colorTemperature?.min ??
            2700;
      }
      this.setGoveeIntent(target, scene.govee?.[target]);
      // H600D may report the requested Matter color while retaining a vendor
      // scene. An explicit static preset must reset that mode even on a match.
      if (
        !scene.govee?.[target] &&
        scene.lighting[target]?.power === true &&
        this.adapter.goveeCapabilities?.[target]?.staticColor
      )
        this.goveeTransitionTargets.add(target);
      if (isCurrent) this.lightingExecutionGuards.set(target, isCurrent);
      else this.lightingExecutionGuards.delete(target);
    }
    for (const target of includedTargets)
      this.explicitPowerWhileAwaitingOccupancy.delete(target);
    if (isHumanActor(intent.actor)) {
      for (const target of includedTargets)
        this.holds.clear('lighting.activation', target);
      if (this.windowLighting) {
        const target = this.windowLighting.target;
        this.holds.clear('lighting.activation', target);
        const device = this.requireDevice(target);
        delete device.ownership.power;
        delete device.ownership.brightness;
        device.effectiveDesired.brightness = this.windowBrightness();
      }
      if (scene.id === 'scene.all_off' || scene.id === 'scene.sleep')
        for (const [target, values] of Object.entries(scene.lighting))
          if (values.power === false)
            this.holds.set('lighting.activation', target, intent);
    }
    for (const target of includedTargets)
      this.manualLightingWhileEmpty.delete(target);
    this.defaultSceneOnOccupancy = undefined;
    this.restoredIntentAwaitingOccupancy = false;
    this.terminateAllFastPathEvents();
    const priorRevision = this.state.lighting.sceneRevision;
    this.clearRetryTimer(priorRevision);
    this.clearLightingDeliveryAttempts();
    this.ledger.supersedePending(
      `Superseded by scene revision ${priorRevision + 1}`,
      undefined,
      (command) => {
        if (command.reason !== prelightCommandReason) return false;
        const sceneValues = scene.lighting[command.target];
        return (
          sceneValues !== undefined &&
          LightingProperties.some(
            (property) => command.desired[property] !== undefined,
          ) &&
          LightingProperties.every(
            (property) =>
              command.desired[property] === undefined ||
              lightingIntentMatches(
                property,
                command.desired[property],
                sceneValues[property],
              ),
          )
        );
      },
    );
    this.state.lighting.sceneRevision += 1;
    this.state.lighting.currentScene = scene.id;
    const revision = this.state.lighting.sceneRevision;
    this.convergenceStartedAt.set(revision, this.clock.now());
    for (const target of Object.keys(this.state.lighting.devices))
      this.targetConvergenceStartedAt.set(
        this.lightingDeliveryKey(revision, target),
        this.clock.now(),
      );
    this.intentByRevision.set(revision, {
      ...intent,
      lightingTargets: includedTargets,
    });
    for (const [target, device] of Object.entries(
      this.state.lighting.devices,
    )) {
      if (includedTargets.has(target)) {
        if (device.availability === 'degraded')
          device.availability = 'available';
      } else {
        for (const owner of Object.values(device.ownership))
          if (owner.kind === 'scene') owner.revision = revision;
      }
    }
    for (const [target, values] of Object.entries(scene.lighting)) {
      const device = this.requireDevice(target);
      device.baselineDesired = { ...values };
      device.effectiveDesired = { ...values };
      device.ownership = {};
      for (const property of LightingProperties) {
        if (values[property] !== undefined)
          device.ownership[property] = { kind: 'scene', revision };
      }
    }
    if (
      this.windowLighting &&
      !this.requireDevice(this.windowLighting.target).externalControl &&
      !this.requireDevice(this.windowLighting.target).govee
    ) {
      const target = this.windowLighting.target;
      const windowValues = scene.lighting[target];
      if (!windowValues?.rgb && windowValues?.colorTemperature === undefined) {
        const color = Object.entries(scene.lighting).find(
          ([other, values]) =>
            other !== target &&
            values.power !== false &&
            (values.rgb !== undefined || values.colorTemperature !== undefined),
        )?.[1];
        if (color) {
          const device = this.requireDevice(target);
          delete device.effectiveDesired.rgb;
          delete device.effectiveDesired.colorTemperature;
          if (color.rgb) device.effectiveDesired.rgb = [...color.rgb];
          else
            device.effectiveDesired.colorTemperature = color.colorTemperature;
        }
      }
    }
    this.activeSceneDefinition = {
      ...scene,
      lighting: Object.fromEntries(
        Object.entries(this.state.lighting.devices)
          .filter(
            ([, device]) => Object.keys(device.baselineDesired).length > 0,
          )
          .map(([target, device]) => [target, { ...device.baselineDesired }]),
      ),
    };
    this.addDiagnostic('scene.selected', `Scene ${scene.name} selected`, {
      scene: scene.id,
      revision,
      ...intent,
    });
    this.publish(['lighting', 'commands', 'diagnostics']);
    return revision;
  }

  private async dispatch(
    target: string,
    values: LightingValues,
    revision: number,
    source: string,
    reason: string,
    actor: Actor,
    requestId?: string,
    eventId?: string,
    retryMode: LightingRetryMode = 'scene',
    executionGuard?: ExecutionGuard,
  ): Promise<void> {
    // The caller owns this immutable scope; a newer target intent must never
    // replace the guard belonging to these captured values, including on retry.
    if (
      Object.keys(values).length === 0 ||
      revision !== this.state.lighting.sceneRevision ||
      (executionGuard && !executionGuard())
    )
      return;
    if (
      values.power !== false &&
      this.holds.blocks('lighting.activation', target)
    )
      return;
    if (
      this.requireDevice(target).externalControl &&
      Object.keys(values).some((property) => property !== 'power')
    )
      return;
    const deliveryKey = this.lightingDeliveryKey(revision, target);
    const observedBefore = { ...this.requireDevice(target).observed };
    const deliveryAttempt =
      (this.lightingDeliveryAttempts.get(deliveryKey) ?? 0) + 1;
    this.lightingDeliveryAttempts.set(deliveryKey, deliveryAttempt);
    const command = this.ledger.issue({
      target,
      controller: target,
      revision,
      desired: values,
      source,
      ...(requestId === undefined ? {} : { requestId }),
      reason,
      actor,
    });
    this.lightingFeedbackTimers.set(
      command.id,
      this.clock.setTimeout(() => {
        this.lightingFeedbackTimers.delete(command.id);
        this.inFlightLightingCommandIds.delete(command.id);
        this.acceptedLightingCommandIds.delete(command.id);
        this.undeliveredLightingCommands.delete(command.id);
        if (
          !this.ledger.cancel(
            command.id,
            'No matching lighting feedback before command timeout',
          )
        )
          return;
        this.addDiagnostic(
          'command.unconfirmed',
          `Lighting command for ${target} was not confirmed before timeout`,
          { commandId: command.id, target },
        );
        this.publish(['commands', 'diagnostics']);
        if (command.reason === prelightCommandReason)
          void this.reconcileScene(this.state.lighting.sceneRevision);
      }, this.convergenceTimeoutMs),
    );
    this.state.commands = this.ledger.records;
    this.publish(['commands']);
    if (eventId && this.fastPathMonotonicOrigins.has(eventId)) {
      this.fastPathEventByCommand.set(command.id, eventId);
      this.recordFastPathStage(
        eventId,
        'commandDispatchedAt',
        'eventToFirstDispatchMs',
      );
      this.publish(['timings']);
    }
    if (
      revision !== this.state.lighting.sceneRevision ||
      this.ledger.latestCommandId(target) !== command.id ||
      (executionGuard && !executionGuard())
    ) {
      this.ledger.cancel(
        command.id,
        'Orchestration execution cancelled before dispatch',
      );
      const timer = this.lightingFeedbackTimers.get(command.id);
      if (timer !== undefined) this.clock.clearTimeout(timer);
      this.lightingFeedbackTimers.delete(command.id);
      return;
    }
    let dispatchFailed = false;
    let dispatchError: unknown;
    this.inFlightLightingCommandIds.add(command.id);
    this.lightingTransportsInFlight.set(command.id, target);
    const generation = this.lightingTargetGenerations.get(target) ?? 0;
    try {
      const govee =
        values.power !== false &&
        !this.requireDevice(target).externalControl &&
        reason !== prelightCommandReason
          ? this.requireDevice(target).govee
          : undefined;
      // A rotation generation survives a partial scene omitting its lamp. Its
      // explicit empty-room grant survives until exit/new target intent revokes
      // the generation; retired global scene metadata cannot own that grant.
      const rotationWhileEmpty = govee?.intent.rotation
        ? this.targetIntentCanRunWhileEmpty(revision, target)
        : undefined;
      let staticControlId: string | undefined;
      let staticColor: GoveeStaticColor | undefined;
      const isCurrent = () =>
        !this.disposed &&
        generation === (this.lightingTargetGenerations.get(target) ?? 0) &&
        (!staticControlId ||
          this.requireDevice(target).goveeStaticControlId ===
            staticControlId) &&
        (!executionGuard || executionGuard()) &&
        (values.power === false ||
          !this.shouldRemainPhysicallyEmpty() ||
          // The preview exists to light a still-empty room. Once it has ended,
          // its delayed writes are stale.
          (reason === prelightCommandReason &&
            this.prelightActive &&
            eventId === this.activePrelightFastPathEventId) ||
          (rotationWhileEmpty ??
            this.targetIntentCanRunWhileEmpty(revision, target)));
      if (govee && isCurrent() && !govee.controlId) {
        govee.controlId = randomUUID();
        if (govee.intent.rotation)
          govee.activeEffect = govee.intent.rotation.effects[0]!;
        this.publish(['lighting']);
      }
      if (
        !govee &&
        values.power !== false &&
        reason !== prelightCommandReason &&
        this.adapter.goveeCapabilities?.[target]?.staticColor &&
        this.requireDevice(target).effectiveDesired.power === true &&
        isCurrent()
      ) {
        const color = this.goveeStaticColor(target, values);
        if (!this.goveeStaticColorDelivered(target, color)) {
          staticColor = color;
          staticControlId = randomUUID();
          this.requireDevice(target).goveeStaticControlId = staticControlId;
          this.publish(['lighting']);
        }
      }
      const goveeZonesOnly = Boolean(
        govee?.intent.zones && !govee.intent.effect && !govee.intent.rotation,
      );
      const goveeStageZones =
        govee?.intent.zones !== undefined &&
        !(govee.intent.zones.main && govee.intent.zones.ring) &&
        values.power === true &&
        this.requireDevice(target).observed.power === false;
      const knownZones = this.goveeZoneMasks.get(target);
      const restoreZones = Boolean(
        staticControlId &&
        this.adapter.goveeCapabilities?.[target]?.zones &&
        !(knownZones?.main && knownZones.ring),
      );
      if (govee?.intent.zones || restoreZones)
        this.goveeZoneMasks.delete(target);
      const zoneStatic =
        goveeZonesOnly &&
        this.adapter.goveeCapabilities?.[target]?.staticColor &&
        this.requireDevice(target).effectiveDesired.power === true
          ? this.goveeStaticColor(target, values)
          : undefined;
      const sentStatic = zoneStatic ?? (staticControlId && staticColor);
      const freshZoneStatic =
        zoneStatic &&
        JSON.stringify(zoneStatic) !== this.goveeStaticColors.get(target)
          ? zoneStatic
          : undefined;
      if (govee || staticControlId) this.goveeStaticColors.delete(target);
      // Consume the forced transition before synchronous adapter feedback can
      // re-enter reconciliation; the in-flight command now owns this attempt.
      this.goveeTransitionTargets.delete(target);
      const promise = this.adapter
        .dispatch({
          id: command.id,
          target,
          values,
          // A preview is only useful if it is there before the person is. A
          // dial turn fades about one change interval, so its steps blend
          // while the lamp keeps up with the knob (0: no fade).
          ...(reason === prelightCommandReason ||
          (reason === dialTurnReason && this.dialTurnFadeMs === 0)
            ? { immediate: true }
            : reason === dialTurnReason
              ? { transitionMs: this.dialTurnFadeMs }
              : {}),
          // Existing adapters retain their command shape; only the Govee composite consumes guards.
          ...(this.adapter.goveeCapabilities ? { isCurrent } : {}),
          ...(staticControlId && staticColor
            ? {
                goveeStatic: {
                  controlId: staticControlId,
                  color: staticColor,
                  ...(restoreZones
                    ? { zones: { main: true, ring: true } }
                    : {}),
                },
              }
            : {}),
          ...(govee?.controlId
            ? {
                govee: {
                  ...(govee.intent.rotation
                    ? { effect: govee.intent.rotation.effects[0]! }
                    : govee.intent.effect
                      ? { effect: govee.intent.effect }
                      : {}),
                  ...(govee.intent.zones ? { zones: govee.intent.zones } : {}),
                  // A static zone mask may sit on a stale vendor scene/ring color.
                  ...(freshZoneStatic ? { staticColor: freshZoneStatic } : {}),
                  ...(goveeStageZones ? { stageZones: true as const } : {}),
                  ...(this.seasonalIntents.has(govee)
                    ? { keepLitOnFailure: true as const }
                    : {}),
                  ...(govee.intent.zones && knownZones
                    ? { knownZones: { ...knownZones } }
                    : {}),
                  controlId: govee.controlId!,
                },
              }
            : {}),
        })
        .then(
          () => {
            if (!govee && isCurrent())
              this.goveeTransitionTargets.delete(target);
            if (isCurrent() && sentStatic)
              this.goveeStaticColors.set(target, JSON.stringify(sentStatic));
            if (isCurrent() && restoreZones)
              this.goveeZoneMasks.set(target, { main: true, ring: true });
            else if (isCurrent() && govee?.intent.zones)
              this.goveeZoneMasks.set(target, { ...govee.intent.zones });
            if (
              govee &&
              isCurrent() &&
              this.requireDevice(target).govee === govee
            ) {
              govee.status = 'sent';
              if (this.seasonalIntents.has(govee)) this.seasonFailures = 0;
              this.goveeTransitionTargets.delete(target);
              this.addDiagnostic(
                'lighting.govee_sent',
                `Govee request sent for ${target}; scene feedback unavailable`,
                { target, controlId: govee.controlId },
              );
              this.scheduleGoveeRotation(target, govee, isCurrent, 0);
            }
          },
          (error: unknown) => {
            if (
              govee &&
              isCurrent() &&
              this.requireDevice(target).govee === govee
            )
              govee.status = 'failed';
            throw error;
          },
        );
      this.lightingTransportPromises.set(command.id, { target, promise });
      try {
        await promise;
      } finally {
        this.lightingTransportPromises.delete(command.id);
      }
    } catch (error) {
      dispatchFailed = true;
      dispatchError = error;
    }
    this.inFlightLightingCommandIds.delete(command.id);
    this.lightingTransportsInFlight.delete(command.id);
    this.reassertAfterStalePrelightRestore(command);
    // An off in a room that must stay dark (for example a prelight restore,
    // which also carries remembered values) gets the bounded confirmed-empty
    // retry, whichever path sent it; scene retries do not run while empty.
    if (
      retryMode === 'scene' &&
      values.power === false &&
      this.shouldRemainPhysicallyEmpty() &&
      !this.windowCanRunWhileEmpty(target)
    )
      retryMode = 'confirmed_empty_off';
    if (dispatchFailed && isLightingDeliveryUnknownError(dispatchError)) {
      this.acceptedLightingCommandIds.delete(command.id);
      if (command.status === 'pending') {
        command.diagnosticReason =
          'Lighting adapter did not confirm delivery; the requested state may still have taken effect';
        this.undeliveredLightingCommands.set(command.id, {
          deliveryKey,
          observedBefore,
        });
      }
      const currentIntent = this.isCurrentLightingDeliveryIntent(
        command,
        retryMode,
        executionGuard,
      );
      const retryScheduled =
        currentIntent && deliveryAttempt < maxLightingDeliveryAttempts;
      if (currentIntent && !retryScheduled)
        this.markLightingDeliveryExhausted(
          deliveryKey,
          target,
          deliveryAttempt,
        );
      this.addDiagnostic(
        'command.delivery_unknown',
        `Lighting adapter did not confirm the command for ${target}; it may still have taken effect`,
        {
          commandId: command.id,
          target,
          values,
          attempt: deliveryAttempt,
          attemptLimit: maxLightingDeliveryAttempts,
          retryScheduled,
        },
      );
      if (retryScheduled)
        this.scheduleRetry(revision, this.retryDelayMs, eventId, retryMode);
      if (eventId) this.terminateFastPathEvent(eventId);
      this.publish(['commands', 'lighting', 'diagnostics']);
      return;
    }
    if (dispatchFailed) {
      this.acceptedLightingCommandIds.delete(command.id);
      command.status = 'failed';
      command.diagnosticReason =
        dispatchError instanceof Error
          ? dispatchError.message
          : String(dispatchError);
      const device = this.state.lighting.devices[target];
      if (
        device &&
        generation === (this.lightingTargetGenerations.get(target) ?? 0)
      )
        device.availability = 'unavailable';
      if (
        this.isCurrentLightingDeliveryIntent(command, retryMode, executionGuard)
      ) {
        if (retryMode === 'confirmed_empty_off') {
          if (deliveryAttempt < maxLightingDeliveryAttempts)
            this.scheduleRetry(revision, this.retryDelayMs, eventId, retryMode);
          else
            this.markLightingDeliveryExhausted(
              deliveryKey,
              target,
              deliveryAttempt,
            );
        }
      }
      this.addDiagnostic('command.failed', `Command for ${target} failed`, {
        commandId: command.id,
        error: command.diagnosticReason,
      });
      if (eventId) this.terminateFastPathEvent(eventId);
      this.publish(['commands', 'lighting', 'diagnostics']);
      return;
    }
    if (command.status === 'pending')
      this.acceptedLightingCommandIds.add(command.id);
    if (
      this.isCurrentLightingDeliveryIntent(command, retryMode, executionGuard)
    ) {
      command.diagnosticReason =
        'Lighting adapter accepted the request; device state has not yet been observed';
      const retryScheduled = deliveryAttempt < maxLightingDeliveryAttempts;
      if (retryScheduled)
        this.scheduleRetry(revision, this.retryDelayMs, eventId, retryMode);
      else
        this.markLightingDeliveryExhausted(
          deliveryKey,
          target,
          deliveryAttempt,
        );
      this.addDiagnostic(
        'command.sent_unconfirmed',
        `Command for ${target} was sent, but matching device feedback has not arrived`,
        {
          commandId: command.id,
          target,
          values,
          attempt: deliveryAttempt,
          attemptLimit: maxLightingDeliveryAttempts,
          retryScheduled,
        },
      );
      this.publish(['commands', 'lighting', 'diagnostics']);
    }
  }

  private reassertAfterStalePrelightRestore(
    command: Pick<
      CommandRecord,
      'id' | 'target' | 'revision' | 'desired' | 'reason'
    >,
  ): void {
    if (command.reason !== prelightRestoreReason) return;
    const isStale =
      command.revision !== this.state.lighting.sceneRevision ||
      this.ledger.latestCommandId(command.target) !== command.id;
    if (!isStale) return;
    const device = this.state.lighting.devices[command.target];
    if (!device) return;
    const conflictsWithCurrentIntent = LightingProperties.some((property) => {
      const restored = command.desired[property];
      const current = device.effectiveDesired[property];
      return (
        restored !== undefined &&
        current !== undefined &&
        restored !== current &&
        !lightingFeedbackMatches(property, current, device.observed[property])
      );
    });
    if (conflictsWithCurrentIntent)
      void this.reconcileScene(
        this.state.lighting.sceneRevision,
        undefined,
        new Set([command.target]),
      );
  }

  private handleObservation(observation: LightingObservation): void {
    const device = this.state.lighting.devices[observation.target];
    if (!device) return;
    this.forgetMismatchedGoveeStaticColor(observation);
    if (observation.commandId) {
      this.inFlightLightingCommandIds.delete(observation.commandId);
      this.acceptedLightingCommandIds.delete(observation.commandId);
      this.undeliveredLightingCommands.delete(observation.commandId);
    }
    if (observation.availability === 'unavailable') {
      // A new outage after a long-running healthy scene needs its own bounded
      // recovery window. Repeated outage feedback must not reset retry limits.
      if (device.availability === 'available')
        this.startConvergenceAttempt(
          this.state.lighting.sceneRevision,
          observation.target,
        );
      const changed = device.availability !== 'unavailable';
      device.availability = 'unavailable';
      device.observed = {};
      if (changed)
        this.addDiagnostic(
          'device.unavailable',
          `${observation.target} is unavailable in Home Assistant`,
          {
            target: observation.target,
            source: observation.provenance?.source ?? 'lighting_observation',
          },
        );
      const revision = this.state.lighting.sceneRevision;
      if (
        changed &&
        this.shouldRemainPhysicallyEmpty() &&
        !this.targetIntentCanRunWhileEmpty(
          this.state.lighting.sceneRevision,
          observation.target,
        ) &&
        !this.hasEnforcedLightingTransport(observation.target)
      ) {
        void this.dispatch(
          observation.target,
          { power: false },
          revision,
          'presence',
          'Confirmed empty: unavailable light remains physically off',
          systemActor,
          undefined,
          this.confirmedEmptyFastPathEventId,
          'confirmed_empty_off',
        );
      } else if (
        !this.restoredIntentAwaitingOccupancy &&
        this.hasUnavailableLightingMismatch(revision)
      ) {
        const startedAt =
          this.targetConvergenceStartedAt.get(
            this.lightingDeliveryKey(revision, observation.target),
          ) ??
          this.convergenceStartedAt.get(revision) ??
          this.clock.now();
        const remaining = Math.max(
          0,
          this.convergenceTimeoutMs - (this.clock.now() - startedAt),
        );
        this.scheduleRetry(revision, Math.min(this.retryDelayMs, remaining));
      }
      this.publish(['lighting', 'commands', 'diagnostics']);
      return;
    }
    const feedbackTime = this.clock.now();
    // Capture before attributing any properties: an ON echo can confirm power
    // while the same HA event still contains an intermediate brightness.
    const pendingHaProperties = new Set(
      observation.commandId === undefined &&
        observation.provenance?.actor.type === 'home_assistant'
        ? LightingProperties.filter((property) => {
            const desired = device.effectiveDesired[property];
            if (desired === undefined) return false;
            const pending = this.ledger.latestPending(
              observation.target,
              property,
              desired,
            );
            return (
              pending !== undefined &&
              pending.id === this.latestCommandId(observation.target) &&
              feedbackTime - pending.issuedAt < this.convergenceTimeoutMs
            );
          })
        : [],
    );
    const unchangedAfterUndelivered =
      pendingHaProperties.size > 0 &&
      this.reportsUnchangedAfterUndelivered(observation);
    const recovered =
      device.availability !== 'available' &&
      !(
        device.availability === 'degraded' &&
        ((pendingHaProperties.size > 0 && !unchangedAfterUndelivered) ||
          this.enforcedLightingTargets.has(observation.target))
      );
    if (recovered && unchangedAfterUndelivered) {
      const latest = this.undeliveredLightingCommands.get(
        this.latestCommandId(observation.target) ?? '',
      );
      if (latest) this.undeliveredRecoveryKeys.add(latest.deliveryKey);
    }
    // Partial feedback for our final attempt is not an independent recovery
    // event: it must not grant another three deliveries or remove degradation.
    if (device.availability !== 'degraded' || recovered)
      device.availability = 'available';
    if (recovered) {
      this.startConvergenceAttempt(
        this.state.lighting.sceneRevision,
        observation.target,
      );
      this.addDiagnostic(
        'device.available',
        `${observation.target} responded with a valid lighting state observation`,
        {
          target: observation.target,
          source: observation.provenance?.source ?? 'lighting_observation',
        },
      );
    }
    let fastPathEventId = observation.commandId
      ? this.fastPathEventByCommand.get(observation.commandId)
      : undefined;
    let effectiveIntentChanged = false;
    let attributedStaleCommand = false;
    // WLED/HA repeat state without a command ID after the initial command has
    // already been confirmed. The preview owns these lamps until handoff or
    // timeout; attribution to a still-pending command cannot define its lifetime.
    const activePrelightPowerFeedback =
      this.prelightActive &&
      observation.values.power === true &&
      this.prelightAppliedValues.get(observation.target)?.power === true;
    const priorRgb = device.observed.rgb;
    const priorTemperature = device.observed.colorTemperature;
    if (observation.values.rgb !== undefined || observation.colorMode === 'rgb')
      delete device.observed.colorTemperature;
    if (
      observation.values.colorTemperature !== undefined ||
      observation.colorMode === 'color_temp'
    )
      delete device.observed.rgb;
    if (observation.colorMode === 'unknown') {
      delete device.observed.rgb;
      delete device.observed.colorTemperature;
    }
    for (const property of LightingProperties) {
      const value = observation.values[property];
      if (value === undefined) continue;
      const previouslyObserved =
        device.observed[property] ??
        (property === 'rgb'
          ? priorTemperature
          : property === 'colorTemperature'
            ? priorRgb
            : undefined);
      Object.assign(device.observed, { [property]: value });
      const command = this.ledger.attributeObservation(
        observation.target,
        property,
        value,
        feedbackTime,
        observation.commandId,
      );
      if (command) {
        this.inFlightLightingCommandIds.delete(command.id);
        this.acceptedLightingCommandIds.delete(command.id);
        // A value the light already had before the command proves nothing.
        const undelivered = this.undeliveredLightingCommands.get(command.id);
        if (
          undelivered &&
          !lightingFeedbackMatches(
            property,
            undelivered.observedBefore[property],
            value,
          )
        )
          this.undeliveredLightingCommands.delete(command.id);
        if (command.status === 'confirmed')
          this.undeliveredRecoveryKeys.delete(
            this.lightingDeliveryKey(command.revision, observation.target),
          );
      }
      const supersededCommand =
        !command &&
        !observation.commandId &&
        !lightingFeedbackMatches(
          property,
          device.effectiveDesired[property],
          value,
        )
          ? this.ledger.recentSupersededMatch(
              observation.target,
              property,
              value,
              feedbackTime,
            )
          : undefined;
      // Effect colors are observations, but an external whole-fixture OFF is
      // still a durable human boundary. Do not replay the old ON intent later.
      if (device.externalControl || device.govee) {
        if (
          property === 'power' &&
          value === false &&
          previouslyObserved === true &&
          !command &&
          !supersededCommand &&
          observation.observedAt >= (device.externalControl?.startedAt ?? 0)
        ) {
          this.restoreExternalLightingIntent(observation.target);
          this.invalidateLightingTarget(observation.target);
          this.setGoveeIntent(observation.target);
          this.noteIntervention({
            domain: 'lighting',
            target: observation.target,
          });
          const provenance = {
            actor: observation.provenance?.actor ?? {
              type: 'home_assistant' as const,
            },
            source: observation.provenance?.source ?? 'external_observation',
            reason: 'External lighting switched off',
          };
          device.effectiveDesired.power = false;
          device.ownership.power = {
            kind: 'override',
            ...provenance,
            createdAt: feedbackTime,
          };
          this.holds.set('lighting.activation', observation.target, provenance);
          this.manualLightingWhileEmpty.delete(observation.target);
          this.explicitPowerWhileAwaitingOccupancy.delete(observation.target);
          this.lightingExecutionGuards.delete(observation.target);
          this.ledger.supersedePending(
            'External lighting switched off',
            observation.target,
          );
          this.clearLightingDeliveryAttempts(observation.target);
          effectiveIntentChanged = true;
        }
        continue;
      }
      if (supersededCommand) attributedStaleCommand = true;
      if (
        command &&
        command.id !== this.latestCommandId(observation.target) &&
        command.status !== 'pending' &&
        command.status !== 'confirmed'
      )
        attributedStaleCommand = true;
      if (command && !fastPathEventId)
        fastPathEventId = this.fastPathEventByCommand.get(command.id);
      if (
        !command &&
        !supersededCommand &&
        !pendingHaProperties.has(property) &&
        !(
          (property === 'colorTemperature' || property === 'brightness') &&
          lightingFeedbackMatches(
            property,
            device.effectiveDesired[property],
            value,
          )
        ) &&
        !(
          observation.commandId &&
          this.ledger.isKnownCommandId(observation.commandId)
        ) &&
        previouslyObserved !== undefined &&
        // Compare brightness drift to the exact intent above, rather than
        // swallowing successive small steps beyond its tolerance window.
        !(property === 'brightness'
          ? lightingIntentMatches(property, previouslyObserved, value)
          : lightingFeedbackMatches(property, previouslyObserved, value))
      ) {
        this.noteIntervention({
          domain: 'lighting',
          target: observation.target,
        });
        if (
          this.enforcedLightingTargets.has(observation.target) ||
          (property === 'power' &&
            value === true &&
            this.shouldRemainPhysicallyEmpty())
        )
          continue;
        this.terminateAllFastPathEvents();
        if (device.goveeStaticControlId)
          this.invalidateLightingTarget(observation.target);
        if (property === 'power' && value === true)
          this.holds.clear('lighting.activation', observation.target);
        const synchronizedTemperature =
          property === 'colorTemperature'
            ? this.expectedSceneColorTemperature(observation.target, device)
            : undefined;
        if (synchronizedTemperature !== undefined) {
          // A room scene owns Kelvin as a shared value. Keep the external
          // observation visible, but do not turn a single lamp's drift into a
          // permanent per-light override.
          delete device.effectiveDesired.rgb;
          delete device.ownership.rgb;
          device.effectiveDesired.colorTemperature = synchronizedTemperature;
          if (device.ownership.colorTemperature?.kind !== 'override')
            device.ownership.colorTemperature = {
              kind: 'scene',
              revision: this.state.lighting.sceneRevision,
            };
          effectiveIntentChanged = true;
          this.addDiagnostic(
            'lighting.color_temperature_reasserted',
            `${observation.target} color temperature will return to the room setting`,
            {
              target: observation.target,
              observed: value,
              desired: synchronizedTemperature,
            },
          );
        } else {
          device.effectiveDesired = mergeLightingValues(
            device.effectiveDesired,
            { [property]: value },
          );
          if (property === 'rgb') delete device.ownership.colorTemperature;
          if (property === 'colorTemperature') delete device.ownership.rgb;
          effectiveIntentChanged = true;
          device.ownership[property] = {
            kind: 'override',
            actor: observation.provenance?.actor ?? { type: 'user' },
            source: observation.provenance?.source ?? 'external_observation',
            reason: 'Observed change did not match a recent Lugn command',
            createdAt: feedbackTime,
          };
          this.addDiagnostic(
            'lighting.override',
            `${observation.target}.${property} externally changed`,
            {
              target: observation.target,
              property,
              value,
              reason: 'No matching recent command in ledger',
            },
          );
        }
      } else if (command?.status === 'confirmed') {
        this.addDiagnostic(
          'command.confirmed',
          `Command ${command.id} confirmed by device feedback`,
          {
            commandId: command.id,
            target: command.target,
            revision: command.revision,
          },
        );
      }
    }
    const currentIntentConfirmed =
      (this.shouldRemainPhysicallyEmpty() &&
        !this.targetIntentCanRunWhileEmpty(
          this.state.lighting.sceneRevision,
          observation.target,
        )) ||
      device.effectiveDesired.power === false
        ? device.observed.power === false
        : LightingProperties.every((property) => {
            const desired = device.effectiveDesired[property];
            return (
              desired === undefined ||
              lightingFeedbackMatches(
                property,
                desired,
                device.observed[property],
              )
            );
          });
    if (currentIntentConfirmed) device.availability = 'available';
    if (effectiveIntentChanged || currentIntentConfirmed)
      this.clearLightingDeliveryAttempts(observation.target);
    if (fastPathEventId) {
      this.recordFastPathStage(
        fastPathEventId,
        'feedbackObservedAt',
        'eventToFirstFeedbackMs',
        feedbackTime,
      );
      this.tryCompletePrelightFastPath(fastPathEventId);
    }
    this.tryCompleteConfirmedEmptyFastPath();
    const isStaleCommand =
      attributedStaleCommand ||
      (observation.commandId !== undefined &&
        observation.commandId !== this.latestCommandId(observation.target));
    if (isStaleCommand)
      this.addDiagnostic(
        'command.stale_feedback',
        'Feedback arrived for a superseded command; current intent remains authoritative',
        { commandId: observation.commandId },
      );
    if (activePrelightPowerFeedback)
      this.addDiagnostic(
        'presence.prelight_feedback_honored',
        'Prelight ON feedback is allowed while the preview is awaiting occupancy confirmation',
        { target: observation.target },
      );
    this.publish(['lighting', 'commands', 'diagnostics', 'timings']);
    if (
      observation.target === this.windowLighting?.target &&
      this.restoredIntentAwaitingOccupancy &&
      !this.shouldRemainPhysicallyEmpty() &&
      this.sunElevation === undefined &&
      device.observed.power === true
    ) {
      // Restored ON intent has no daylight permission until the first sun
      // reading. OFF is safe before occupancy, including in room mode.
      this.applyWindowLightingPolicy();
      void this.reconcileScene(
        this.state.lighting.sceneRevision,
        undefined,
        new Set(),
        { onlyTargets: new Set([observation.target]) },
      );
    } else if (
      (!this.shouldRemainPhysicallyEmpty() ||
        this.targetIntentCanRunWhileEmpty(
          this.state.lighting.sceneRevision,
          observation.target,
        )) &&
      (!this.restoredIntentAwaitingOccupancy ||
        this.windowCanRunWhileEmpty(observation.target))
    ) {
      void this.reconcileScene(
        this.state.lighting.sceneRevision,
        fastPathEventId,
      );
    } else if (
      this.shouldRemainPhysicallyEmpty() &&
      observation.values.power === true &&
      !this.targetIntentCanRunWhileEmpty(
        this.state.lighting.sceneRevision,
        observation.target,
      ) &&
      !activePrelightPowerFeedback &&
      !this.hasEnforcedLightingTransport(observation.target) &&
      (!this.enforcedLightingTargets.has(observation.target) ||
        (!this.ledger.records.some(
          (command) =>
            command.target === observation.target &&
            command.status === 'pending',
        ) &&
          (this.lightingDeliveryAttempts.get(
            this.lightingDeliveryKey(
              this.state.lighting.sceneRevision,
              observation.target,
            ),
          ) ?? 0) < maxLightingDeliveryAttempts))
    ) {
      void this.dispatch(
        observation.target,
        { power: false },
        this.state.lighting.sceneRevision,
        'presence',
        'Reassert physical off while the room may be empty',
        systemActor,
        undefined,
        this.confirmedEmptyFastPathEventId,
        'confirmed_empty_off',
      );
    }
  }

  private expectedSceneColorTemperature(
    target: string,
    device: DeviceRuntime,
  ): number | undefined {
    const sceneValues = this.activeSceneDefinition?.lighting[target];
    if (
      !sceneValues ||
      sceneValues.power === false ||
      sceneValues.colorTemperature === undefined
    )
      return undefined;
    return (
      device.effectiveDesired.colorTemperature ?? sceneValues.colorTemperature
    );
  }

  private latestCommandId(target: string): string | undefined {
    return this.ledger.latestCommandId(target);
  }

  /**
   * A long absence ends the visit, not the room's lighting: the selected scene
   * and its adjustments stay for the next confirmed entry.
   */
  private expireContinuity(): void {
    if (this.state.presence.state === 'unknown')
      this.suppressInitialEmptyContinuity = true;
    this.cancelContinuityTimer();
    this.restoredContinuityPending = false;
    this.state.presence.continuityExpiresAt = null;
    this.addDiagnostic(
      'continuity.expired',
      'Visit continuity expired; the remembered lighting stays for the next confirmed entry',
      {
        retainedScene: this.state.lighting.currentScene,
        nextDefaultScene: this.defaultSceneOnOccupancy?.id ?? null,
        sessionId: this.state.session?.id ?? null,
      },
    );
    this.publish(['presence', 'diagnostics']);
  }

  private createFastPathTiming(
    eventId: string,
    eventReceivedAt: number,
    localReceivedMonotonicAt?: number,
  ): FastPathTiming {
    const monotonicOrigin =
      localReceivedMonotonicAt !== undefined &&
      Number.isFinite(localReceivedMonotonicAt) &&
      localReceivedMonotonicAt >= 0
        ? localReceivedMonotonicAt
        : this.clock.monotonicNow();
    this.fastPathMonotonicOrigins.set(eventId, monotonicOrigin);
    const timeout = this.clock.setTimeout(() => {
      this.fastPathTimeoutTimers.delete(eventId);
      this.terminateFastPathEvent(eventId);
    }, this.convergenceTimeoutMs);
    this.fastPathTimeoutTimers.set(eventId, timeout);

    return {
      eventId,
      eventReceivedAt,
      decisionCompletedAt: this.clock.now(),
      eventToDecisionMs: this.elapsedSince(monotonicOrigin),
    };
  }

  private recordFastPathStage(
    eventId: string,
    wallField:
      'commandDispatchedAt' | 'feedbackObservedAt' | 'fullConvergenceAt',
    elapsedField:
      | 'eventToFirstDispatchMs'
      | 'eventToFirstFeedbackMs'
      | 'eventToFullConvergenceMs',
    wallAt = this.clock.now(),
  ): void {
    const timing = this.state.timings.find(
      (entry) => entry.eventId === eventId,
    );
    if (!timing || !this.fastPathMonotonicOrigins.has(eventId)) return;

    if (timing[wallField] === undefined) timing[wallField] = wallAt;
    if (timing[elapsedField] === undefined) {
      const origin = this.fastPathMonotonicOrigins.get(eventId);
      if (origin !== undefined)
        timing[elapsedField] = this.elapsedSince(origin);
    }
  }

  private elapsedSince(monotonicOrigin: number): number {
    return Math.max(0, this.clock.monotonicNow() - monotonicOrigin);
  }

  private isFastPathEventConverged(eventId: string): boolean {
    const expected = this.fastPathPrelightExpectedValues.get(eventId);
    if (expected) {
      return Object.entries(expected).every(([target, values]) => {
        const observed = this.state.lighting.devices[target]?.observed;
        if (!observed) return false;
        if (values.power === false) return observed.power === false;
        return LightingProperties.every((property) => {
          const value = values[property];
          return (
            value === undefined ||
            lightingFeedbackMatches(property, value, observed[property])
          );
        });
      });
    }
    return true;
  }

  private tryCompletePrelightFastPath(eventId: string | undefined): void {
    if (!eventId || !this.fastPathPrelightExpectedValues.has(eventId)) return;
    if (!this.isFastPathEventConverged(eventId)) return;
    this.recordFastPathStage(
      eventId,
      'fullConvergenceAt',
      'eventToFullConvergenceMs',
    );
    this.terminateFastPathEvent(eventId);
  }

  private tryCompleteConfirmedEmptyFastPath(): void {
    const eventId = this.confirmedEmptyFastPathEventId;
    if (!eventId) return;
    const lightsAreOff = Object.entries(this.state.lighting.devices).every(
      ([target, device]) =>
        this.windowCanRunWhileEmpty(target) || device.observed.power === false,
    );
    if (!lightsAreOff) return;
    this.recordFastPathStage(
      eventId,
      'fullConvergenceAt',
      'eventToFullConvergenceMs',
    );
    this.terminateFastPathEvent(eventId);
  }

  private terminateFastPathEvent(eventId: string): void {
    this.fastPathMonotonicOrigins.delete(eventId);
    const timeout = this.fastPathTimeoutTimers.get(eventId);
    if (timeout !== undefined) this.clock.clearTimeout(timeout);
    this.fastPathTimeoutTimers.delete(eventId);
    this.fastPathPrelightExpectedValues.delete(eventId);
    if (this.activePrelightFastPathEventId === eventId)
      this.activePrelightFastPathEventId = undefined;
    if (this.confirmedEmptyFastPathEventId === eventId)
      this.confirmedEmptyFastPathEventId = undefined;
    for (const [commandId, mappedEventId] of this.fastPathEventByCommand) {
      if (mappedEventId === eventId)
        this.fastPathEventByCommand.delete(commandId);
    }
    for (const retry of this.retryTimers.values()) {
      for (const [mode, scheduled] of retry.modes) {
        if (scheduled.fastPathEventId === eventId) {
          retry.modes.set(mode, { dueAt: scheduled.dueAt });
        }
      }
    }
  }

  private terminateAllFastPathEvents(): void {
    const eventIds = new Set([
      ...this.fastPathMonotonicOrigins.keys(),
      ...this.fastPathEventByCommand.values(),
      ...this.fastPathPrelightExpectedValues.keys(),
      ...[...this.retryTimers.values()]
        .flatMap((retry) => [...retry.modes.values()])
        .map((retry) => retry.fastPathEventId)
        .filter((eventId): eventId is string => eventId !== undefined),
      ...(this.activePrelightFastPathEventId === undefined
        ? []
        : [this.activePrelightFastPathEventId]),
      ...(this.confirmedEmptyFastPathEventId === undefined
        ? []
        : [this.confirmedEmptyFastPathEventId]),
    ]);
    for (const eventId of eventIds) this.terminateFastPathEvent(eventId);
  }

  private scheduleContinuityExpiry(expiresAt: number): void {
    this.cancelContinuityTimer();
    const generation = this.continuityTimerGeneration;
    this.continuityTimer = this.clock.setTimeout(
      () => this.handleContinuityExpiry(generation, expiresAt),
      Math.max(0, expiresAt - this.clock.now()),
    );
  }

  private handleContinuityExpiry(generation: number, expiresAt: number): void {
    if (generation !== this.continuityTimerGeneration) return;
    this.continuityTimer = undefined;
    if (this.state.presence.continuityExpiresAt !== expiresAt) return;

    const remainingMs = expiresAt - this.clock.now();
    if (remainingMs > 0) {
      this.continuityTimer = this.clock.setTimeout(
        () => this.handleContinuityExpiry(generation, expiresAt),
        remainingMs,
      );
      return;
    }
    this.expireContinuity();
  }

  private cancelContinuityTimer(): void {
    this.continuityTimerGeneration += 1;
    if (this.continuityTimer !== undefined)
      this.clock.clearTimeout(this.continuityTimer);
    this.continuityTimer = undefined;
  }

  private requireDevice(target: string): DeviceRuntime {
    const device = this.state.lighting.devices[target];
    if (!device) throw new Error(`Unknown semantic lighting device: ${target}`);
    return device;
  }

  private hasExplicitAllLightsOffScene(): boolean {
    const scene = this.activeSceneDefinition;
    const targets = Object.keys(this.state.lighting.devices);
    return (
      scene !== undefined &&
      targets.length > 0 &&
      targets.every((target) => scene.lighting[target]?.power === false)
    );
  }

  private hasAnyLightOn(): boolean {
    return Object.entries(this.state.lighting.devices).some(
      ([target, device]) =>
        target !== this.windowLighting?.target &&
        device.observed.power === true,
    );
  }

  private addDiagnostic(
    kind: string,
    message: string,
    details: Record<string, unknown>,
  ): void {
    const record: Diagnostic = {
      id: this.nextDiagnosticId++,
      at: this.clock.now(),
      kind,
      message,
      details,
    };
    this.state.diagnostics.push(record);
    if (this.state.diagnostics.length > runtimeHistoryLimit)
      this.state.diagnostics.splice(
        0,
        this.state.diagnostics.length - runtimeHistoryLimit,
      );
  }

  private refreshMusicDecisions(): boolean {
    const volumePolicies = this.getMusicVolumePolicySnapshots();
    const playbackPolicies = this.getMusicPlaybackPolicySnapshots();
    const added: MusicDecision[] = [];
    for (const [target, volume] of Object.entries(volumePolicies)) {
      const playback = playbackPolicies[target]!;
      const contexts: Array<Omit<MusicDecision, 'at'>> = [
        {
          target,
          reason: { kind: 'volume', value: volume.activityReason },
          owner: volume.activeOwner,
          policyEnabled: volume.policyEnabled,
          manualExpiresAt: volume.manualHold?.expiresAt ?? null,
          resumeExpiresAt: null,
        },
        {
          target,
          reason: { kind: 'playback', value: playback.activityReason },
          owner: playback.manualPause ? 'manual' : 'none',
          // Playback has no enable toggle; volume enable never controls it.
          policyEnabled: true,
          manualExpiresAt: null,
          resumeExpiresAt: playback.resumeExpiresAt,
        },
      ];
      for (const context of contexts) {
        const key = `${target}:${context.reason.kind}`;
        const signature = JSON.stringify(context);
        if (this.lastMusicDecisionContexts.get(key) === signature) continue;
        this.lastMusicDecisionContexts.set(key, signature);
        added.push({ ...context, at: this.clock.now() });
      }
    }
    if (added.length === 0) return false;
    this.state.music.decisions = [
      ...(this.state.music.decisions ?? []),
      ...added,
    ].slice(-128);
    return true;
  }

  private publish(
    domains: Array<
      | 'presence'
      | 'session'
      | 'lighting'
      | 'switches'
      | 'music'
      | 'computer'
      | 'intent'
      | 'commands'
      | 'diagnostics'
      | 'timings'
    >,
  ): void {
    // Batched publications defer all bookkeeping to the flush, so a fast-path
    // dispatch loop reaches every adapter before any history/UI work runs.
    if (this.publicationBatchDepth > 0) {
      for (const domain of domains) this.pendingPublicationDomains.add(domain);
      return;
    }
    // A desktop observation changes nothing else, so no other bookkeeping runs.
    if (domains.length === 1 && domains[0] === 'computer') {
      this.publishUpdate(domains);
      return;
    }
    // Domains held back by a report window go out with this publication.
    for (const domain of this.pendingPublicationDomains)
      if (!domains.includes(domain)) domains.push(domain);
    this.pendingPublicationDomains.clear();
    // Decide from the originating domains, before lighting ownership adds intent.
    // Lighting-only publishes must not recompute music policies or history.
    const refreshMusic =
      domains.includes('music') ||
      domains.includes('presence') ||
      (domains.includes('intent') && !domains.includes('lighting'));
    // Property holds are views of existing ownership, never a second ledger.
    const activeHolds = [
      ...this.holds.snapshot(),
      ...Object.entries(this.state.lighting.devices).flatMap(
        ([target, device]) =>
          LightingProperties.flatMap((property) => {
            const owner = device.ownership[property];
            const value = device.effectiveDesired[property];
            return owner?.kind === 'override' && value !== undefined
              ? [
                  {
                    scope: 'lighting.property' as const,
                    target,
                    property,
                    intent: value,
                    provenance: {
                      actor: owner.actor,
                      source: owner.source,
                      reason: owner.reason,
                    },
                    createdAt: owner.createdAt,
                    resetPolicy: 'lighting_continuity' as const,
                  },
                ]
              : [];
          }),
      ),
    ];
    if (
      JSON.stringify(activeHolds) !== JSON.stringify(this.state.intent.holds)
    ) {
      this.state.intent.holds = activeHolds;
      if (!domains.includes('intent')) domains.push('intent');
    }
    const pendingLightingIds = new Set(
      this.ledger.records
        .filter((command) => command.status === 'pending')
        .map((command) => command.id),
    );
    for (const commandId of this.acceptedLightingCommandIds)
      if (!pendingLightingIds.has(commandId))
        this.acceptedLightingCommandIds.delete(commandId);
    for (const commandId of this.undeliveredLightingCommands.keys())
      if (!pendingLightingIds.has(commandId))
        this.undeliveredLightingCommands.delete(commandId);
    for (const [commandId, timer] of this.lightingFeedbackTimers) {
      if (!pendingLightingIds.has(commandId)) {
        this.clock.clearTimeout(timer);
        this.lightingFeedbackTimers.delete(commandId);
      }
    }
    if (this.ledger.pruneTerminalRecords() && !domains.includes('commands'))
      domains.push('commands');
    let remainingTerminalSwitches = runtimeHistoryLimit;
    const retainedSwitchCommands = [];
    for (let i = this.state.switches.commands.length - 1; i >= 0; i--) {
      const command = this.state.switches.commands[i];
      if (command) {
        if (command.status === 'pending') {
          retainedSwitchCommands.push(command);
        } else if (remainingTerminalSwitches > 0) {
          retainedSwitchCommands.push(command);
          remainingTerminalSwitches -= 1;
        }
      }
    }
    retainedSwitchCommands.reverse();
    if (retainedSwitchCommands.length !== this.state.switches.commands.length) {
      this.state.switches.commands = retainedSwitchCommands;
      if (!domains.includes('switches')) domains.push('switches');
    }
    if (this.state.timings.length > runtimeHistoryLimit) {
      const retired = this.state.timings.splice(
        0,
        this.state.timings.length - runtimeHistoryLimit,
      );
      for (const timing of retired) this.terminateFastPathEvent(timing.eventId);
      if (!domains.includes('timings')) domains.push('timings');
    }
    // Only the current revision can reconcile. Older async continuations are guarded.
    for (const revision of this.convergenceStartedAt.keys())
      if (revision !== this.state.lighting.sceneRevision)
        this.convergenceStartedAt.delete(revision);
    const currentRevisionPrefix = `${this.state.lighting.sceneRevision}:`;
    for (const key of this.targetConvergenceStartedAt.keys())
      if (!key.startsWith(currentRevisionPrefix))
        this.targetConvergenceStartedAt.delete(key);
    for (const revision of this.intentByRevision.keys())
      if (revision !== this.state.lighting.sceneRevision)
        this.intentByRevision.delete(revision);
    for (const revision of this.forceOffTargetsByRevision.keys())
      if (revision !== this.state.lighting.sceneRevision)
        this.forceOffTargetsByRevision.delete(revision);
    this.state.commands = this.ledger.records;
    if (
      refreshMusic &&
      this.refreshMusicDecisions() &&
      !domains.includes('music')
    )
      domains.push('music');
    this.publishUpdate(domains);
  }

  /** Start every fast-path transport before serializing history or notifying UI. */
  private batchPublications<T>(work: () => T): T {
    this.publicationBatchDepth += 1;
    try {
      return work();
    } finally {
      this.publicationBatchDepth -= 1;
      this.flushPublicationBatch();
    }
  }

  /**
   * Like `batchPublications`, for lamp reports: their publication goes out at
   * once unless the state was published less than
   * `reportPublicationIntervalMs` ago; then it waits for the interval to end
   * and carries every report that arrived meanwhile. Each publication clones
   * and validates the lighting, command and diagnostic history and wakes every
   * subscriber, which on the Pi costs more than a lamp's whole round trip.
   * Only the publication waits: the engine has already acted on the report.
   */
  private batchReportPublications<T>(work: () => T): T {
    this.publicationBatchDepth += 1;
    try {
      return work();
    } finally {
      this.publicationBatchDepth -= 1;
      this.flushReportPublications();
    }
  }

  private flushReportPublications(): void {
    if (
      this.publicationBatchDepth > 0 ||
      this.pendingPublicationDomains.size === 0
    )
      return;
    const wait =
      this.lastPublishedAt +
      this.reportPublicationIntervalMs -
      this.clock.monotonicNow();
    if (wait <= 0 || this.disposed) {
      this.flushPublicationBatch();
      return;
    }
    if (this.reportPublicationTimer !== undefined) return;
    this.reportPublicationTimer = this.clock.setTimeout(() => {
      this.reportPublicationTimer = undefined;
      if (!this.disposed) this.flushPublicationBatch();
    }, wait);
  }

  private flushPublicationBatch(): void {
    if (
      this.publicationBatchDepth === 0 &&
      this.pendingPublicationDomains.size > 0
    ) {
      const domains = [...this.pendingPublicationDomains];
      // A subscriber can synchronously publish again during the flush.
      this.pendingPublicationDomains.clear();
      this.publish(domains);
    }
  }

  private publishUpdate(domains: StateUpdate['domains']): void {
    this.lastPublishedAt = this.clock.monotonicNow();
    this.state.revision += 1;
    this.state.updatedAt = this.clock.now();
    const patch: StateUpdate['patch'] = {};
    for (const domain of domains) {
      Object.assign(patch, {
        [domain]: structuredClone(this.state[domain]),
      });
    }
    this.stream.publish({
      revision: this.state.revision,
      at: this.state.updatedAt,
      domains,
      patch,
    });
  }

  private scheduleRetry(
    revision: number,
    delayMs: number,
    fastPathEventId?: string,
    mode: LightingRetryMode = 'scene',
  ): void {
    const key = String(revision);
    const retry = this.retryTimers.get(key) ?? { modes: new Map() };
    const existingMode = retry.modes.get(mode);
    const dueAt = Math.min(
      existingMode?.dueAt ?? Number.POSITIVE_INFINITY,
      this.clock.now() + Math.max(0, delayMs),
    );
    const eventId =
      existingMode?.fastPathEventId &&
      this.fastPathMonotonicOrigins.has(existingMode.fastPathEventId)
        ? existingMode.fastPathEventId
        : fastPathEventId && this.fastPathMonotonicOrigins.has(fastPathEventId)
          ? fastPathEventId
          : undefined;
    retry.modes.set(mode, {
      dueAt,
      ...(eventId === undefined ? {} : { fastPathEventId: eventId }),
    });
    this.retryTimers.set(key, retry);
    this.armRetryTimer(revision, retry);
  }

  private armRetryTimer(revision: number, retry: ScheduledRetry): void {
    const key = String(revision);
    if (retry.modes.size === 0) {
      if (retry.handle !== undefined) this.clock.clearTimeout(retry.handle);
      if (this.retryTimers.get(key) === retry) this.retryTimers.delete(key);
      return;
    }
    const dueAt = Math.min(
      ...[...retry.modes.values()].map((scheduled) => scheduled.dueAt),
    );
    if (
      retry.handle !== undefined &&
      retry.armedAt !== undefined &&
      retry.armedAt <= dueAt
    )
      return;
    if (retry.handle !== undefined) this.clock.clearTimeout(retry.handle);
    retry.armedAt = dueAt;
    const handle = this.clock.setTimeout(
      () => {
        const current = this.retryTimers.get(key);
        if (!current || current !== retry || current.handle !== handle) return;
        delete current.handle;
        delete current.armedAt;
        const now = this.clock.now();
        const dueModes = [...current.modes].filter(
          ([, scheduled]) => scheduled.dueAt <= now,
        );
        for (const [mode] of dueModes) current.modes.delete(mode);
        this.armRetryTimer(revision, current);
        void (async () => {
          for (const [mode, scheduled] of dueModes) {
            const eventId = scheduled.fastPathEventId;
            await this.runScheduledLightingRetry(
              revision,
              mode,
              eventId && this.fastPathMonotonicOrigins.has(eventId)
                ? eventId
                : undefined,
            );
          }
        })();
      },
      Math.max(0, dueAt - this.clock.now()),
    );
    retry.handle = handle;
  }

  private clearRetryTimer(revision: number): void {
    const key = String(revision);
    const retry = this.retryTimers.get(key);
    if (retry?.handle !== undefined) this.clock.clearTimeout(retry.handle);
    this.retryTimers.delete(key);
  }

  private cancelRetryTimers(): void {
    for (const retry of this.retryTimers.values())
      if (retry.handle !== undefined) this.clock.clearTimeout(retry.handle);
    this.retryTimers.clear();
  }

  private lightingDeliveryKey(revision: number, target: string): string {
    return `${revision}:${target}`;
  }

  private scheduleLightingEnforcement(): void {
    if (this.disposed || this.enforcedLightingTargets.size === 0) return;
    this.lightingEnforcementTimer = this.clock.setTimeout(() => {
      this.lightingEnforcementTimer = undefined;
      this.scheduleLightingEnforcement();
      // A season can start, end or need a retry, and quiet hours can begin,
      // without any sun or room event.
      if (
        (this.windowLighting?.seasonal || this.windowLighting?.quiet) &&
        !this.prelightActive
      )
        void this.reconcileWindowLighting();
      void this.enforceLighting();
    }, lightingEnforcementIntervalMs);
  }

  /** Start another bounded attempt for opted-in lights without changing intent. */
  private async enforceLighting(): Promise<void> {
    if (this.disposed || this.prelightActive || this.prelightFinishPromise)
      return;
    this.applyWindowLightingPolicy();
    const revision = this.state.lighting.sceneRevision;
    const sceneTargets = new Set<string>();
    const dispatches: Promise<void>[] = [];
    for (const target of this.enforcedLightingTargets) {
      const device = this.requireDevice(target);
      const emptyOff =
        this.shouldRemainPhysicallyEmpty() &&
        !this.targetIntentCanRunWhileEmpty(revision, target);
      if (!emptyOff && !this.canReconcileLightingTarget(target)) continue;
      const desired = emptyOff ? { power: false } : device.effectiveDesired;
      const mismatch = LightingProperties.some((property) => {
        if (desired.power === false && property !== 'power') return false;
        const value = desired[property];
        return (
          value !== undefined &&
          !lightingFeedbackMatches(property, value, device.observed[property])
        );
      });
      if (!mismatch) continue;
      // Never overlap a transport call or interrupt a still-active retry batch.
      const pending = this.ledger.records.filter(
        (command) => command.target === target && command.status === 'pending',
      );
      if (
        this.hasEnforcedLightingTransport(target) ||
        (device.availability !== 'degraded' &&
          pending.some(
            (command) =>
              this.clock.now() - command.issuedAt < this.convergenceTimeoutMs,
          ))
      )
        continue;
      this.ledger.supersedePending(
        'Starting periodic lighting enforcement',
        target,
      );
      this.startConvergenceAttempt(revision, target);
      if (emptyOff)
        dispatches.push(
          this.dispatch(
            target,
            { power: false },
            revision,
            'presence',
            'Confirmed empty: periodic physical off enforcement',
            systemActor,
            undefined,
            undefined,
            'confirmed_empty_off',
          ),
        );
      else sceneTargets.add(target);
    }
    if (sceneTargets.size > 0)
      dispatches.push(
        this.reconcileScene(revision, undefined, new Set(), {
          onlyTargets: sceneTargets,
        }),
      );
    await Promise.all(dispatches);
  }

  private sceneIntentCanRunWhileEmpty(
    revision: number,
    target?: string,
  ): boolean {
    const intent = this.intentByRevision.get(revision);
    return (
      intent?.allowWhileEmpty === true &&
      (target === undefined ||
        intent.lightingTargets === undefined ||
        intent.lightingTargets.has(target))
    );
  }

  private targetIntentCanRunWhileEmpty(
    revision: number,
    target: string,
  ): boolean {
    return (
      this.windowCanRunWhileEmpty(target) ||
      this.sceneIntentCanRunWhileEmpty(revision, target) ||
      this.manualLightingWhileEmpty.has(target)
    );
  }

  private shouldRemainPhysicallyEmpty(): boolean {
    return (
      this.state.presence.state === 'confirmed_empty' ||
      (this.state.presence.state === 'unknown' &&
        this.lastConfirmedPresence === 'confirmed_empty')
    );
  }

  private clearLightingDeliveryAttempts(target?: string): void {
    if (target === undefined) {
      this.lightingDeliveryAttempts.clear();
      this.exhaustedLightingDeliveryKeys.clear();
      // A room-wide attempt is fresh; a per-light recovery keeps the limit.
      this.undeliveredRecoveryKeys.clear();
      return;
    }
    for (const key of this.lightingDeliveryAttempts.keys()) {
      if (key.endsWith(`:${target}`)) this.lightingDeliveryAttempts.delete(key);
    }
    for (const key of this.exhaustedLightingDeliveryKeys) {
      if (key.endsWith(`:${target}`))
        this.exhaustedLightingDeliveryKeys.delete(key);
    }
  }

  /**
   * True when the latest command for the light could not be confirmed as
   * delivered and the report shows every property that command would change
   * still at its value from before the command: the light never moved, so
   * the report is not partial feedback. Granted once per delivery key until
   * feedback confirms a command for the light.
   */
  private reportsUnchangedAfterUndelivered(
    observation: LightingObservation,
  ): boolean {
    const commandId = this.latestCommandId(observation.target);
    if (commandId === undefined) return false;
    const undelivered = this.undeliveredLightingCommands.get(commandId);
    if (
      !undelivered ||
      this.undeliveredRecoveryKeys.has(undelivered.deliveryKey)
    )
      return false;
    const command = this.ledger.records.find(
      (record) => record.id === commandId,
    );
    if (!command || command.status !== 'pending') return false;
    let reportedUnchanged = false;
    for (const property of LightingProperties) {
      const desired = command.desired[property];
      const reported = observation.values[property];
      const before = undelivered.observedBefore[property];
      if (desired === undefined || reported === undefined) continue;
      if (
        before !== undefined &&
        lightingFeedbackMatches(property, desired, before)
      )
        continue;
      if (before === undefined) return false;
      if (!lightingFeedbackMatches(property, before, reported)) {
        // The light has moved since this command, by the command itself or by
        // someone's hand: a later return to the old value is not "unchanged".
        this.undeliveredLightingCommands.delete(commandId);
        return false;
      }
      reportedUnchanged = true;
    }
    return reportedUnchanged;
  }

  private markLightingDeliveryExhausted(
    key: string,
    target: string,
    attempts: number,
  ): void {
    if (this.exhaustedLightingDeliveryKeys.has(key)) return;
    this.exhaustedLightingDeliveryKeys.add(key);
    const device = this.state.lighting.devices[target];
    if (device) device.availability = 'degraded';
    this.addDiagnostic(
      'command.retry_limit',
      this.enforcedLightingTargets.has(target)
        ? `Paused retries for ${target} after ${attempts} attempts; periodic enforcement remains active`
        : `Stopped retrying ${target} after ${attempts} absolute-state delivery attempts without confirmation`,
      { target, attempts, attemptLimit: maxLightingDeliveryAttempts },
    );
  }

  private canReconcileLightingTarget(target: string): boolean {
    const guard = this.lightingExecutionGuards.get(target);
    if (guard && !guard()) return false;
    const device = this.requireDevice(target);
    if (device.externalControl) return false;
    // OFF never needs permission to activate a remembered scene.
    if (device.effectiveDesired.power === false) return true;
    if (this.holds.blocks('lighting.activation', target)) return false;
    if (
      this.restoredIntentAwaitingOccupancy &&
      !this.explicitPowerWhileAwaitingOccupancy.has(target) &&
      !this.windowCanRunWhileEmpty(target)
    )
      return false;
    if (target === this.windowLighting?.target) return true;
    const powerOwner = device.ownership.power;
    const explicitPower =
      powerOwner?.kind === 'override' && isHumanActor(powerOwner.actor);
    return (
      this.state.presence.home.state !== 'away' ||
      this.intentByRevision.get(this.state.lighting.sceneRevision)?.source !==
        'presence' ||
      explicitPower
    );
  }

  private hasEnforcedLightingTransport(target: string): boolean {
    return (
      this.enforcedLightingTargets.has(target) &&
      [...this.lightingTransportsInFlight.values()].includes(target)
    );
  }

  private hasRetryableLightingMismatch(revision: number): boolean {
    if (
      revision !== this.state.lighting.sceneRevision ||
      (this.shouldRemainPhysicallyEmpty() &&
        !this.sceneIntentCanRunWhileEmpty(revision) &&
        !this.windowCanRunWhileEmpty() &&
        this.manualLightingWhileEmpty.size === 0)
    )
      return false;
    for (const [target, device] of Object.entries(
      this.state.lighting.devices,
    )) {
      if (!this.canReconcileLightingTarget(target)) continue;
      if (this.hasEnforcedLightingTransport(target)) continue;
      if (
        this.shouldRemainPhysicallyEmpty() &&
        !this.targetIntentCanRunWhileEmpty(revision, target)
      )
        continue;
      const hasMismatch = LightingProperties.some((property) => {
        if (device.effectiveDesired.power === false && property !== 'power')
          return false;
        const desired = device.effectiveDesired[property];
        return (
          desired !== undefined &&
          !lightingFeedbackMatches(property, desired, device.observed[property])
        );
      });
      if (
        !hasMismatch ||
        device.availability === 'unavailable' ||
        device.availability === 'degraded'
      )
        continue;
      const key = this.lightingDeliveryKey(revision, target);
      const attempts = this.lightingDeliveryAttempts.get(key) ?? 0;
      if (attempts < maxLightingDeliveryAttempts) return true;
      this.markLightingDeliveryExhausted(key, target, attempts);
    }
    return false;
  }

  private minimumRemainingConvergenceMs(
    revision: number,
    fallbackStartedAt: number,
  ): number {
    const remaining = Object.entries(this.state.lighting.devices)
      .filter(([target, device]) => {
        const key = this.lightingDeliveryKey(revision, target);
        return (
          this.canReconcileLightingTarget(target) &&
          !this.hasEnforcedLightingTransport(target) &&
          (!this.shouldRemainPhysicallyEmpty() ||
            this.targetIntentCanRunWhileEmpty(revision, target)) &&
          (this.lightingDeliveryAttempts.get(key) ?? 0) <
            maxLightingDeliveryAttempts &&
          device.availability !== 'degraded' &&
          LightingProperties.some((property) => {
            if (device.effectiveDesired.power === false && property !== 'power')
              return false;
            const desired = device.effectiveDesired[property];
            return (
              desired !== undefined &&
              !lightingFeedbackMatches(
                property,
                desired,
                device.observed[property],
              )
            );
          })
        );
      })
      .map(([target]) => {
        const startedAt =
          this.targetConvergenceStartedAt.get(
            this.lightingDeliveryKey(revision, target),
          ) ?? fallbackStartedAt;
        return this.convergenceTimeoutMs - (this.clock.now() - startedAt);
      });
    return Math.max(0, remaining.length ? Math.min(...remaining) : 0);
  }

  private hasUnavailableLightingMismatch(revision: number): boolean {
    if (
      revision !== this.state.lighting.sceneRevision ||
      (this.shouldRemainPhysicallyEmpty() &&
        !this.sceneIntentCanRunWhileEmpty(revision) &&
        !this.windowCanRunWhileEmpty() &&
        this.manualLightingWhileEmpty.size === 0)
    )
      return false;
    for (const [target, device] of Object.entries(
      this.state.lighting.devices,
    )) {
      if (!this.canReconcileLightingTarget(target)) continue;
      if (this.hasEnforcedLightingTransport(target)) continue;
      if (
        this.shouldRemainPhysicallyEmpty() &&
        !this.targetIntentCanRunWhileEmpty(revision, target)
      )
        continue;
      if (device.availability !== 'unavailable') continue;
      const hasMismatch = LightingProperties.some((property) => {
        if (device.effectiveDesired.power === false && property !== 'power')
          return false;
        const desired = device.effectiveDesired[property];
        return (
          desired !== undefined &&
          !lightingFeedbackMatches(property, desired, device.observed[property])
        );
      });
      if (!hasMismatch) continue;
      const key = this.lightingDeliveryKey(revision, target);
      const attempts = this.lightingDeliveryAttempts.get(key) ?? 0;
      if (attempts < maxLightingDeliveryAttempts) return true;
      this.markLightingDeliveryExhausted(key, target, attempts);
    }
    return false;
  }

  private isCurrentLightingDeliveryIntent(
    command: {
      id: string;
      target: string;
      revision: number;
      desired: LightingValues;
    },
    retryMode: LightingRetryMode,
    executionGuard?: ExecutionGuard,
  ): boolean {
    if (
      (executionGuard && !executionGuard()) ||
      command.revision !== this.state.lighting.sceneRevision ||
      this.ledger.latestCommandId(command.target) !== command.id
    )
      return false;
    const device = this.state.lighting.devices[command.target];
    if (!device) return false;
    if (retryMode === 'confirmed_empty_off')
      return (
        this.shouldRemainPhysicallyEmpty() &&
        !this.windowCanRunWhileEmpty(command.target) &&
        command.desired.power === false &&
        device.observed.power !== false
      );
    if (
      this.shouldRemainPhysicallyEmpty() &&
      !this.targetIntentCanRunWhileEmpty(command.revision, command.target)
    )
      return false;
    if (!this.canReconcileLightingTarget(command.target)) return false;
    const stillDesired = LightingProperties.every((property) => {
      const value = command.desired[property];
      return (
        value === undefined ||
        lightingIntentMatches(
          property,
          device.effectiveDesired[property],
          value,
        )
      );
    });
    if (!stillDesired) return false;
    return LightingProperties.some((property) => {
      const value = command.desired[property];
      return (
        value !== undefined &&
        !lightingFeedbackMatches(property, value, device.observed[property])
      );
    });
  }

  private async runScheduledLightingRetry(
    revision: number,
    mode: LightingRetryMode,
    eventId?: string,
  ): Promise<void> {
    if (revision !== this.state.lighting.sceneRevision) return;
    if (mode === 'scene') {
      if (
        this.shouldRemainPhysicallyEmpty() &&
        !this.sceneIntentCanRunWhileEmpty(revision) &&
        !this.windowCanRunWhileEmpty() &&
        this.manualLightingWhileEmpty.size === 0
      )
        return;
      await this.reconcileScene(revision, eventId);
      return;
    }
    if (!this.shouldRemainPhysicallyEmpty()) return;
    const dispatches: Promise<void>[] = [];
    for (const [target, device] of Object.entries(
      this.state.lighting.devices,
    )) {
      if (
        device.observed.power === false ||
        this.targetIntentCanRunWhileEmpty(revision, target) ||
        this.hasEnforcedLightingTransport(target) ||
        // An active prelight owns its lamps until handoff or restore; an
        // older empty-room retry must not switch them off mid-approach.
        (this.prelightActive && this.prelightAppliedValues.has(target)) ||
        (device.availability === 'unavailable' &&
          mode !== 'confirmed_empty_off')
      )
        continue;
      const key = this.lightingDeliveryKey(revision, target);
      const attempts = this.lightingDeliveryAttempts.get(key) ?? 0;
      if (attempts >= maxLightingDeliveryAttempts) {
        this.markLightingDeliveryExhausted(key, target, attempts);
        continue;
      }
      dispatches.push(
        this.dispatch(
          target,
          { power: false },
          revision,
          'presence',
          'Confirmed empty: retry physical off after uncertain delivery',
          systemActor,
          undefined,
          eventId,
          'confirmed_empty_off',
        ),
      );
    }
    if (dispatches.length > 0) await Promise.all(dispatches);
    this.publish(['commands', 'lighting', 'diagnostics']);
  }
}
