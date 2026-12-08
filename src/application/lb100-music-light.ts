import type { ArtworkLight } from '../core/artwork-light.js';
import { isHumanActor } from '../core/automation-holds.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import { kelvinToRgb, type Rgb } from '../core/lamp15.js';
import {
  applyZone,
  MusicLamp,
  preparePalette,
  SupplyStepGuard,
  type LampTuning,
  type MusicFeed,
  type MusicModeName,
  type MusicPalette,
} from '../core/music-light/index.js';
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
  /** The playing track's artwork look (its colours are the programs' palette). */
  music?: {
    current(state: RoomState): { light: ArtworkLight | null };
    subscribe(listener: () => void): () => void;
  };
  /** The computer's music, the mode to show it with and the lamp's tuning. */
  reactive: {
    feed: MusicFeed;
    /** Called after each datagram. */
    subscribe(listener: () => void): () => void;
    profile(): MusicModeName;
    tuning?: Partial<LampTuning>;
  };
  /** Summed linear drive where the strip's supply steps up; 0 = no guard. */
  supplyStep: number;
  /** True while Lugn asks the computer to run its screen ambilight on the strip. */
  screenAmbilight?: () => boolean;
  onDecision?: (message: string) => void;
};

/** Frames while the music moves the light. */
const frameMs = 10;
/** The strip falls back to its own colour this long after the last frame. */
const streamTimeoutS = 1;
/** Warm and cold white points of the strip's white channels (defaults). */
const warmK = 2700;
const coldK = 6500;

/**
 * Lets the LB100's music light follow the music. It only ever adds to a strip
 * Lugn already has on: the colour Lugn set (Dynamisk's music colour, a
 * scene's colour) is the base, and the mode (core/music-light) swells it on
 * the beat, accents it or steps it through the artwork's colours, as one
 * zone. It streams only while the computer sends music, the strip is on and
 * answers, nobody else streams (the screen ambilight), the room is not empty
 * and nobody set the colour by hand. When the music stops the light fades
 * out over a second and the stream ends; the strip then times out onto the
 * same colour.
 */
export class Lb100MusicLightController {
  private readonly lamp: MusicLamp;
  private readonly guard: SupplyStepGuard;
  private readonly unsubscribers: Array<() => void> = [];
  private timer: TimerHandle | undefined;
  private streaming = false;
  private lastDecision = '';
  private base: number[] = [0, 0, 0, 0, 0];
  private white = false;
  private palette: MusicPalette | null = null;
  private paletteKey: unknown = null;
  private readonly frame: number[] = [0, 0, 0, 0, 0];
  private readonly colour: number[] = [0, 0, 0];
  private disposed = false;

  constructor(private readonly options: Lb100MusicOptions) {
    this.lamp = new MusicLamp(options.reactive.tuning);
    this.guard = new SupplyStepGuard(options.supplyStep);
    this.unsubscribers.push(
      options.engine.stream.subscribe(() => this.evaluate()),
      options.reactive.subscribe(() => this.onDatagram()),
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

  /** True while Lugn's music stream drives the strip. */
  get active(): boolean {
    return this.streaming;
  }

  private onDatagram(): void {
    if (this.disposed || this.streaming) return;
    const { clock, reactive } = this.options;
    const mode = reactive.profile();
    if (mode === 'album' || !reactive.feed.live(clock.monotonicNow())) return;
    if (this.blocked()) return;
    this.streaming = true;
    this.note(`beat stream on (${mode})`);
    this.tick();
  }

  /** Re-checks after a lamp, scene or artwork change. */
  evaluate(): void {
    if (this.disposed || !this.streaming) return;
    const blocked = this.blocked();
    if (blocked) this.stop(blocked);
  }

  /** Why the strip must not get the music now, or null. */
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
    let fallback: [number, number, number];
    if (lamp.observed.rgb) {
      this.white = false;
      fallback = directionOf(lamp.observed.rgb);
      this.base = [...fallback.map((v) => v * level), 0, 0];
    } else if (lamp.observed.colorTemperature !== undefined) {
      const kelvin = lamp.observed.colorTemperature;
      const cold =
        (1e6 / Math.max(warmK, Math.min(coldK, kelvin)) - 1e6 / warmK) /
        (1e6 / coldK - 1e6 / warmK);
      this.white = true;
      this.base = [0, 0, 0, level * cold, level * (1 - cold)];
      // Colours on a white base come from the artwork, or the white's tint.
      fallback = directionOf(kelvinToRgb(kelvin));
    } else return 'colour unknown';
    const light = music?.current(state).light ?? null;
    const key = light ?? fallback.join(',');
    if (key !== this.paletteKey || !this.palette) {
      this.paletteKey = key;
      const tuning = this.options.reactive.tuning ?? {};
      this.palette = preparePalette(
        light ? light.scene.stops.map((stop) => stop.lab) : [],
        {
          ...(tuning.saturation !== undefined
            ? { saturation: tuning.saturation }
            : {}),
          ...(tuning.hueShiftDeg !== undefined
            ? { hueShiftDeg: tuning.hueShiftDeg }
            : {}),
        },
        fallback,
      );
    }
    return null;
  }

  private tick(): void {
    if (this.disposed || !this.streaming) return;
    const now = this.options.clock.monotonicNow();
    const blocked = this.blocked();
    if (blocked) {
      this.stop(blocked);
      return;
    }
    const mode = this.options.reactive.profile();
    this.lamp.setMode(mode);
    this.lamp.advance(this.options.reactive.feed, now);
    if (mode === 'album' || !this.lamp.active) {
      this.stop(mode === 'album' ? 'mode album' : 'music stopped');
      return;
    }
    const zone = this.lamp.renderZone(this.palette!);
    if (this.white) {
      // The white swells as a whole; colours the mode mixes in replace part
      // of it with the same level.
      const level = this.base[3]! + this.base[4]!;
      const k = zone.factor;
      const m = zone.mix;
      this.frame[0] = Math.min(1, zone.colour[0] * level * k * m);
      this.frame[1] = Math.min(1, zone.colour[1] * level * k * m);
      this.frame[2] = Math.min(1, zone.colour[2] * level * k * m);
      this.frame[3] = Math.min(1, this.base[3]! * k * (1 - m));
      this.frame[4] = Math.min(1, this.base[4]! * k * (1 - m));
    } else {
      applyZone(
        [this.base[0]!, this.base[1]!, this.base[2]!],
        zone,
        this.colour,
      );
      this.frame[0] = this.colour[0]!;
      this.frame[1] = this.colour[1]!;
      this.frame[2] = this.colour[2]!;
      this.frame[3] = 0;
      this.frame[4] = 0;
    }
    this.applyGuard();
    if (!this.options.output.sendFrame(this.frame, streamTimeoutS)) {
      this.stop('strip not streamable');
      return;
    }
    this.arm(frameMs);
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
