import type { ArtworkLight } from '../core/artwork-light.js';
import { isHumanActor } from '../core/automation-holds.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import { kelvinToRgb, type Rgb } from '../core/lamp15.js';
import {
  modulateZone,
  MusicReactor,
  paletteFromLab,
  SupplyStepGuard,
  type MusicFeatures,
  type MusicProfile,
} from '../core/music-reactive.js';
import { srgbToLinear } from '../core/rear-light.js';
import type { RoomState } from '../core/schemas.js';

/** The parts of the LB100 controller this needs. */
export type Lb100StreamOutput = {
  streamReady(): boolean;
  sendFrame(channels: ArrayLike<number>, timeoutS?: number): boolean;
};

export type Lb100MusicOptions = {
  clock: Clock;
  engine: {
    readonly state: RoomState;
    readonly stream: { subscribe(listener: () => void): () => void };
  };
  output: Lb100StreamOutput;
  /** The Lugn light the strip is. */
  target: string;
  /** The playing track's artwork look (its colours are disco's palette). */
  music?: {
    current(state: RoomState): { light: ArtworkLight | null };
    subscribe(listener: () => void): () => void;
  };
  reactive: {
    subscribe(listener: (features: MusicFeatures) => void): () => void;
    profile(): MusicProfile;
  };
  /** Summed linear drive where the strip's supply steps up; 0 = no guard. */
  supplyStep: number;
  /** True while Lugn asks the computer to run its screen ambilight on the strip. */
  screenAmbilight?: () => boolean;
  onDecision?: (message: string) => void;
};

/** Frames at most this often, but at once on a kick. */
const frameMs = 10;
/** While the beat still moves the light, frames keep coming this often. */
const idleFrameMs = 20;
/** The strip falls back to its own colour this long after the last frame. */
const streamTimeoutS = 1;
/** Warm and cold white points of the strip's white channels (defaults). */
const warmK = 2700;
const coldK = 6500;

/**
 * Lets the LB100's music light follow the beat. It only ever adds to a strip
 * Lugn already has on: the colour Lugn set (Dynamisk's music colour, a
 * scene's colour) is the base, and the profile pulses it, flashes it or, for
 * disco, steps it through the artwork's colours. It streams only while the
 * computer measures music, the strip is on and answers, nobody else streams
 * (the screen ambilight), the room is not empty and nobody set the colour by
 * hand. When the music stops the beat fades out over a second and the
 * stream ends; the strip then times out onto the same colour.
 */
export class Lb100MusicLightController {
  private readonly reactor = new MusicReactor();
  private readonly guard: SupplyStepGuard;
  private readonly unsubscribers: Array<() => void> = [];
  private timer: TimerHandle | undefined;
  private streaming = false;
  private lastSentAt = -Infinity;
  private lastDecision = '';
  private base: number[] = [0, 0, 0, 0, 0];
  private white = false;
  private palette: Array<[number, number, number]> = [];
  private readonly frame: number[] = [0, 0, 0, 0, 0];
  private readonly colour: number[] = [0, 0, 0];
  private disposed = false;

  constructor(private readonly options: Lb100MusicOptions) {
    this.guard = new SupplyStepGuard(options.supplyStep);
    this.unsubscribers.push(
      options.engine.stream.subscribe(() => this.evaluate()),
      options.reactive.subscribe((features) => this.onFeatures(features)),
    );
    if (options.music)
      this.unsubscribers.push(options.music.subscribe(() => this.evaluate()));
  }

  dispose(): void {
    this.disposed = true;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** True while Lugn's beat stream drives the strip. */
  get active(): boolean {
    return this.streaming;
  }

  private onFeatures(features: MusicFeatures): void {
    if (this.disposed) return;
    this.reactor.profile = this.options.reactive.profile();
    this.reactor.observe(features);
    const blocked = this.blocked();
    if (blocked) {
      this.stop(blocked);
      return;
    }
    if (!this.streaming) {
      if (features.silent || this.reactor.profile === 'album') return;
      this.streaming = true;
      this.note(`beat stream on (${this.reactor.profile})`);
    }
    const now = this.options.clock.monotonicNow();
    const kick = features.onset[0] > 0 || features.onset[2] > 0;
    if (kick || now - this.lastSentAt >= frameMs) this.tick();
  }

  /** Re-checks after a lamp, scene or artwork change. */
  evaluate(): void {
    if (this.disposed || !this.streaming) return;
    const blocked = this.blocked();
    if (blocked) this.stop(blocked);
  }

  /** Why the strip must not get the beat now, or null. */
  private blocked(): string | null {
    const { engine, output, target, music } = this.options;
    const state = engine.state;
    const lamp = state.lighting.devices[target];
    if (
      !lamp ||
      lamp.availability === 'unavailable' ||
      lamp.observed.power !== true ||
      lamp.effectiveDesired.power === false
    )
      return 'strip off';
    if (this.options.screenAmbilight?.()) return 'screen ambilight';
    if (!output.streamReady()) return 'strip not streamable';
    if (state.presence.state === 'confirmed_empty') return 'room empty';
    const owner = lamp.ownership.rgb ?? lamp.ownership.colorTemperature;
    if (owner?.kind === 'override' && isHumanActor(owner.actor))
      return 'colour set by hand';
    const brightness =
      lamp.observed.brightness ?? lamp.effectiveDesired.brightness ?? 100;
    const level = Math.max(0, Math.min(1, brightness / 100));
    if (lamp.observed.rgb) {
      this.white = false;
      this.base = [
        ...directionOf(lamp.observed.rgb).map((v) => v * level),
        0,
        0,
      ];
    } else if (lamp.observed.colorTemperature !== undefined) {
      const kelvin = lamp.observed.colorTemperature;
      const cold =
        (1e6 / Math.max(warmK, Math.min(coldK, kelvin)) - 1e6 / warmK) /
        (1e6 / coldK - 1e6 / warmK);
      this.white = true;
      this.base = [0, 0, 0, level * cold, level * (1 - cold)];
      // Disco takes its colour from the white's tint when there is no artwork.
      this.whiteTint = directionOf(kelvinToRgb(kelvin));
    } else return 'colour unknown';
    const light = music?.current(state).light ?? null;
    this.palette = light ? paletteFromLab(light.scene.stops) : [];
    return null;
  }

  private whiteTint: [number, number, number] = [1, 1, 1];

  private tick(): void {
    if (this.disposed || !this.streaming) return;
    const now = this.options.clock.monotonicNow();
    this.reactor.profile = this.options.reactive.profile();
    this.reactor.advance(now);
    const profile = this.reactor.profile;
    if (!this.reactor.active || profile === 'album') {
      this.stop(profile === 'album' ? 'profile album' : 'music stopped');
      return;
    }
    const level = this.white
      ? this.base[3]! + this.base[4]!
      : Math.max(this.base[0]!, this.base[1]!, this.base[2]!);
    if (this.white) {
      // Disco on a white base: the artwork's colours (or the white's tint).
      if (profile === 'disco') {
        const palette =
          this.palette.length > 0 ? this.palette : [this.whiteTint];
        const c = palette[this.reactor.colourIndex % palette.length]!;
        const live = this.reactor.liveness;
        modulateZone(
          profile,
          this.reactor,
          [c[0] * level, c[1] * level, c[2] * level],
          palette,
          this.colour,
        );
        this.frame[0] = this.colour[0]! * live;
        this.frame[1] = this.colour[1]! * live;
        this.frame[2] = this.colour[2]! * live;
        this.frame[3] = this.base[3]! * (1 - live);
        this.frame[4] = this.base[4]! * (1 - live);
      } else {
        // The white swells and flashes as a whole.
        modulateZone(
          profile,
          this.reactor,
          [level, level, level],
          [],
          this.colour,
        );
        const k = level > 1e-6 ? this.colour[0]! / level : 0;
        this.frame[0] = 0;
        this.frame[1] = 0;
        this.frame[2] = 0;
        this.frame[3] = Math.min(1, this.base[3]! * k);
        this.frame[4] = Math.min(1, this.base[4]! * k);
      }
    } else {
      modulateZone(
        profile,
        this.reactor,
        [this.base[0]!, this.base[1]!, this.base[2]!],
        this.palette,
        this.colour,
      );
      this.frame[0] = this.colour[0]!;
      this.frame[1] = this.colour[1]!;
      this.frame[2] = this.colour[2]!;
      this.frame[3] = 0;
      this.frame[4] = 0;
    }
    this.applyGuard();
    if (this.options.output.sendFrame(this.frame, streamTimeoutS))
      this.lastSentAt = now;
    else {
      this.stop('strip not streamable');
      return;
    }
    this.arm(idleFrameMs);
  }

  /** The supply guard on all five channels together. */
  private applyGuard(): void {
    const sum =
      this.frame[0]! +
      this.frame[1]! +
      this.frame[2]! +
      this.frame[3]! +
      this.frame[4]!;
    const probe = [sum, 0, 0];
    this.guard.apply(probe);
    const k = sum > 1e-6 ? probe[0]! / sum : 0;
    if (sum <= 1e-6) {
      // Black while the supply is high: a dim warm white holds it there.
      this.frame[4] = probe[0]!;
      return;
    }
    for (let c = 0; c < 5; c++) this.frame[c] = Math.min(1, this.frame[c]! * k);
  }

  private arm(delayMs: number): void {
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = this.options.clock.setTimeout(() => {
      this.timer = undefined;
      this.tick();
    }, delayMs);
  }

  private stop(reason: string): void {
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.streaming) return;
    this.streaming = false;
    // The strip times the stream out onto its own colour within a second.
    this.note(`beat stream off (${reason})`);
  }

  private note(message: string): void {
    const line = `LB100 ${message}`;
    if (line === this.lastDecision) return;
    this.lastDecision = line;
    this.options.onDecision?.(line);
  }
}

/** A colour's linear direction (largest channel 1). */
function directionOf(rgb: Rgb): [number, number, number] {
  const lin = [
    srgbToLinear(rgb[0]),
    srgbToLinear(rgb[1]),
    srgbToLinear(rgb[2]),
  ];
  const peak = Math.max(lin[0]!, lin[1]!, lin[2]!);
  return peak > 1e-6
    ? [lin[0]! / peak, lin[1]! / peak, lin[2]! / peak]
    : [0, 0, 0];
}
