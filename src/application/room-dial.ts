import type { Clock, TimerHandle } from '../core/clock.js';
import type { Lamp15DialGesture } from '../core/lamp15.js';
import type { RoomState } from '../core/schemas.js';
import type { CapabilityInvocation } from './capabilities.js';

/** The `lamp15.dial` settings (see docs/LIGHTING.md). */
export type RoomDialConfig = {
  /** Brightness change per click, in percentage points. */
  brightnessStep: number;
  /** Scene a press turns a dark room on with. */
  pressScene: string;
  /** Scene a long press selects. */
  longPressScene: string;
};

/** The capability calls the dial makes, as the Hub and the panel make them. */
export interface RoomDialCapabilities {
  invoke(
    name: 'lighting.activateScene' | 'lighting.set',
    input: unknown,
    invocation: CapabilityInvocation,
  ): Promise<unknown>;
}

export type RoomDialOptions = {
  clock: Clock;
  config: RoomDialConfig;
  capabilities: RoomDialCapabilities;
  /** The room's lighting state now. */
  lighting: () => RoomState['lighting'];
  /** The scenes there are now, in any order. */
  scenes: () => ReadonlyArray<{ id: string; name: string }>;
  /** Lights the dial leaves alone (the outward-facing window light). */
  excludedTargets?: () => readonly string[];
  log?: (message: string) => void;
};

/**
 * A dial event as the lamp15 controller hands it on. `step` is the signed
 * detent count of a turn (±1, ±2 or ±3 on a fast turn); absent counts as one.
 */
export type RoomDialEvent = { gesture: Lamp15DialGesture; step?: number };

/** Clicks within this window become one adjustment. */
export const ROOM_DIAL_COALESCE_MS = 150;
/** The most detents one event counts for. */
export const ROOM_DIAL_MAX_DETENTS = 5;
/**
 * A brightness the dial set this recently is the base for the next click,
 * since the lamp's feedback may not have arrived yet.
 */
const recentMs = 2_000;
const OFF_SCENES = new Set(['scene.all_off', 'scene.sleep']);
/** The Hub's neutral scene order (src/ui/display.js `getSceneList`). */
const HUB_SCENE_ORDER = [
  'scene.all_off',
  'scene.soft_light',
  'scene.everyday_light',
  'scene.movie_light',
  'scene.focus_light',
  'scene.music',
  'scene.dynamic',
];

const invocation: CapabilityInvocation = {
  actor: { type: 'physical_remote', id: 'lamp15-dial' },
  source: 'lugn.dial',
};

/**
 * The scenes a press-and-turn steps through: the Hub's order without the off
 * scenes (a press turns the room off); other scenes follow by Swedish name.
 */
export function dialSceneOrder(
  scenes: ReadonlyArray<{ id: string; name: string }>,
): string[] {
  const rank = (id: string) => {
    const index = HUB_SCENE_ORDER.indexOf(id);
    return index < 0 ? HUB_SCENE_ORDER.length : index;
  };
  return [...new Map(scenes.map((scene) => [scene.id, scene])).values()]
    .filter((scene) => !OFF_SCENES.has(scene.id))
    .sort(
      (a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, 'sv'),
    )
    .map((scene) => scene.id);
}

/**
 * The lamp15 bar's wireless dial as a whole-room control. Every action goes
 * through the capability layer as a physical remote (`lugn.dial`), so it is
 * a human action with the same override and hold rules as a Hub tap:
 *
 * - turn: brightness of every light that is on, `brightnessStep` per detent
 *   (an event's `step`, at most `ROOM_DIAL_MAX_DETENTS`; `lighting.set` per
 *   light, clamped 1-100: the dial never switches a light on or off);
 * - press: Helt släckt when any light is on, else `pressScene`;
 * - long press: `longPressScene` (Dynamisk), which takes every light back;
 * - press and turn: the next or previous scene in the Hub's order, one per
 *   event however fast the turn.
 *
 * Clicks within `ROOM_DIAL_COALESCE_MS` become one adjustment; scene
 * selections run one at a time, in order.
 */
export class RoomDialService {
  private brightnessClicks = 0;
  private sceneClicks = 0;
  private timer: TimerHandle | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly recent = new Map<
    string,
    { brightness: number; at: number }
  >();
  private disposed = false;

  constructor(private readonly options: RoomDialOptions) {}

  handle(event: RoomDialEvent): void {
    if (this.disposed) return;
    switch (event.gesture) {
      case 'right':
      case 'left':
        this.brightnessClicks +=
          (event.gesture === 'right' ? 1 : -1) * detents(event.step);
        this.schedule();
        return;
      case 'press_right':
      case 'press_left':
        this.sceneClicks += event.gesture === 'press_right' ? 1 : -1;
        this.schedule();
        return;
      case 'press':
        this.flush();
        this.enqueue(() => this.toggle());
        return;
      case 'long_press':
        this.flush();
        this.enqueue(() =>
          this.activate(this.options.config.longPressScene, 'long press'),
        );
        return;
    }
  }

  /** Resolves once every queued action has run (for tests and shutdown). */
  idle(): Promise<void> {
    return this.queue;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    this.timer ??= this.options.clock.setTimeout(
      () => this.flush(),
      ROOM_DIAL_COALESCE_MS,
    );
  }

  /** Runs the clicks collected so far: a scene step before brightness. */
  private flush(): void {
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
    const brightness = this.brightnessClicks;
    const scenes = this.sceneClicks;
    this.brightnessClicks = 0;
    this.sceneClicks = 0;
    if (scenes !== 0) this.enqueue(() => this.stepScene(scenes));
    if (brightness !== 0) this.enqueue(() => this.adjust(brightness));
  }

  private enqueue(action: () => Promise<void>): void {
    this.queue = this.queue
      .then(() => (this.disposed ? undefined : action()))
      .catch((error: unknown) =>
        this.log(
          `lamp15 dial: action failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  /** Lights the dial counts as on: wanted on (or, without intent, seen on). */
  private litTargets(): Array<
    [string, RoomState['lighting']['devices'][string]]
  > {
    const excluded = new Set(this.options.excludedTargets?.() ?? []);
    return Object.entries(this.options.lighting().devices).filter(
      ([target, device]) =>
        !excluded.has(target) &&
        device.availability !== 'unavailable' &&
        (device.effectiveDesired.power ?? device.observed.power) === true,
    );
  }

  private async toggle(): Promise<void> {
    const lit = this.litTargets().length;
    await this.activate(
      lit > 0 ? 'scene.all_off' : this.options.config.pressScene,
      lit > 0
        ? `press, ${lit} light${lit === 1 ? '' : 's'} on`
        : 'press, room dark',
    );
  }

  private async stepScene(clicks: number): Promise<void> {
    const order = dialSceneOrder(this.options.scenes());
    if (order.length === 0) return;
    const index = order.indexOf(this.options.lighting().currentScene ?? '');
    const base = index >= 0 ? index : clicks > 0 ? -1 : order.length;
    const next =
      (((base + clicks) % order.length) + order.length) % order.length;
    await this.activate(
      order[next]!,
      `press and turn ${clicks > 0 ? '+' : ''}${clicks}`,
    );
  }

  private async activate(sceneId: string, why: string): Promise<void> {
    if (!this.options.scenes().some((scene) => scene.id === sceneId)) {
      this.log(`lamp15 dial: ${why}: no scene ${sceneId}`);
      return;
    }
    this.recent.clear();
    this.log(`lamp15 dial: ${why} -> ${sceneId}`);
    await this.options.capabilities.invoke(
      'lighting.activateScene',
      { sceneId },
      invocation,
    );
  }

  private async adjust(clicks: number): Promise<void> {
    const delta = clicks * this.options.config.brightnessStep;
    const now = this.options.clock.monotonicNow();
    const changes: Array<{ target: string; brightness: number }> = [];
    for (const [target, device] of this.litTargets()) {
      const recent = this.recent.get(target);
      const base =
        recent && now - recent.at <= recentMs
          ? recent.brightness
          : (device.observed.brightness ?? device.effectiveDesired.brightness);
      if (base === undefined) continue;
      const brightness = Math.min(100, Math.max(1, Math.round(base + delta)));
      this.recent.set(target, { brightness, at: now });
      if (brightness !== base) changes.push({ target, brightness });
    }
    this.log(
      changes.length === 0
        ? `lamp15 dial: turn ${delta > 0 ? '+' : ''}${delta} %: nothing to change`
        : `lamp15 dial: turn ${delta > 0 ? '+' : ''}${delta} % on ${changes.length} light${changes.length === 1 ? '' : 's'}`,
    );
    // Each light on its own: a slow lamp must not hold the next click back,
    // and a failure shows on that lamp and in the command ledger.
    for (const { target, brightness } of changes)
      void this.options.capabilities
        .invoke('lighting.set', { target, values: { brightness } }, invocation)
        .catch((error: unknown) =>
          this.log(
            `lamp15 dial: ${target} brightness ${brightness} failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

/**
 * How many detents a turn event counts for: the size of its signed `step`,
 * 1 when it has none, at most `ROOM_DIAL_MAX_DETENTS`. The gesture gives the
 * direction.
 */
function detents(step: number | undefined): number {
  if (step === undefined || !Number.isFinite(step)) return 1;
  return Math.min(
    ROOM_DIAL_MAX_DETENTS,
    Math.max(1, Math.round(Math.abs(step))),
  );
}
