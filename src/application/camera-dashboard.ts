import { randomUUID } from 'node:crypto';
import type { Clock, TimerHandle } from '../core/clock.js';
import {
  CameraDashboardConfigSchema,
  CameraError,
  CameraSettingsSchema,
  type CameraActiveView,
  type CameraDashboardConfig,
  type CameraDashboardSnapshot,
  type CameraSettings,
  type CameraViewer,
  type CameraTrigger,
} from '../core/cameras.js';
import type { CameraSettingsStore } from '../runtime/camera-settings-store.js';

const viewers: CameraViewer[] = ['bed', 'desk', 'web'];
const cooldownMs = 60_000;
/** A camera grid stays open this long without being renewed. */
export const GRID_LEASE_MS = 45_000;
const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const known = (state: unknown): state is string =>
  typeof state === 'string' && state !== 'unknown' && state !== 'unavailable';

/** Presentation intent only: HA events are observed passively; no device commands. */
export class CameraDashboardService {
  private readonly config: CameraDashboardConfig;
  private connected = false;
  private disposed = false;
  private readonly available = new Set<string>();
  private readonly baselines = new Map<string, string>();
  private readonly observedAt = new Map<string, number>();
  private readonly stateSince = new Map<string, number>();
  private readonly active = new Map<CameraViewer, CameraActiveView>();
  private readonly timers = new Map<CameraViewer, TimerHandle>();
  private readonly lifetimes = new Map<
    CameraViewer,
    {
      minimumDeadline: number;
      maximumDeadline: number;
      minimumExpiresAt: number;
      maximumExpiresAt: number;
      extended: boolean;
    }
  >();
  private readonly blockedUntil = new Map<CameraViewer, number>();
  /** Per viewer, when a camera grid's lease ends (monotonic clock). */
  private readonly gridUntil = new Map<CameraViewer, number>();
  private readonly seen = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;

  constructor(
    config: CameraDashboardConfig,
    private readonly store: CameraSettingsStore,
    private readonly clock: Clock,
  ) {
    this.config = CameraDashboardConfigSchema.parse(config);
    this.unsubscribe = store.subscribe(() => {
      // An opt-out or target change takes effect before the new state is published.
      this.clearViews();
      this.notify();
    });
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  snapshot(viewer: CameraViewer): CameraDashboardSnapshot {
    const document = this.store.snapshot();
    const settings = this.settings();
    return {
      generation: document.generation,
      settings,
      definitions: this.config.cameras.map((camera) => ({
        id: camera.id,
        name: camera.name,
        enabled: settings.cameras[camera.id] === true,
        available: this.connected && this.available.has(camera.id),
      })),
      triggers: this.config.triggers.map((trigger) => ({
        id: trigger.id,
        name: trigger.name,
        cameraId: trigger.cameraId,
        kind: trigger.kind,
        enabled: settings.triggers[trigger.id] === true,
      })),
      active: structuredClone(this.active.get(viewer) ?? null),
    };
  }
  show(viewer: CameraViewer, cameraId: string): CameraDashboardSnapshot {
    const camera = this.config.cameras.find((item) => item.id === cameraId);
    if (!camera) throw new CameraError(404, 'camera_not_found');
    if (this.disposed || !this.allowed(viewer, cameraId))
      throw new CameraError(409, 'camera_unavailable_or_disabled');
    this.activate(viewer, cameraId, 'Manuell visning', true);
    this.notify();
    return this.snapshot(viewer);
  }
  /**
   * Opens or renews a viewer's camera grid: every camera the viewer may see,
   * all at once, for as long as the lease is renewed. A grid is a standing
   * view of the allowed cameras (not of one), so it has its own lease that
   * lapses by itself when the screen stops renewing it, and ends when
   * settings change or Home Assistant disconnects, like any other view.
   */
  openGrid(viewer: CameraViewer): {
    cameras: { id: string; name: string }[];
    expiresAt: number;
  } {
    const cameras = this.gridCameras(viewer);
    if (this.disposed || !this.canGrid(viewer))
      throw new CameraError(409, 'camera_unavailable_or_disabled');
    this.gridUntil.set(viewer, this.clock.monotonicNow() + GRID_LEASE_MS);
    return { cameras, expiresAt: this.clock.now() + GRID_LEASE_MS };
  }
  closeGrid(viewer: CameraViewer): void {
    this.gridUntil.delete(viewer);
  }
  /** Whether a viewer's open grid may read this camera right now. */
  gridAllows(viewer: CameraViewer, cameraId: string): boolean {
    return (
      !this.disposed &&
      this.hasGridLease(viewer) &&
      this.allowed(viewer, cameraId)
    );
  }
  /** Cameras with an open grid lease on any screen (for cache upkeep). */
  gridCameraIds(): Set<string> {
    const ids = new Set<string>();
    for (const viewer of viewers)
      if (this.hasGridLease(viewer))
        for (const camera of this.gridCameras(viewer)) ids.add(camera.id);
    return ids;
  }
  private hasGridLease(viewer: CameraViewer): boolean {
    const until = this.gridUntil.get(viewer);
    return until !== undefined && this.clock.monotonicNow() < until;
  }
  private canGrid(viewer: CameraViewer): boolean {
    const settings = this.settings();
    return (
      this.connected && settings.enabled && settings.viewers.includes(viewer)
    );
  }
  private gridCameras(viewer: CameraViewer): { id: string; name: string }[] {
    return this.config.cameras
      .filter((camera) => this.allowed(viewer, camera.id))
      .map((camera) => ({ id: camera.id, name: camera.name }));
  }
  dismiss(viewer: CameraViewer): CameraDashboardSnapshot {
    this.clearView(viewer);
    this.blockedUntil.set(viewer, this.clock.monotonicNow() + cooldownMs);
    this.notify();
    return this.snapshot(viewer);
  }
  async updateSettings(
    input: unknown,
    expectedGeneration: string,
  ): Promise<CameraDashboardSnapshot> {
    const settings = CameraSettingsSchema.parse(input);
    if (
      Object.keys(settings.cameras).some(
        (id) => !this.config.cameras.some((camera) => camera.id === id),
      ) ||
      Object.keys(settings.triggers).some(
        (id) => !this.config.triggers.some((trigger) => trigger.id === id),
      )
    )
      throw new CameraError(400, 'unknown_camera_configuration');
    await this.store.save(settings, expectedGeneration);
    return this.snapshot('web');
  }
  setConnected(connected: boolean): void {
    if (this.disposed || this.connected === connected) return;
    this.connected = connected;
    this.available.clear();
    this.baselines.clear();
    this.observedAt.clear();
    this.stateSince.clear();
    this.seen.clear();
    this.clearViews();
    this.notify();
  }
  seedStates(states: unknown[]): void {
    if (!this.connected || this.disposed) return;
    this.baselines.clear();
    this.observedAt.clear();
    this.stateSince.clear();
    this.available.clear();
    for (const raw of states) {
      const state = object(raw);
      if (state && typeof state['entity_id'] === 'string')
        this.observeState(state['entity_id'], state['state'], this.clock.now());
    }
    for (const [viewer, view] of this.active)
      if (!this.available.has(view.cameraId)) this.clearView(viewer);
    this.refreshViews();
    this.notify();
  }
  acceptEvent(raw: unknown): void {
    if (!this.connected || this.disposed) return;
    const event = object(raw);
    const data = object(event?.['data']);
    if (!event || !data || typeof event['time_fired'] !== 'string') return;
    const time = Date.parse(event['time_fired']);
    if (
      !Number.isFinite(time) ||
      this.clock.now() - time > 10_000 ||
      time - this.clock.now() > 5_000
    )
      return;
    const type = event['event_type'];
    const entityId = data['entity_id'];
    const oldState = object(data['old_state']);
    const newState = object(data['new_state']);
    const previous =
      typeof entityId === 'string' ? this.baselines.get(entityId) : undefined;
    if (type === 'state_changed' && typeof entityId === 'string') {
      if (time < (this.observedAt.get(entityId) ?? -Infinity)) return;
      // Several cameras may share one entity; they all follow its state.
      const aliases = this.config.cameras.filter(
        (item) => item.entityId === entityId,
      );
      const wasAvailable = aliases.map((item) => this.available.has(item.id));
      // Resolve an overdue boundary with the state accepted before this event.
      // Event-loop delay must not make OFF-after-minimum revoke an earned cap.
      const boundaryChanged = this.refreshViews();
      this.observeState(entityId, newState?.['state'], time);
      for (const [viewer, view] of this.active)
        if (!this.available.has(view.cameraId)) this.clearView(viewer);
      const durationChanged =
        this.config.triggers.some(
          (trigger) =>
            trigger.kind === 'state' && trigger.entityId === entityId,
        ) && this.refreshViews();
      if (
        boundaryChanged ||
        durationChanged ||
        aliases.some(
          (item, index) => wasAvailable[index] !== this.available.has(item.id),
        )
      )
        this.notify();
    }
    const settings = this.settings();
    if (!settings.enabled || !settings.automaticEnabled) return;
    for (const trigger of this.config.triggers) {
      if (!settings.triggers[trigger.id]) continue;
      let matches = false;
      if (trigger.kind === 'state') {
        matches =
          type === 'state_changed' &&
          entityId === trigger.entityId &&
          previous === trigger.from &&
          oldState?.['state'] === trigger.from &&
          newState?.['state'] === trigger.to;
      } else if (trigger.kind === 'automation') {
        matches =
          type === 'automation_triggered' && entityId === trigger.entityId;
      } else {
        matches = type === 'call_service' && this.matchesService(trigger, data);
      }
      if (!matches) continue;
      const context = object(event['context']);
      const contextId =
        typeof context?.['id'] === 'string' ? context['id'].slice(0, 128) : '';
      const key = `${trigger.id}:${event['time_fired']}:${contextId}`;
      const now = this.clock.monotonicNow();
      for (const [seenKey, at] of this.seen)
        if (now - at > cooldownMs) this.seen.delete(seenKey);
      if (this.seen.has(key)) continue;
      this.seen.set(key, now);
      if (this.seen.size > 256)
        this.seen.delete(this.seen.keys().next().value!);
      let changed = false;
      for (const viewer of viewers) {
        if (
          !this.allowed(viewer, trigger.cameraId) ||
          this.active.has(viewer) ||
          now < (this.blockedUntil.get(viewer) ?? 0)
        )
          continue;
        this.activate(viewer, trigger.cameraId, trigger.name, false);
        this.blockedUntil.set(viewer, now + cooldownMs);
        changed = true;
      }
      if (changed) this.notify();
    }
  }
  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.clearViews();
    this.listeners.clear();
  }
  private settings(): CameraSettings {
    const saved = this.store.snapshot().settings;
    // Removed definitions cannot reappear in the public snapshot or gain permission.
    return {
      ...saved,
      cameras: Object.fromEntries(
        this.config.cameras.map((camera) => [
          camera.id,
          saved.cameras[camera.id] === true,
        ]),
      ),
      triggers: Object.fromEntries(
        this.config.triggers.map((trigger) => [
          trigger.id,
          saved.triggers[trigger.id] === true,
        ]),
      ),
    };
  }
  private allowed(viewer: CameraViewer, cameraId: string): boolean {
    const settings = this.settings();
    return (
      this.connected &&
      settings.enabled &&
      settings.viewers.includes(viewer) &&
      settings.cameras[cameraId] === true &&
      this.available.has(cameraId)
    );
  }
  private observeState(entityId: string, value: unknown, time: number): void {
    if (
      !this.config.cameras.some((camera) => camera.entityId === entityId) &&
      !this.config.triggers.some(
        (trigger) => trigger.kind === 'state' && trigger.entityId === entityId,
      )
    )
      return;
    this.observedAt.set(entityId, time);
    if (known(value)) {
      if (this.baselines.get(entityId) !== value)
        this.stateSince.set(entityId, this.clock.monotonicNow());
      this.baselines.set(entityId, value);
    } else {
      this.baselines.delete(entityId);
      this.stateSince.delete(entityId);
    }
    for (const camera of this.config.cameras) {
      if (camera.entityId !== entityId) continue;
      if (known(value)) this.available.add(camera.id);
      else this.available.delete(camera.id);
    }
  }
  private matchesService(
    trigger: Extract<CameraTrigger, { kind: 'service' }>,
    data: Record<string, unknown>,
  ): boolean {
    const service = object(data['service_data']);
    const target = object(data['target']);
    const ids = service?.['entity_id'] ?? target?.['entity_id'];
    return (
      data['domain'] === trigger.domain &&
      data['service'] === trigger.service &&
      service?.['media_content_id'] === trigger.mediaContentId &&
      (ids === trigger.entityId ||
        (Array.isArray(ids) && ids.includes(trigger.entityId)))
    );
  }
  private activate(
    viewer: CameraViewer,
    cameraId: string,
    reason: string,
    manual: boolean,
  ): void {
    this.clearView(viewer);
    const camera = this.config.cameras.find((item) => item.id === cameraId)!;
    const durationMs = this.settings().durationSeconds * 1000;
    const view = {
      id: randomUUID(),
      cameraId,
      name: camera.name,
      reason,
      expiresAt: this.clock.now() + durationMs,
      manual,
    };
    this.active.set(viewer, view);
    const now = this.clock.monotonicNow();
    this.lifetimes.set(viewer, {
      minimumDeadline: now + durationMs,
      maximumDeadline: now + durationMs * 2,
      minimumExpiresAt: view.expiresAt,
      maximumExpiresAt: view.expiresAt + durationMs,
      extended: false,
    });
    this.refreshView(viewer);
  }
  private hasActivity(cameraId: string, at = Infinity): boolean {
    const settings = this.settings();
    // Only explicit enabled state-trigger mappings participate. Never discover a
    // generic motion sensor, or substitute it for a missing object detector.
    return (
      this.connected &&
      this.config.triggers.some(
        (trigger) =>
          trigger.kind === 'state' &&
          trigger.cameraId === cameraId &&
          settings.triggers[trigger.id] === true &&
          this.baselines.get(trigger.entityId) === trigger.to &&
          (this.stateSince.get(trigger.entityId) ?? Infinity) <= at,
      )
    );
  }
  private refreshViews(): boolean {
    let changed = false;
    for (const viewer of [...this.active.keys()])
      changed = this.refreshView(viewer) || changed;
    return changed;
  }
  private refreshView(viewer: CameraViewer): boolean {
    const view = this.active.get(viewer);
    const lifetime = this.lifetimes.get(viewer);
    if (!view || !lifetime) return false;
    const now = this.clock.monotonicNow();
    const activity = this.hasActivity(
      view.cameraId,
      now >= lifetime.minimumDeadline ? lifetime.minimumDeadline : Infinity,
    );
    if (
      now >= lifetime.maximumDeadline ||
      (now >= lifetime.minimumDeadline && !lifetime.extended && !activity)
    ) {
      this.clearView(viewer);
      return true;
    }
    // At the minimum boundary, current activity earns one fixed extension. A
    // later detector OFF cannot make the view disappear midway through it.
    if (now >= lifetime.minimumDeadline && activity) lifetime.extended = true;
    const expiresAt =
      lifetime.extended || activity
        ? lifetime.maximumExpiresAt
        : lifetime.minimumExpiresAt;
    const changed = view.expiresAt !== expiresAt;
    view.expiresAt = expiresAt;
    const deadline = lifetime.extended
      ? lifetime.maximumDeadline
      : lifetime.minimumDeadline;
    const timer = this.timers.get(viewer);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.timers.set(
      viewer,
      this.clock.setTimeout(
        () => {
          if (this.active.get(viewer)?.id !== view.id) return;
          if (this.refreshView(viewer)) this.notify();
        },
        Math.max(0, deadline - now),
      ),
    );
    return changed;
  }
  private clearView(viewer: CameraViewer): void {
    const timer = this.timers.get(viewer);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.timers.delete(viewer);
    this.active.delete(viewer);
    this.lifetimes.delete(viewer);
  }
  private clearViews(): void {
    for (const viewer of viewers) this.clearView(viewer);
    this.gridUntil.clear();
  }
  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* A subscriber cannot interrupt privacy controls. */
      }
    }
  }
}
