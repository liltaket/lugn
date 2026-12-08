import { dialTurnReason } from '../core/command-reasons.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import type { Lamp15DialGesture } from '../core/lamp15.js';
import { lightingFeedbackMatches } from '../core/lighting-feedback.js';
import type { DeviceMusicState, RoomState } from '../core/schemas.js';
import type { CapabilityInvocation } from './capabilities.js';

/** The `lamp15.dial` settings (see docs/LIGHTING.md). */
export type RoomDialConfig = {
  /**
   * `music`: a turn sets the volume, a press plays or pauses, a double press
   * skips to the next track and press and turn sets the brightness. `lights`:
   * a turn sets the brightness, press and turn browses the scenes and a press
   * turns the room off or on.
   */
  layout: 'music' | 'lights';
  /** Volume change per detent, in percentage points (music layout). */
  volumeStep: number;
  /** A second press within this many ms is a double press (music layout). */
  doublePressMs: number;
  /** The music player the dial controls; the first configured one if absent. */
  musicTarget?: string | undefined;
  /** Brightness change per detent, in percentage points. */
  brightnessStep: number;
  /** Detents of a press-and-turn per scene step (1-4). */
  sceneDetentsPerStep: number;
  /** Scene a press turns a dark room on with. */
  pressScene: string;
  /** Scene a long press selects. */
  longPressScene: string;
};

/** The capability calls the dial makes, as the Hub and the panel make them. */
export interface RoomDialCapabilities {
  invoke(
    name:
      | 'lighting.activateScene'
      | 'lighting.setMany'
      | 'music.setVolume'
      | 'music.play'
      | 'music.pause'
      | 'music.skipTrack',
    input: unknown,
    invocation: CapabilityInvocation,
  ): Promise<unknown>;
}

/**
 * What the Hubs show for the dial (pushed on their state stream as a `dial`
 * event, see docs/UI.md):
 *
 * - `brightness`: the level the dial is taking the lit lights to (the mean
 *   of their new values, not the lagging reported one), null with no light
 *   on;
 * - `scenes`: the scene strip while browsing with press and turn, `index`
 *   highlighted; `selected` once the highlighted scene is chosen;
 * - `volume`: the volume the dial is taking the music player to, null when
 *   the player is unavailable; `detail` names what is playing;
 * - `toast`: what a press or a long press did.
 */
export type DialView =
  | { kind: 'brightness'; percent: number | null; lights: number }
  | { kind: 'volume'; percent: number | null; detail: string | null }
  | {
      kind: 'scenes';
      scenes: Array<{ id: string; name: string }>;
      index: number;
      state: 'browsing' | 'selected';
    }
  | { kind: 'toast'; title: string; detail: string | null };

export type RoomDialOptions = {
  clock: Clock;
  config: RoomDialConfig;
  capabilities: RoomDialCapabilities;
  /** The room's lighting state now. */
  lighting: () => RoomState['lighting'];
  /** The scenes there are now, in any order. */
  scenes: () => ReadonlyArray<{ id: string; name: string }>;
  /**
   * The music players now (music layout), with the computer route of a
   * player on the computer input; none without it.
   */
  music?: () => Pick<RoomState['music'], 'devices' | 'computerPlayback'>;
  /**
   * Lights the dial leaves alone now: the outward-facing window light, and
   * the lamp15 rear while the screen ambilight or the music look streams.
   */
  excludedTargets?: () => readonly string[];
  /**
   * Shows the dial on the Hubs; must not block. `cause` is the event that
   * led to the view, absent for one the knob's stillness brought. `shown`,
   * when given, is called once the view is on its way to every Hub: the
   * lights wait for it (at most `ROOM_DIAL_SHOWN_WAIT_MS`), because their
   * synchronous engine work would otherwise hold the Hubs' bytes back.
   */
  show?: (view: DialView, cause?: RoomDialEvent, shown?: () => void) => void;
  log?: (message: string) => void;
};

/**
 * A dial event as the lamp15 controller hands it on. `step` is the signed
 * detent count of a turn (±1, ±2 or ±3 on a fast turn); absent counts as one.
 * `arrivedAt` is when its datagram arrived (monotonic ms), for the latency
 * log.
 */
export type RoomDialEvent = {
  gesture: Lamp15DialGesture;
  step?: number;
  arrivedAt?: number;
};

/**
 * A turn's first click goes to the lights at once; while the knob keeps
 * turning, the clicks since are sent at most this often.
 */
export const ROOM_DIAL_BRIGHTNESS_INTERVAL_MS = 80;
/** The same for the volume: the player takes fewer, larger steps. */
export const ROOM_DIAL_VOLUME_INTERVAL_MS = 100;
/** The highlighted scene is chosen once the knob has been still this long. */
export const ROOM_DIAL_BROWSE_SETTLE_MS = 700;
/** The longest the lights wait for a view to be on its way to the Hubs. */
export const ROOM_DIAL_SHOWN_WAIT_MS = 20;
/**
 * A turn's per-light feedback times are logged once no change has gone out
 * for this long.
 */
export const ROOM_DIAL_FEEDBACK_QUIET_MS = 1_000;
/** Press-and-turn moves the highlight at most once per event and this often. */
export const ROOM_DIAL_SCENE_MIN_INTERVAL_MS = 100;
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
/** A turn's brightness changes go out without a fade (`dialTurnReason`). */
const turnInvocation: CapabilityInvocation = {
  ...invocation,
  reason: dialTurnReason,
};

/**
 * The scenes a press-and-turn browses: the Hub's order without the off
 * scenes (a press turns the room off); other scenes follow by Swedish name.
 */
export function dialSceneOrder(
  scenes: ReadonlyArray<{ id: string; name: string }>,
): Array<{ id: string; name: string }> {
  const rank = (id: string) => {
    const index = HUB_SCENE_ORDER.indexOf(id);
    return index < 0 ? HUB_SCENE_ORDER.length : index;
  };
  return [...new Map(scenes.map((scene) => [scene.id, scene])).values()]
    .filter((scene) => !OFF_SCENES.has(scene.id))
    .sort(
      (a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, 'sv'),
    )
    .map(({ id, name }) => ({ id, name }));
}

/**
 * The lights a dial turn leaves alone: the outward-facing window light, and
 * the lamp15 rear while the screen ambilight or the music look streams on it
 * (a hand-set brightness would take the rear from them).
 */
export function dialExcludedTargets(input: {
  windowTarget?: string | undefined;
  rearTarget?: string | undefined;
  ambilight: 'off' | 'cinema' | 'gaming';
  rearLook: 'music' | 'accent' | 'solid' | undefined;
}): string[] {
  return [
    ...(input.windowTarget === undefined ? [] : [input.windowTarget]),
    ...(input.rearTarget !== undefined &&
    (input.ambilight !== 'off' || input.rearLook === 'music')
      ? [input.rearTarget]
      : []),
  ];
}

type Lit = Array<[string, RoomState['lighting']['devices'][string]]>;

/**
 * The lamp15 bar's wireless dial as a whole-room control. Every action goes
 * through the capability layer as a physical remote (`lugn.dial`), so it is
 * a human action with the same override and hold rules as a Hub tap:
 *
 * - turn: brightness of every light that is on, `brightnessStep` per detent
 *   (an event's `step`, at most `ROOM_DIAL_MAX_DETENTS`), all lights in one
 *   `lighting.setMany`, clamped 1-100: the dial never switches a light on or
 *   off. The first click is sent at once, the clicks after it at most every
 *   `ROOM_DIAL_BRIGHTNESS_INTERVAL_MS`;
 * - press: Helt släckt when any light is on, else `pressScene`;
 * - long press: `longPressScene` (Dynamisk), which takes every light back;
 * - press and turn: browses the scenes in the Hub's order without selecting
 *   them, one scene per `sceneDetentsPerStep` detents (at most one per event
 *   and per `ROOM_DIAL_SCENE_MIN_INTERVAL_MS`); the highlighted one is
 *   selected once the knob has been still for `ROOM_DIAL_BROWSE_SETTLE_MS`,
 *   or at once on a press.
 *   A plain turn or a long press while browsing drops the browse.
 *
 * That is the `lights` layout. The `music` layout makes it a volume knob:
 *
 * - turn: the music player's volume, `volumeStep` per detent from the volume
 *   the dial set within `recentMs`, else the reported one, clamped 0-100; the
 *   first click at once, the clicks after it at most every
 *   `ROOM_DIAL_VOLUME_INTERVAL_MS`;
 * - press: play or pause, once no second press has come within
 *   `doublePressMs`; a second press makes it a double press: next track;
 * - press and turn: the brightness, as a plain turn in the lights layout;
 * - long press: `longPressScene`, as in the lights layout.
 *
 * Every event is shown on the Hubs at once (`show`); scene selections run
 * one at a time, in order.
 */
export class RoomDialService {
  private brightnessClicks = 0;
  private timer: TimerHandle | undefined;
  private volumeClicks = 0;
  private volumeTimer: TimerHandle | undefined;
  /** The volume (percent) the dial set last, and when. */
  private recentVolume: { percent: number; at: number } | null = null;
  /** The playback the dial asked for last, and when. */
  private recentPlayback: { playing: boolean; at: number } | null = null;
  /** A press waiting to see whether a second one makes it a double press. */
  private pressTimer: TimerHandle | undefined;
  private browse: {
    order: Array<{ id: string; name: string }>;
    index: number;
    timer: TimerHandle | undefined;
    /** Signed detents towards the next step, fewer than a whole step. */
    detents: number;
    movedAt: number;
  } | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly recent = new Map<
    string,
    { brightness: number; at: number }
  >();
  private disposed = false;
  private showsInFlight = 0;
  /**
   * The current turn's brightness changes per light, and how long each light
   * took to report one (ms), for the turn's feedback line.
   */
  private feedback: {
    lights: Map<
      string,
      {
        sent: Array<{ brightness: number; at: number; answered: boolean }>;
        latencies: number[];
      }
    >;
    timer: TimerHandle | undefined;
  } | null = null;
  private readonly afterShown: Array<() => void> = [];

  constructor(private readonly options: RoomDialOptions) {}

  handle(event: RoomDialEvent): void {
    if (this.disposed) return;
    if (this.options.config.layout === 'music') {
      this.handleMusic(event);
      return;
    }
    switch (event.gesture) {
      case 'right':
      case 'left':
        this.dropBrowse();
        this.turnBrightness(event.gesture === 'right' ? 1 : -1, event);
        return;
      case 'press_right':
      case 'press_left':
        this.flush();
        this.step(
          event.gesture === 'press_right' ? 1 : -1,
          detents(event.step),
          event,
        );
        return;
      case 'press':
        this.flush();
        if (this.browse) this.choose(event);
        else this.enqueue(() => this.toggle(event));
        return;
      case 'long_press':
        this.flush();
        this.dropBrowse();
        this.longPress(event);
        return;
    }
  }

  /** The music layout (see the class comment). */
  private handleMusic(event: RoomDialEvent): void {
    switch (event.gesture) {
      case 'right':
      case 'left':
        this.flushBrightness();
        this.volumeClicks +=
          (event.gesture === 'right' ? 1 : -1) * detents(event.step);
        this.showVolume(this.planVolume(this.volumeClicks), event);
        if (this.volumeTimer === undefined) {
          this.armVolume();
          this.whenShown(() => this.sendVolume());
        }
        return;
      case 'press_right':
      case 'press_left':
        this.flushVolume();
        this.turnBrightness(event.gesture === 'press_right' ? 1 : -1, event);
        return;
      case 'press':
        this.flush();
        if (this.pressTimer !== undefined) {
          this.options.clock.clearTimeout(this.pressTimer);
          this.pressTimer = undefined;
          this.nextTrack(event);
          return;
        }
        this.pressTimer = this.options.clock.setTimeout(() => {
          this.pressTimer = undefined;
          if (!this.disposed) this.playPause(event);
        }, this.options.config.doublePressMs);
        return;
      case 'long_press':
        this.flush();
        this.dropPress();
        this.longPress(event);
        return;
    }
  }

  /** A turn's brightness detents towards `direction`. */
  private turnBrightness(direction: 1 | -1, event: RoomDialEvent): void {
    this.brightnessClicks += direction * detents(event.step);
    // The Hubs first: they show where this click takes the lights. A turn's
    // first click then goes to the lights at once.
    this.showBrightness(this.plan(this.brightnessClicks), event);
    if (this.timer === undefined) {
      this.armBrightness();
      this.whenShown(() => this.sendClicks());
    }
  }

  private longPress(event: RoomDialEvent): void {
    this.enqueue(() =>
      this.activate(
        this.options.config.longPressScene,
        'long press',
        {
          kind: 'toast',
          title: this.sceneName(this.options.config.longPressScene),
          detail: 'Tar tillbaka alla lampor',
        },
        event,
      ),
    );
  }

  /** Resolves once every queued action has run (for tests and shutdown). */
  idle(): Promise<void> {
    return this.queue;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.volumeTimer !== undefined)
      this.options.clock.clearTimeout(this.volumeTimer);
    this.volumeTimer = undefined;
    this.dropPress();
    if (this.feedback?.timer !== undefined)
      this.options.clock.clearTimeout(this.feedback.timer);
    this.feedback = null;
    this.dropBrowse();
  }

  /**
   * A lamp's report (the lighting adapter's feedback). During a turn, a
   * brightness that matches one the dial sent that light, and that no newer
   * report has answered, times that change: from sending to this report.
   */
  noteObservation(observation: {
    target: string;
    values: { brightness?: number | undefined };
  }): void {
    const light = this.feedback?.lights.get(observation.target);
    const brightness = observation.values.brightness;
    if (!light || brightness === undefined) return;
    for (let index = light.sent.length - 1; index >= 0; index -= 1) {
      const change = light.sent[index]!;
      if (change.answered) return;
      if (!lightingFeedbackMatches('brightness', change.brightness, brightness))
        continue;
      light.latencies.push(this.options.clock.monotonicNow() - change.at);
      // Older changes are answered by this one, or were skipped.
      for (let older = index; older >= 0; older -= 1)
        light.sent[older]!.answered = true;
      return;
    }
  }

  /**
   * While the knob turns, sends the clicks collected since the last change
   * every `ROOM_DIAL_BRIGHTNESS_INTERVAL_MS`; a quiet interval ends it.
   */
  private armBrightness(): void {
    this.timer = this.options.clock.setTimeout(() => {
      if (this.brightnessClicks === 0) {
        this.timer = undefined;
        return;
      }
      // Still turning: the next change once the newest view is out.
      this.whenShown(() => {
        if (this.disposed) return;
        this.sendClicks();
        this.armBrightness();
      });
    }, ROOM_DIAL_BRIGHTNESS_INTERVAL_MS);
  }

  /** Sends every turn's clicks collected so far, and stops the intervals. */
  private flush(): void {
    this.flushBrightness();
    this.flushVolume();
  }

  /** Sends the brightness clicks collected so far, and stops the interval. */
  private flushBrightness(): void {
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
    this.sendClicks();
  }

  /** Sends the volume clicks collected so far, and stops the interval. */
  private flushVolume(): void {
    if (this.volumeTimer !== undefined)
      this.options.clock.clearTimeout(this.volumeTimer);
    this.volumeTimer = undefined;
    this.sendVolume();
  }

  /** As `armBrightness`, for the volume. */
  private armVolume(): void {
    this.volumeTimer = this.options.clock.setTimeout(() => {
      if (this.volumeClicks === 0) {
        this.volumeTimer = undefined;
        return;
      }
      this.whenShown(() => {
        if (this.disposed) return;
        this.sendVolume();
        this.armVolume();
      });
    }, ROOM_DIAL_VOLUME_INTERVAL_MS);
  }

  /**
   * The player the dial controls, when it has one, and whether it plays: on
   * the computer input that is the desktop player's playback (Lugn sends a
   * press there, see docs/COMPUTER.md), not the receiver's.
   */
  private player():
    { target: string; device: DeviceMusicState; playing: boolean } | undefined {
    const music = this.options.music?.();
    const devices = music?.devices ?? {};
    const target = this.options.config.musicTarget ?? Object.keys(devices)[0];
    const device = target === undefined ? undefined : devices[target];
    if (target === undefined || !device) return;
    const route = music?.computerPlayback?.[target];
    const playback = route?.active ? route.playback : device.observed.playback;
    return { target, device, playing: playback === 'playing' };
  }

  /**
   * Where `clicks` detents take the volume (percent), from the one the dial
   * set within `recentMs`, else the reported one; undefined without a player
   * that is available and reports one.
   */
  private planVolume(clicks: number):
    | {
        target: string;
        device: DeviceMusicState;
        playing: boolean;
        base: number;
        percent: number;
      }
    | undefined {
    const player = this.player();
    if (!player || player.device.availability === 'unavailable') return;
    const now = this.options.clock.monotonicNow();
    const reported =
      player.device.observed.volume ?? player.device.requested.volume;
    const base =
      this.recentVolume && now - this.recentVolume.at <= recentMs
        ? this.recentVolume.percent
        : reported === undefined || reported === null
          ? undefined
          : Math.round(reported * 100);
    if (base === undefined) return;
    const percent = Math.min(
      100,
      Math.max(0, Math.round(base + clicks * this.options.config.volumeStep)),
    );
    return { ...player, base, percent };
  }

  private showVolume(
    plan: ReturnType<RoomDialService['planVolume']>,
    cause: RoomDialEvent,
  ): void {
    this.show(
      {
        kind: 'volume',
        percent: plan?.percent ?? null,
        detail: plan
          ? nowPlaying(plan.device)
          : this.player()
            ? 'Musiken svarar inte'
            : 'Ingen musikspelare',
      },
      cause,
    );
  }

  private sendVolume(): void {
    const clicks = this.volumeClicks;
    this.volumeClicks = 0;
    if (clicks === 0) return;
    const plan = this.planVolume(clicks);
    if (!plan) {
      this.log('lamp15 dial: volume: no player to turn');
      return;
    }
    this.recentVolume = {
      percent: plan.percent,
      at: this.options.clock.monotonicNow(),
    };
    if (plan.percent === plan.base) return;
    this.log(`lamp15 dial: volume ${plan.base} -> ${plan.percent} %`);
    // Not awaited, as the brightness: the next click must not wait for the
    // player, and a failure shows in the music command ledger.
    void this.options.capabilities
      .invoke(
        'music.setVolume',
        { target: plan.target, volume: plan.percent / 100 },
        invocation,
      )
      .catch((error: unknown) =>
        this.log(
          `lamp15 dial: volume failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  /** A single press: pause what plays, else play. */
  private playPause(cause: RoomDialEvent): void {
    const player = this.player();
    if (!player) {
      this.show(
        { kind: 'toast', title: 'Ingen musikspelare', detail: null },
        cause,
      );
      return;
    }
    const now = this.options.clock.monotonicNow();
    const playing =
      this.recentPlayback && now - this.recentPlayback.at <= recentMs
        ? this.recentPlayback.playing
        : player.playing;
    this.recentPlayback = { playing: !playing, at: now };
    this.music(
      playing ? 'music.pause' : 'music.play',
      { target: player.target },
      {
        kind: 'toast',
        title: playing ? 'Paus' : 'Spelar',
        detail: nowPlaying(player.device),
      },
      cause,
    );
  }

  /** A double press: the next track. */
  private nextTrack(cause: RoomDialEvent): void {
    const player = this.player();
    if (!player) {
      this.show(
        { kind: 'toast', title: 'Ingen musikspelare', detail: null },
        cause,
      );
      return;
    }
    this.recentPlayback = null;
    this.music(
      'music.skipTrack',
      { target: player.target, step: 'next' },
      { kind: 'toast', title: 'Nästa låt', detail: null },
      cause,
    );
  }

  /**
   * Shows `view`, then sends the music command once it is on its way to the
   * Hubs; a refusal (a source that cannot skip, say) shows too.
   */
  private music(
    name: 'music.play' | 'music.pause' | 'music.skipTrack',
    input: object,
    view: DialView,
    cause: RoomDialEvent,
  ): void {
    this.show(view, cause);
    this.whenShown(() => {
      if (this.disposed) return;
      this.log(`lamp15 dial: ${name}`);
      void this.options.capabilities
        .invoke(name, input, invocation)
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          this.log(`lamp15 dial: ${name} failed: ${message}`);
          this.show({
            kind: 'toast',
            title:
              name === 'music.skipTrack'
                ? 'Går inte att byta låt'
                : 'Musiken svarar inte',
            detail: null,
          });
        });
    });
  }

  private dropPress(): void {
    if (this.pressTimer !== undefined)
      this.options.clock.clearTimeout(this.pressTimer);
    this.pressTimer = undefined;
  }

  private sendClicks(): void {
    const clicks = this.brightnessClicks;
    this.brightnessClicks = 0;
    if (clicks !== 0) this.adjust(clicks);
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
  private litTargets(): Lit {
    const excluded = new Set(this.options.excludedTargets?.() ?? []);
    return Object.entries(this.options.lighting().devices).filter(
      ([target, device]) =>
        !excluded.has(target) &&
        device.availability !== 'unavailable' &&
        (device.effectiveDesired.power ?? device.observed.power) === true,
    );
  }

  /**
   * Where `clicks` detents take every lit light, from the value the dial set
   * itself within `recentMs`, else the reported one.
   */
  private plan(
    clicks: number,
  ): Array<{ target: string; brightness: number; base: number }> {
    const delta = clicks * this.options.config.brightnessStep;
    const now = this.options.clock.monotonicNow();
    const plan: Array<{ target: string; brightness: number; base: number }> =
      [];
    for (const [target, device] of this.litTargets()) {
      const recent = this.recent.get(target);
      const base =
        recent && now - recent.at <= recentMs
          ? recent.brightness
          : (device.observed.brightness ?? device.effectiveDesired.brightness);
      if (base === undefined) continue;
      plan.push({
        target,
        base,
        brightness: Math.min(100, Math.max(1, Math.round(base + delta))),
      });
    }
    return plan;
  }

  private showBrightness(
    plan: ReadonlyArray<{ brightness: number }>,
    cause: RoomDialEvent,
  ): void {
    this.show(
      {
        kind: 'brightness',
        lights: plan.length,
        percent:
          plan.length === 0
            ? null
            : Math.round(
                plan.reduce((sum, light) => sum + light.brightness, 0) /
                  plan.length,
              ),
      },
      cause,
    );
  }

  private adjust(clicks: number): void {
    const delta = clicks * this.options.config.brightnessStep;
    const now = this.options.clock.monotonicNow();
    const plan = this.plan(clicks);
    for (const { target, brightness } of plan)
      this.recent.set(target, { brightness, at: now });
    const changes = plan
      .filter((light) => light.brightness !== light.base)
      .map(({ target, brightness }) => ({ target, values: { brightness } }));
    const sign = delta > 0 ? '+' : '';
    this.log(
      changes.length === 0
        ? `lamp15 dial: turn ${sign}${delta} %: nothing to change`
        : `lamp15 dial: turn ${sign}${delta} % on ${changes.length} light${changes.length === 1 ? '' : 's'}`,
    );
    if (changes.length === 0) return;
    this.noteSent(changes, now);
    // One batched call: one engine publication for every light. Not awaited:
    // a slow lamp must not hold the next click back, and a failure shows on
    // that lamp and in the command ledger.
    void this.options.capabilities
      .invoke('lighting.setMany', { changes }, turnInvocation)
      .catch((error: unknown) =>
        this.log(
          `lamp15 dial: brightness failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  /** Remembers a turn's changes for its feedback line. */
  private noteSent(
    changes: ReadonlyArray<{ target: string; values: { brightness: number } }>,
    at: number,
  ): void {
    const feedback = (this.feedback ??= {
      lights: new Map(),
      timer: undefined,
    });
    for (const { target, values } of changes) {
      let light = feedback.lights.get(target);
      if (!light) {
        light = { sent: [], latencies: [] };
        feedback.lights.set(target, light);
      }
      light.sent.push({ brightness: values.brightness, at, answered: false });
    }
    if (feedback.timer !== undefined)
      this.options.clock.clearTimeout(feedback.timer);
    feedback.timer = this.options.clock.setTimeout(
      () => this.logFeedback(),
      ROOM_DIAL_FEEDBACK_QUIET_MS,
    );
  }

  /**
   * One line per turn: each light's time from sending a change to its
   * matching report (median/longest over the changes it answered, then
   * answered/sent), and the lights that answered none.
   */
  private logFeedback(): void {
    const feedback = this.feedback;
    this.feedback = null;
    if (!feedback) return;
    const name = (target: string) => target.replace(/^lighting\./, '');
    const answered: string[] = [];
    const silent: string[] = [];
    for (const [target, light] of [...feedback.lights].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (light.latencies.length === 0) {
        silent.push(name(target));
        continue;
      }
      const sorted = [...light.latencies].sort((a, b) => a - b);
      const median = sorted[Math.floor((sorted.length - 1) / 2)]!;
      answered.push(
        `${name(target)} ${Math.round(median)}/${Math.round(sorted.at(-1)!)} ms (${sorted.length}/${light.sent.length})`,
      );
    }
    this.log(
      `lamp15 dial: turn feedback ${answered.length > 0 ? answered.join(', ') : 'none'}${silent.length > 0 ? `; no feedback: ${silent.join(', ')}` : ''}`,
    );
  }

  /**
   * Press and turn: `count` detents towards `direction`. A whole
   * `sceneDetentsPerStep` moves the highlight one scene, at most once per
   * event and per `ROOM_DIAL_SCENE_MIN_INTERVAL_MS`; detents beyond that are
   * not kept, so a fast spin never runs ahead of the strip. A turn back
   * starts the count again.
   */
  private step(direction: 1 | -1, count: number, cause: RoomDialEvent): void {
    const now = this.options.clock.monotonicNow();
    let browse = this.browse;
    if (!browse) {
      const order = dialSceneOrder(this.options.scenes());
      if (order.length === 0) return;
      const current = order.findIndex(
        (scene) => scene.id === this.options.lighting().currentScene,
      );
      // From outside the strip the first event enters it: right at the
      // first scene, left at the last.
      browse = this.browse = {
        order,
        index: current >= 0 ? current : direction > 0 ? 0 : order.length - 1,
        timer: undefined,
        detents: 0,
        movedAt: current >= 0 ? -Infinity : now,
      };
      if (current < 0) count = 0;
    }
    if (browse.timer !== undefined)
      this.options.clock.clearTimeout(browse.timer);
    const perStep = this.options.config.sceneDetentsPerStep;
    if (Math.sign(browse.detents) === -direction) browse.detents = 0;
    browse.detents += direction * count;
    if (Math.abs(browse.detents) >= perStep) {
      if (now - browse.movedAt >= ROOM_DIAL_SCENE_MIN_INTERVAL_MS) {
        const length = browse.order.length;
        browse.index =
          (((browse.index + direction) % length) + length) % length;
        browse.movedAt = now;
        browse.detents -= direction * perStep;
      }
      browse.detents =
        direction * Math.min(Math.abs(browse.detents), perStep - 1);
    }
    browse.timer = this.options.clock.setTimeout(
      () => this.choose(),
      ROOM_DIAL_BROWSE_SETTLE_MS,
    );
    this.show(
      {
        kind: 'scenes',
        scenes: browse.order,
        index: browse.index,
        state: 'browsing',
      },
      cause,
    );
  }

  /** Selects the highlighted scene (the knob has settled, or a press). */
  private choose(cause?: RoomDialEvent): void {
    const browse = this.browse;
    if (!browse) return;
    if (browse.timer !== undefined)
      this.options.clock.clearTimeout(browse.timer);
    this.browse = null;
    const chosen = browse.order[browse.index]!;
    const view: DialView = {
      kind: 'scenes',
      scenes: browse.order,
      index: browse.index,
      state: 'selected',
    };
    this.show(view, cause);
    if (chosen.id === this.options.lighting().currentScene) {
      this.log(`lamp15 dial: browse ended on the current ${chosen.id}`);
      return;
    }
    this.enqueue(async () => {
      await this.shown();
      await this.activate(chosen.id, 'press and turn');
    });
  }

  private dropBrowse(): void {
    if (!this.browse) return;
    if (this.browse.timer !== undefined)
      this.options.clock.clearTimeout(this.browse.timer);
    this.browse = null;
  }

  private async toggle(cause: RoomDialEvent): Promise<void> {
    const lit = this.litTargets().length;
    const sceneId = lit > 0 ? 'scene.all_off' : this.options.config.pressScene;
    await this.activate(
      sceneId,
      lit > 0
        ? `press, ${lit} light${lit === 1 ? '' : 's'} on`
        : 'press, room dark',
      { kind: 'toast', title: this.sceneName(sceneId), detail: null },
      cause,
    );
  }

  private async activate(
    sceneId: string,
    why: string,
    view?: DialView,
    cause?: RoomDialEvent,
  ): Promise<void> {
    if (!this.options.scenes().some((scene) => scene.id === sceneId)) {
      this.log(`lamp15 dial: ${why}: no scene ${sceneId}`);
      return;
    }
    this.recent.clear();
    if (view) {
      this.show(view, cause);
      await this.shown();
    }
    this.log(`lamp15 dial: ${why} -> ${sceneId}`);
    await this.options.capabilities.invoke(
      'lighting.activateScene',
      { sceneId },
      invocation,
    );
  }

  private sceneName(sceneId: string): string {
    return (
      this.options.scenes().find((scene) => scene.id === sceneId)?.name ??
      sceneId
    );
  }

  /**
   * Shows a view on the Hubs. Until it is on its way to them (or for
   * `ROOM_DIAL_SHOWN_WAIT_MS` at most), light changes wait: their engine work
   * is synchronous and would hold the Hubs' bytes back.
   */
  private show(view: DialView, cause?: RoomDialEvent): void {
    const show = this.options.show;
    if (!show) return;
    let done = false;
    let wait: TimerHandle | undefined;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (wait !== undefined) this.options.clock.clearTimeout(wait);
      this.showsInFlight -= 1;
      if (this.showsInFlight === 0)
        for (const action of this.afterShown.splice(0)) action();
    };
    this.showsInFlight += 1;
    try {
      show(view, cause, finish);
    } catch (error) {
      this.log(
        `lamp15 dial: display failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      finish();
      return;
    }
    if (!done)
      wait = this.options.clock.setTimeout(finish, ROOM_DIAL_SHOWN_WAIT_MS);
  }

  /** Runs `action` once no view is still on its way to the Hubs. */
  private whenShown(action: () => void): void {
    if (this.showsInFlight === 0) action();
    else this.afterShown.push(action);
  }

  private shown(): Promise<void> {
    return new Promise((resolve) => this.whenShown(resolve));
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

/** "Artist – title" of what the player has, else its source; null with neither. */
function nowPlaying(device: DeviceMusicState): string | null {
  const { artist, title, source } = device.observed;
  if (title) return artist ? `${artist} – ${title}` : title;
  return source ?? null;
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
