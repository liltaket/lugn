import type { ArtworkLight } from '../core/artwork-light.js';
import { isHumanActor } from '../core/automation-holds.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import {
  kelvinToRgb,
  LAMP15_REAR_LEDS,
  rearLedPositions,
  rearSolidBytes,
  solidByteToLinear,
  type Rgb,
} from '../core/lamp15.js';
import {
  accentScene,
  fillFrame,
  mixFrames,
  renderRearScene,
  type RearScene,
} from '../core/rear-light.js';
import {
  MusicLamp,
  preparePalette,
  type LampTuning,
  type MusicFeed,
  type MusicModeName,
  type MusicPalette,
} from '../core/music-light/index.js';
import type { RoomState } from '../core/schemas.js';

/** What is playing in the room and the look of its artwork, without blocking. */
export type RearMusicSource = {
  current(state: RoomState): {
    playback: 'playing' | 'paused' | 'none';
    /** Names the track and its artwork; null when nothing is playing. */
    key: string | null;
    /** Null until the artwork is read, or when it cannot be. */
    light: ArtworkLight | null;
    /** The artwork was read: a null `light` means it has no usable look. */
    resolved: boolean;
  };
  subscribe(listener: () => void): () => void;
};

/** The parts of the lamp15 controller the rear light needs. */
export type RearStreamOutput = {
  streamReady(): boolean;
  sendRearFrame(frame: Float32Array, timeoutS?: number): boolean;
};

export type RearLightConfig = {
  rearTarget: string;
  rearTransitionMs: number;
  multiColour: 'off' | 'automatic' | 'always';
  music: {
    enabled: boolean;
    speed: number;
    intensity: number;
    brightness: number;
    pausedLevel: number;
    fps: number;
    excludeScenes: readonly string[];
  };
};

export type RearLightOptions = {
  clock: Clock;
  engine: {
    readonly state: RoomState;
    readonly stream: { subscribe(listener: () => void): () => void };
  };
  output: RearStreamOutput;
  music?: RearMusicSource;
  /**
   * The screen ambilight preset Lugn currently asks for; anything but `off`
   * leaves the rear to the computer's stream. Call `update()` when it changes.
   */
  ambilight?: () => 'off' | 'cinema' | 'gaming';
  /**
   * The computer's music (beat grid and events), the mode to show it with
   * and the lamp's tuning (see core/music-light). Without it the music look
   * never follows the beat.
   */
  reactive?: {
    feed: MusicFeed;
    /** Called after each datagram. */
    subscribe(listener: () => void): () => void;
    profile(): MusicModeName;
    tuning?: Partial<LampTuning>;
  };
  config: RearLightConfig;
  onDecision?: (message: string) => void;
};

type Want =
  | { kind: 'none'; reason: string }
  | {
      kind: 'look';
      mode: 'music' | 'paused' | 'accent' | 'plain';
      key: string;
      /** Built only when the key changes. */
      scene: () => RearScene | null;
      amount: number;
      level: number;
      fadeMs: number;
      describe: string;
    };

/** Track changes and starting or ending music cross-fade over this long. */
const musicFadeMs = 2_500;
/** A track gap shorter than this keeps the music look. */
const stopGraceMs = 8_000;
/** The lamp falls back to its solid colour this long after the last frame. */
const streamTimeoutS = 2;
/** A still look is refreshed well inside the stream timeout. */
const stillRefreshMs = 500;
/** Frames while the look follows the music. */
const reactiveFrameMs = 16;
const settledAmount = 0.002;

/**
 * Owns the rear light's realtime stream: the artwork look while music plays
 * (music mode) and, for one Lugn accent colour, a gentle gradient around it.
 * Everything else is the lamp's solid colour, which the lighting adapter sets
 * as usual; this controller only ever adds on top of a rear that Lugn already
 * has on, and stops at once when that rear goes off, the native lamp stops
 * answering, another sender (the computer's screen ambilight) streams, or
 * Lugn asks the screen ambilight to run.
 *
 * Fades: starting and ending blend from and back to the solid colour, so when
 * the stream stops (and the lamp times it out) nothing visibly changes.
 */
export class Lamp15RearLightController {
  private readonly positions = rearLedPositions();
  private readonly out = new Float32Array(LAMP15_REAR_LEDS * 3);
  private readonly from = new Float32Array(LAMP15_REAR_LEDS * 3);
  private readonly target = new Float32Array(LAMP15_REAR_LEDS * 3);
  private readonly unsubscribers: Array<() => void> = [];
  private timer: TimerHandle | undefined;
  private musicEnabled: boolean;
  private streaming = false;
  private key: string | null = null;
  private scene: RearScene | null = null;
  private solid: [number, number, number] = [0, 0, 0];
  private fadeStart = 0;
  private fadeMs = 0;
  private amount = 0;
  private amountTarget = 0;
  private level = 0;
  private levelTarget = 0;
  private motionMs = 0;
  private lastTick = 0;
  private lastSentAt = -Infinity;
  /** The track key the music look belongs to, and when playback was last seen. */
  private musicKey: string | null = null;
  private musicLight: ArtworkLight | null = null;
  private musicSeenAt = -Infinity;
  private lastDecision = '';
  private lastLook: 'music' | 'accent' | 'solid' = 'solid';
  private lastDecidedAt = -Infinity;
  private disposed = false;
  /** The look the stream shows now (`music`, `paused`, `accent`, `plain`). */
  private mode: string | null = null;
  private readonly lamp: MusicLamp;
  private readonly calm = new Float32Array(LAMP15_REAR_LEDS * 3);
  private palette: MusicPalette | null = null;
  /** The frame loop runs at the reactive rate. */
  private reacting = false;

  constructor(private readonly options: RearLightOptions) {
    this.musicEnabled = options.config.music.enabled;
    this.lamp = new MusicLamp(options.reactive?.tuning);
    this.unsubscribers.push(
      options.engine.stream.subscribe(() => this.update()),
    );
    if (options.music)
      this.unsubscribers.push(options.music.subscribe(() => this.update()));
    if (options.reactive)
      this.unsubscribers.push(
        options.reactive.subscribe(() => this.onDatagram()),
      );
    this.update();
  }

  /** The mode the music look follows the music with now. */
  reactiveProfile(): MusicModeName {
    return this.options.reactive?.profile() ?? 'album';
  }

  private onDatagram(): void {
    if (this.disposed || this.reacting) return;
    if (
      !this.streaming ||
      this.mode !== 'music' ||
      this.reactiveProfile() === 'album'
    )
      return;
    // Music started: the frame loop goes to the reactive rate now.
    this.arm(0);
  }

  /** The Hub's runtime switch for music mode. */
  setMusicEnabled(enabled: boolean): void {
    if (this.musicEnabled === enabled) return;
    this.musicEnabled = enabled;
    this.update();
  }

  get musicMode(): boolean {
    return this.musicEnabled;
  }

  /**
   * The look last decided: `music` (also while paused), `accent`, or `solid`
   * when Lugn streams nothing (the rear shows its own colour, is off, or
   * leaves the stream to the screen ambilight).
   */
  get look(): 'music' | 'accent' | 'solid' {
    return this.lastLook;
  }

  dispose(): void {
    this.disposed = true;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Re-evaluates what the rear should show and (re)arms the frame loop. */
  update(): void {
    if (this.disposed) return;
    if (this.refresh() && this.timer === undefined) this.arm(0);
  }

  /** Applies the current decision; true when the stream should run now. */
  private refresh(): boolean {
    const now = this.options.clock.monotonicNow();
    this.lastDecidedAt = now;
    const want = this.decide(this.options.engine.state);
    this.note(want);
    if (want.kind === 'none') {
      this.stopStreaming();
      return false;
    }
    let changed = false;
    if (!this.streaming) {
      // Start from exactly what the lamp shows: its solid colour.
      fillFrame(this.solid[0], this.solid[1], this.solid[2], this.out);
      this.streaming = true;
      this.key = null;
      this.amount = 0;
      this.level = want.level;
      this.lastTick = now;
      changed = true;
    }
    if (want.key !== this.key) {
      this.from.set(this.out);
      this.fadeStart = now;
      this.fadeMs = want.fadeMs;
      this.key = want.key;
      this.scene = want.scene();
      const tuning = this.options.reactive?.tuning ?? {};
      this.palette = this.scene
        ? preparePalette(
            this.scene.stops.map((stop) => stop.lab),
            {
              ...(tuning.saturation !== undefined
                ? { saturation: tuning.saturation }
                : {}),
              ...(tuning.hueShiftDeg !== undefined
                ? { hueShiftDeg: tuning.hueShiftDeg }
                : {}),
            },
          )
        : null;
      changed = true;
    }
    this.mode = want.mode;
    if (want.amount !== this.amountTarget || want.level !== this.levelTarget)
      changed = true;
    this.amountTarget = want.amount;
    this.levelTarget = want.level;
    // Something new shows at once; otherwise the running loop carries on.
    if (changed && this.timer !== undefined) this.arm(0);
    return true;
  }

  private decide(state: RoomState): Want {
    const { config, output, music } = this.options;
    const now = this.options.clock.monotonicNow();
    const rear = state.lighting.devices[config.rearTarget];
    if (
      !rear ||
      rear.availability === 'unavailable' ||
      rear.observed.power !== true ||
      rear.effectiveDesired.power === false
    )
      return { kind: 'none', reason: 'rear light off' };
    const ambilight = this.options.ambilight?.() ?? 'off';
    if (ambilight !== 'off')
      return {
        kind: 'none',
        reason: `screen ambilight requested (${ambilight})`,
      };
    if (!output.streamReady())
      return { kind: 'none', reason: 'native rear not streamable' };
    const brightness =
      rear.observed.brightness ?? rear.effectiveDesired.brightness ?? 100;
    const colour: Rgb | undefined =
      rear.observed.rgb ??
      (rear.observed.colorTemperature !== undefined
        ? kelvinToRgb(rear.observed.colorTemperature)
        : undefined);
    if (!colour) return { kind: 'none', reason: 'rear colour unknown' };
    const bytes = rearSolidBytes(colour, brightness, 100);
    this.solid = [
      solidByteToLinear(bytes[0]),
      solidByteToLinear(bytes[1]),
      solidByteToLinear(bytes[2]),
    ];
    const peak = Math.max(...this.solid);
    const handBack = (mode: 'plain', reason: string): Want => ({
      kind: 'look',
      mode,
      key: 'solid',
      scene: () => null,
      amount: 0,
      level: peak,
      fadeMs: this.key?.startsWith('music:')
        ? musicFadeMs
        : config.rearTransitionMs,
      describe: reason,
    });

    const colourOwner = rear.ownership.rgb ?? rear.ownership.colorTemperature;
    const humanColour =
      colourOwner?.kind === 'override' && isHumanActor(colourOwner.actor);
    const musicBlocked = !config.music.enabled
      ? 'music mode off in the configuration'
      : !this.musicEnabled
        ? 'music mode switched off'
        : !music
          ? 'no artwork source'
          : state.presence.state === 'confirmed_empty'
            ? 'room empty'
            : state.lighting.currentScene !== null &&
                config.music.excludeScenes.includes(state.lighting.currentScene)
              ? `scene ${state.lighting.currentScene} keeps the plain colour`
              : humanColour
                ? 'colour set by hand'
                : null;
    if (!musicBlocked && music) {
      const playing = music.current(state);
      if (playing.playback === 'playing' && playing.key) {
        this.musicSeenAt = now;
        if (playing.light) {
          this.musicKey = playing.key;
          this.musicLight = playing.light;
        } else if (playing.resolved) {
          // Artwork without a usable look: never keep the last track's.
          this.musicKey = null;
          this.musicLight = null;
        }
      }
      const live =
        this.musicLight !== null &&
        ((playing.playback === 'playing' && playing.key !== null) ||
          now - this.musicSeenAt < stopGraceMs);
      const paused =
        this.musicLight !== null &&
        playing.playback === 'paused' &&
        (playing.key === this.musicKey || playing.key === null);
      if (paused)
        return {
          kind: 'look',
          mode: 'paused',
          key: `music:${this.musicKey}`,
          scene: () => this.musicLight!.scene,
          amount: 0,
          level: peak * config.music.brightness * config.music.pausedLevel,
          fadeMs: musicFadeMs,
          describe: `music paused: ${this.musicLight!.evidence}`,
        };
      if (live)
        return {
          kind: 'look',
          mode: 'music',
          key: `music:${this.musicKey}`,
          scene: () => this.musicLight!.scene,
          amount: config.music.intensity,
          level: peak * config.music.brightness,
          fadeMs: musicFadeMs,
          describe: `music: ${this.musicLight!.evidence}`,
        };
      if (playing.playback !== 'playing') {
        this.musicKey = null;
        this.musicLight = null;
      }
    } else {
      this.musicKey = null;
      this.musicLight = null;
    }

    const accent =
      rear.observed.rgb !== undefined &&
      (config.multiColour === 'always' ||
        (config.multiColour === 'automatic' &&
          colourOwner?.kind === 'override' &&
          !isHumanActor(colourOwner.actor)));
    if (accent)
      return {
        kind: 'look',
        mode: 'accent',
        key: `accent:${rear.observed.rgb!.join(',')}`,
        scene: () => accentScene(rear.observed.rgb!),
        amount: 0,
        level: peak,
        fadeMs: config.rearTransitionMs,
        describe: 'accent gradient',
      };
    if (this.streaming)
      return handBack('plain', musicBlocked ?? 'nothing to show');
    return { kind: 'none', reason: musicBlocked ?? 'plain colour' };
  }

  private note(want: Want): void {
    this.lastLook =
      want.kind === 'none' || want.mode === 'plain'
        ? 'solid'
        : want.mode === 'accent'
          ? 'accent'
          : 'music';
    const message =
      want.kind === 'none'
        ? `rear light plain (${want.reason})`
        : `rear light ${want.mode === 'plain' ? `returning to plain (${want.describe})` : want.describe}`;
    if (message === this.lastDecision) return;
    this.lastDecision = message;
    this.options.onDecision?.(message);
  }

  private arm(delayMs: number): void {
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = this.options.clock.setTimeout(() => {
      this.timer = undefined;
      this.tick();
    }, delayMs);
  }

  private stopStreaming(): void {
    this.streaming = false;
    this.reacting = false;
    this.mode = null;
    this.key = null;
    this.scene = null;
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    if (this.disposed || !this.streaming) return;
    const { clock, config, output } = this.options;
    let now = clock.monotonicNow();
    // Time-based decisions (the track-gap grace) need no outside event.
    if (now - this.lastDecidedAt >= 1_000 && !this.refresh()) return;
    now = clock.monotonicNow();
    const dt = Math.min(1_000, Math.max(0, now - this.lastTick));
    this.lastTick = now;
    this.motionMs += dt * config.music.speed;
    // Movement eases in and out over about a second; brightness follows the
    // rear's own fade time.
    this.amount = approach(this.amount, this.amountTarget, dt, 1_200);
    this.level = approach(
      this.level,
      this.levelTarget,
      dt,
      Math.max(80, config.rearTransitionMs / 3),
    );
    // Close enough is exact, so a still look is truly still.
    if (Math.abs(this.amount - this.amountTarget) < settledAmount)
      this.amount = this.amountTarget;
    if (Math.abs(this.level - this.levelTarget) < this.levelTarget * 0.002)
      this.level = this.levelTarget;
    let reacting = false;
    const reactive = this.options.reactive;
    if (reactive && this.mode === 'music') {
      this.lamp.setMode(this.reactiveProfile());
      this.lamp.advance(reactive.feed, now);
      reacting = this.lamp.active && this.palette !== null;
    }
    this.reacting = reacting;
    if (this.scene) {
      renderRearScene(
        this.scene,
        this.motionMs,
        this.amount,
        this.level,
        this.positions,
        reacting ? this.calm : this.target,
      );
      if (reacting)
        this.lamp.renderBar(
          this.calm,
          this.positions,
          this.palette!,
          this.target,
        );
    } else fillFrame(this.solid[0], this.solid[1], this.solid[2], this.target);
    const fade =
      this.fadeMs > 0 ? Math.min(1, (now - this.fadeStart) / this.fadeMs) : 1;
    if (fade < 1) mixFrames(this.from, this.target, ease(fade), this.out);
    else this.out.set(this.target);

    const settled =
      fade >= 1 &&
      Math.abs(this.amount) < settledAmount &&
      this.amountTarget === 0 &&
      Math.abs(this.level - this.levelTarget) < this.levelTarget * 0.002 + 1e-5;
    if (this.key === 'solid' && settled) {
      // Back at the solid colour: stop, and the lamp times the stream out
      // onto the same colour.
      this.send(now);
      this.stopStreaming();
      this.note({ kind: 'none', reason: 'handed back' });
      return;
    }
    const moving = !settled || reacting;
    if (moving || now - this.lastSentAt >= stillRefreshMs - 1) this.send(now);
    if (!output.streamReady()) {
      this.stopStreaming();
      return;
    }
    this.arm(
      reacting
        ? reactiveFrameMs
        : moving
          ? 1000 / config.music.fps
          : stillRefreshMs,
    );
  }

  private send(now: number): void {
    if (this.options.output.sendRearFrame(this.out, streamTimeoutS))
      this.lastSentAt = now;
  }
}

function approach(
  value: number,
  target: number,
  dtMs: number,
  tauMs: number,
): number {
  const next = target + (value - target) * Math.exp(-dtMs / tauMs);
  return Math.abs(next - target) < 1e-6 ? target : next;
}

const ease = (t: number) => t * t * (3 - 2 * t);
