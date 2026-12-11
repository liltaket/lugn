import { z } from 'zod';
import type { Clock, TimerHandle } from '../core/clock.js';
import {
  LAMP15_CONTROL_PORT,
  LAMP15_DRGB16_BYTES,
  LAMP15_REAR_LEDS,
  LAMP15_STREAM_PORT,
  decodeDialEvent,
  decodeStatus,
  encodeDrgb16,
  encodeRearOff,
  encodeRearSolid,
  encodeSetFront,
  encodeStatusRequest,
  frontPercent,
  frontPermille,
  kelvinToRgb,
  rearSolidBytes,
  rearSolidValues,
  type Lamp15DialEvent,
  type Lamp15DialGesture,
  type Lamp15Status,
  type Rgb,
} from '../core/lamp15.js';
import {
  SemanticLightingIdSchema,
  SemanticMusicIdSchema,
  type LightingValues,
} from '../core/schemas.js';
import type {
  LightingCommand,
  LightingObservation,
} from './simulated-lighting.js';

const TransitionSchema = z.number().int().min(0).max(10_000);
const ParameterSchema = z.number().finite().min(0).max(100_000);
/** Firmware runtime parameters by the firmware's parameter names (RAM only on the lamp). */
const parameters = <const Keys extends readonly string[]>(keys: Keys) =>
  z
    .object(
      Object.fromEntries(keys.map((key) => [key, ParameterSchema.optional()])),
    )
    .strict() as unknown as z.ZodType<Partial<Record<Keys[number], number>>>;

export const Lamp15MusicConfigSchema = z
  .object({
    /** Music mode on the rear; the Hub setting can switch it off at runtime. */
    enabled: z.boolean().default(true),
    /** Motion speed; 1 is calm, 0.5 half as fast. */
    speed: z.number().min(0.25).max(3).default(1),
    /** How far the colours move (0 = a still gradient). */
    intensity: z.number().min(0).max(1).default(0.7),
    /** Light relative to the rear's own Lugn brightness. */
    brightness: z.number().min(0.1).max(1).default(1),
    /** Light kept while paused, relative to playing. */
    pausedLevel: z.number().min(0).max(1).default(0.45),
    /** Frames per second while moving (a still look is refreshed twice a second). */
    fps: z.number().int().min(10).max(40).default(25),
    /** Scenes during which the rear keeps its plain colour. */
    excludeScenes: z
      .array(z.string().regex(/^scene\.[a-z0-9_.-]+$/))
      .default([]),
  })
  .strict();

const SceneIdSchema = z.string().regex(/^scene\.[a-z0-9][a-z0-9._-]*$/);

/** The wireless dial as a whole-room control (firmware 1.2.0). */
export const Lamp15DialConfigSchema = z
  .object({
    /** `false`: Lugn still counts the dial's events but acts on none. */
    enabled: z.boolean().default(true),
    /**
     * `music`: a turn sets the volume, a press plays or pauses, a double press
     * skips to the next track, press and turn sets the brightness. `lights`:
     * a turn sets the brightness, press and turn browses the scenes, a press
     * turns the room off or on. A long press selects `longPressScene` in both.
     */
    layout: z.enum(['music', 'lights']).default('music'),
    /** Volume change per detent of a turn, in percentage points (music). */
    volumeStep: z.number().int().min(1).max(10).default(2),
    /**
     * A second press within this many ms is a double press (music): a single
     * press waits this long before it plays or pauses.
     */
    doublePressMs: z.number().int().min(150).max(800).default(300),
    /** The music player the dial controls; the first configured one if absent. */
    musicTarget: SemanticMusicIdSchema.optional(),
    /** Brightness change per detent of a turn, in percentage points. */
    brightnessStep: z.number().int().min(1).max(25).default(5),
    /**
     * Fade of each brightness change of a turn, in ms; 0 switches at once.
     * About one change interval, so the steps blend while the light keeps up.
     */
    turnFadeMs: z.number().int().min(0).max(400).default(100),
    /** Detents of a press-and-turn per scene step: 1 is the most sensitive. */
    sceneDetentsPerStep: z.number().int().min(1).max(4).default(2),
    /** Scene a press turns a dark room on with. */
    pressScene: SceneIdSchema.default('scene.dynamic'),
    /** Scene a long press selects. */
    longPressScene: SceneIdSchema.default('scene.dynamic'),
  })
  .strict();

export const Lamp15ConfigSchema = z
  .object({
    /**
     * IPv4 address tried first. Optional: the lamp is found by a broadcast
     * status request, again whenever it stops answering (its DHCP address
     * may change).
     */
    host: z.ipv4().optional(),
    /** Look for the lamp by broadcast when `host` does not answer. */
    discover: z.boolean().default(true),
    /**
     * Two missed polls start a search; when nothing answers, the Home
     * Assistant fallback takes over.
     */
    pollMs: z.number().int().min(1_000).max(60_000).default(5_000),
    front: z
      .object({
        target: SemanticLightingIdSchema,
        /** Fade of an ordinary change; `immediate` commands use 0. */
        transitionMs: TransitionSchema.default(500),
        /** Permille at 1 %: the dimmest stable glow (warm only below 100). */
        minPermille: z.number().int().min(1).max(999).default(1),
        maxPermille: z.number().int().min(2).max(1000).default(1000),
        /** 2.2: Lugn's percentage is linear light; 1: straight permille. */
        gamma: z.number().min(1).max(3).default(2.2),
      })
      .strict(),
    rear: z
      .object({
        target: SemanticLightingIdSchema,
        transitionMs: TransitionSchema.default(500),
        /** Light at Lugn's 100 %, in percent of the bar's maximum. */
        maxBrightness: z.number().int().min(1).max(100).default(100),
        /** The wire starts at the right end as mounted. */
        flip: z.boolean().default(true),
        /**
         * Spread one accent colour as a gentle gradient: `automatic` for colours
         * Lugn picks itself (Dynamisk), `always` also for scene and manual
         * colours, `off` never.
         */
        multiColour: z
          .enum(['off', 'automatic', 'always'])
          .default('automatic'),
      })
      .strict(),
    /** Pushed after Lugn first reaches the lamp and after every lamp reboot. */
    boot: z
      .object({
        profile: z
          .object({
            name: z.enum(['perf', 'quality']).optional(),
            dither: z.number().int().min(0).max(1).optional(),
            dither_floor: z.number().int().min(0).max(128).optional(),
            dither_max: z.number().int().min(0).max(255).optional(),
            rise_ms: z.number().int().min(0).max(2000).optional(),
            fall_ms: z.number().int().min(0).max(2000).optional(),
            tick_hz: z.number().int().min(100).max(400).optional(),
            /**
             * The lamp's fade curve for timed changes (firmware 1.1.0):
             * `smooth` (the firmware default) eases in and out, `linear` is
             * the older straight ramp. Loading a profile keeps it.
             */
            fade: z.enum(['smooth', 'linear']).optional(),
          })
          .strict()
          .optional(),
        calib: parameters([
          'cw_gain',
          'ww_gain',
          'cold_k',
          'warm_k',
          'lum_norm',
          'total_cap',
          'cw_cap',
          'ww_cap',
        ] as const).optional(),
        front: parameters([
          'period_us',
          'period_win_pm',
          'd0_cw',
          'd0_ww',
          'floor_us',
          'knee_lo_pm',
          'knee_hi_pm',
          'split_on_us',
          'split_off_us',
          'kick_ms',
          'kick_us',
          'rail_settle_us',
          'rail_hold_ms',
        ] as const).optional(),
        back: parameters([
          'max_pm',
          'budget_ma',
          'ma_per_ch',
        ] as const).optional(),
      })
      .strict()
      .default({}),
    music: Lamp15MusicConfigSchema.default(Lamp15MusicConfigSchema.parse({})),
    dial: Lamp15DialConfigSchema.default(Lamp15DialConfigSchema.parse({})),
    /**
     * The screen ambilight on the desk computer asks Lugn whether it should
     * run (`GET /api/lamp15/ambilight` on the display server, which must be
     * configured). See docs/LIGHTING.md for the decision.
     */
    ambilight: z
      .object({
        /** Environment variable holding the bearer token (at least 16 characters). */
        tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
        /** A new request must hold this long before it is answered. */
        enterMs: z.number().int().min(0).max(60_000).default(3_000),
        /** A request ends only after its reason has been gone this long. */
        leaveMs: z.number().int().min(0).max(300_000).default(15_000),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((config, context) => {
    if (config.host === undefined && !config.discover)
      context.addIssue({
        code: 'custom',
        path: ['host'],
        message: 'Without discovery the lamp needs a host',
      });
    if (config.front.target === config.rear.target)
      context.addIssue({
        code: 'custom',
        path: ['rear', 'target'],
        message: 'The front and rear need different lighting targets',
      });
    if (config.front.minPermille >= config.front.maxPermille)
      context.addIssue({
        code: 'custom',
        path: ['front', 'minPermille'],
        message: 'minPermille must be below maxPermille',
      });
  });
export type Lamp15Config = z.input<typeof Lamp15ConfigSchema>;
export type ResolvedLamp15Config = z.output<typeof Lamp15ConfigSchema>;

/** Device I/O, injectable for tests. Replies arrive through `onReply`. */
export interface Lamp15Transport {
  send(address: string, port: number, bytes: Uint8Array): void;
  /** Every datagram received, with the IPv4 address that sent it. */
  onReply(listener: (bytes: Uint8Array, address: string) => void): () => void;
  /** HTTP POST to the lamp (path with query); resolves false on any failure. */
  post(address: string, path: string): Promise<boolean>;
  /** Where a discovery request goes: the limited and the subnet broadcasts. */
  broadcastAddresses(): string[];
  close(): void;
}

export type Lamp15Link = 'unknown' | 'native' | 'down';

/** The native lamp did not answer: the caller may use its fallback. */
export class Lamp15UnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Lamp15UnreachableError';
  }
}

const replyTimeoutMs = 300;
/** How long a broadcast search collects replies. */
const discoveryWindowMs = 400;
/** A stream Lugn sent within this window is Lugn's own. */
const ownStreamMs = 3_000;
const provenance = {
  actor: { type: 'home_assistant' as const },
  source: 'lamp15.status',
};
/**
 * A dial counter in a status reply ahead of the events received is counted
 * as missed only once it has stayed ahead this long: the event datagram and
 * the status reply leave the lamp from different sockets.
 */
const dialMissGraceMs = 1_000;

/**
 * A new wireless dial event, after deduplication: `receivedAt` on the wall
 * clock, `arrivedAt` monotonic (ms) for measuring what follows it.
 */
export type Lamp15DialInput = Lamp15DialEvent & {
  receivedAt: number;
  arrivedAt: number;
};

/** What Lugn has seen of the wireless dial since it started. */
export type Lamp15DialStats = {
  /** New events received. */
  events: number;
  /** Events the counter says the lamp sent but Lugn never received. */
  missed: number;
  last: Lamp15DialGesture | null;
  /** Wall-clock ms of the last event received. */
  lastAt: number | null;
};

type RearLook = {
  rgb?: Rgb;
  colorTemperature?: number;
  brightness: number;
};

/**
 * Drives the lamp15 monitor light bar's native firmware: the front white over
 * SET_FRONT, the rear's solid colour over SET_REAR_SOLID/REAR_OFF, state from
 * the STATUS reply, and realtime rear frames for the rear light controller.
 * Reports `unavailable` and hands over to the fallback when the lamp stops
 * answering (a reset before the firmware has confirmed itself boots stock).
 */
export class Lamp15Controller {
  private linkState: Lamp15Link = 'unknown';
  /** Where the lamp answers now; null until it is found. */
  private address: string | null;
  private seq = 0;
  private readonly waiting = new Map<
    number,
    { address: string; resolve: (status: Lamp15Status) => void }
  >();
  /** Replies to a broadcast search, by sender. */
  private search: { seq: number; replies: Map<string, Lamp15Status> } | null =
    null;
  private searching: Promise<string | null> | null = null;
  private readonly unsubscribeReplies: () => void;
  private pollTimer: TimerHandle | undefined;
  private polling = false;
  private misses = 0;
  private lastUptime: number | null = null;
  private status: Lamp15Status | null = null;
  /** Bumped by every command so an older poll reply cannot overwrite it. */
  private commandGeneration = 0;
  private readonly generations = new Map<string, number>();
  private readonly writes = new Map<string, Promise<void>>();
  private frontSent: { permille: number; percent: number } | undefined;
  private frontKelvin: { requested: number; applied: number } | undefined;
  private rearLook: RearLook = { brightness: 100 };
  private rearSent: { bytes: Rgb; look: RearLook } | undefined;
  private rearOn = false;
  private lastStreamAt = -Infinity;
  private readonly emitted = new Map<string, string>();
  private readonly packets = [
    new Uint8Array(LAMP15_DRGB16_BYTES),
    new Uint8Array(LAMP15_DRGB16_BYTES),
  ];
  private packetIndex = 0;
  private readonly scaled = new Float32Array(LAMP15_REAR_LEDS * 3);
  private closed = false;
  private readonly dialListeners = new Set<(event: Lamp15DialInput) => void>();
  /** The newest dial counter Lugn has accounted for; null before 1.2.0. */
  private dialSeq: number | null = null;
  /** A status counter ahead of `dialSeq`, and when it was first seen. */
  private dialAhead: { seq: number; at: number } | null = null;
  private dialStats: Lamp15DialStats | null = null;

  constructor(
    readonly config: ResolvedLamp15Config,
    private readonly transport: Lamp15Transport,
    private readonly clock: Clock,
    private readonly emit: (observation: LightingObservation) => void,
    private readonly onLinkChange: (link: Lamp15Link) => void = () => undefined,
    private readonly log: (message: string) => void = () => undefined,
  ) {
    this.address = config.host ?? null;
    this.unsubscribeReplies = transport.onReply((bytes, address) => {
      if (bytes[2] === 0x85) {
        this.receiveDial(bytes, address);
        return;
      }
      const status = decodeStatus(bytes);
      if (!status) return;
      if (this.search?.seq === status.seq) {
        this.search.replies.set(address, status);
        return;
      }
      const waiting = this.waiting.get(status.seq);
      // A reply from anywhere else is not the answer to this request.
      if (!waiting || waiting.address !== address) return;
      this.waiting.delete(status.seq);
      waiting.resolve(status);
    });
  }

  /** The address the lamp answers at, once known. */
  get host(): string | null {
    return this.address;
  }

  has(target: string): boolean {
    return (
      target === this.config.front.target || target === this.config.rear.target
    );
  }

  get targets(): string[] {
    return [this.config.front.target, this.config.rear.target];
  }

  get link(): Lamp15Link {
    return this.linkState;
  }

  /** Last status, for diagnostics. */
  get lastStatus(): Lamp15Status | null {
    return this.status;
  }

  /**
   * The wireless dial as seen so far; null until the lamp reports a dial
   * counter (firmware 1.2.0) or sends an event.
   */
  get dial(): Lamp15DialStats | null {
    return this.dialStats === null ? null : { ...this.dialStats };
  }

  /**
   * Each new wireless dial event, once (the lamp sends each twice) and only
   * from the lamp in use. Returns the unsubscribe.
   */
  onDial(listener: (event: Lamp15DialInput) => void): () => void {
    this.dialListeners.add(listener);
    return () => this.dialListeners.delete(listener);
  }

  /** Polls the lamp until `stop`; the first poll runs at once. */
  start(): void {
    if (this.polling || this.closed) return;
    this.polling = true;
    void this.poll();
  }

  stop(): void {
    this.polling = false;
    if (this.pollTimer !== undefined) this.clock.clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
  }

  close(): void {
    this.stop();
    this.closed = true;
    this.unsubscribeReplies();
    this.transport.close();
  }

  /** Forget in-flight feedback for a target (listeners went away). */
  invalidate(target: string): void {
    this.generations.set(target, (this.generations.get(target) ?? 0) + 1);
  }

  async dispatch(command: LightingCommand): Promise<void> {
    const target = command.target;
    if (target === this.config.front.target && command.values.rgb !== undefined)
      throw new Error('The lamp15 front light is white only');
    this.invalidate(target);
    const generation = this.generations.get(target)!;
    const previous = this.writes.get(target) ?? Promise.resolve();
    const write = previous
      .catch(() => undefined)
      .then(async () => {
        if (this.generations.get(target) !== generation) return;
        if (command.isCurrent && !command.isCurrent()) return;
        await this.execute(command);
      });
    this.writes.set(target, write);
    try {
      await write;
    } finally {
      if (this.writes.get(target) === write) this.writes.delete(target);
    }
  }

  /**
   * True while Lugn may stream the rear: the native firmware answers, the
   * rear is on, and no other sender (a computer's screen ambilight) is streaming.
   */
  streamReady(): boolean {
    if (this.linkState !== 'native' || !this.rearOn) return false;
    const foreign =
      this.status?.streamLive === true &&
      this.clock.now() - this.lastStreamAt > ownStreamMs;
    return !foreign;
  }

  /**
   * Sends one rear frame (linear light, physical left to right) with a
   * `timeoutS` after which the lamp falls back to its solid colour by itself.
   * Returns false without sending when streaming is not allowed now.
   */
  sendRearFrame(frame: Float32Array, timeoutS = 2): boolean {
    if (!this.streamReady()) return false;
    let source = frame;
    const max = this.config.rear.maxBrightness / 100;
    if (max < 1) {
      for (let index = 0; index < this.scaled.length; index++)
        this.scaled[index] = frame[index]! * max;
      source = this.scaled;
    }
    // Two buffers: the previous datagram may still be queued in the socket.
    this.packetIndex ^= 1;
    const packet = this.packets[this.packetIndex]!;
    encodeDrgb16(source, timeoutS, this.config.rear.flip, packet);
    this.transport.send(this.address!, LAMP15_STREAM_PORT, packet);
    this.lastStreamAt = this.clock.now();
    return true;
  }

  private async execute(command: LightingCommand): Promise<void> {
    const target = command.target;
    const isFront = target === this.config.front.target;
    const values = command.values;
    const off = values.power === false || values.brightness === 0;
    const transitionMs = command.immediate
      ? 0
      : (command.transitionMs ??
        (isFront
          ? this.config.front.transitionMs
          : this.config.rear.transitionMs));
    this.commandGeneration++;
    let build: (seq: number) => Uint8Array;
    let after: () => void = () => undefined;
    if (isFront) {
      const curve = this.config.front;
      const permille =
        !off && values.brightness !== undefined
          ? frontPermille(values.brightness, curve)
          : undefined;
      const kelvin =
        !off && values.colorTemperature !== undefined
          ? Math.min(6500, Math.max(2700, values.colorTemperature))
          : undefined;
      build = (seq) =>
        encodeSetFront(
          {
            on: !off,
            ...(permille === undefined ? {} : { permille }),
            ...(kelvin === undefined ? {} : { kelvin }),
          },
          transitionMs,
          seq,
        );
      after = () => {
        if (permille !== undefined)
          this.frontSent = { permille, percent: values.brightness! };
        if (kelvin !== undefined)
          this.frontKelvin = {
            requested: values.colorTemperature!,
            applied: kelvin,
          };
      };
    } else if (off) {
      // End Lugn's own stream with the fade; leave another sender's alone.
      const endStream = this.clock.now() - this.lastStreamAt < ownStreamMs;
      this.rearOn = false;
      build = (seq) => encodeRearOff(endStream, transitionMs, seq);
    } else {
      const look: RearLook = {
        ...(values.rgb !== undefined
          ? { rgb: values.rgb }
          : values.colorTemperature !== undefined
            ? { colorTemperature: values.colorTemperature }
            : this.rearLook.rgb !== undefined
              ? { rgb: this.rearLook.rgb }
              : this.rearLook.colorTemperature !== undefined
                ? { colorTemperature: this.rearLook.colorTemperature }
                : { colorTemperature: 4000 }),
        brightness: values.brightness ?? this.rearLook.brightness,
      };
      const bytes = rearSolidBytes(
        look.rgb ?? kelvinToRgb(look.colorTemperature!),
        look.brightness,
        this.config.rear.maxBrightness,
      );
      build = (seq) => encodeRearSolid(bytes, transitionMs, seq);
      after = () => {
        this.rearLook = look;
        this.rearSent = { bytes, look };
      };
    }
    let status = this.address ? await this.request(this.address, build) : null;
    // The lamp may have a new address: look for it once before giving up.
    if (!status && (await this.rediscover()))
      status = await this.request(this.address!, build);
    if (!status) {
      this.goDown(`no reply to a command for ${target}`);
      throw new Lamp15UnreachableError(
        `lamp15 did not answer a command for ${target}`,
      );
    }
    if (status.result !== 0)
      throw new Error(
        `lamp15 rejected a command for ${target} (result ${status.result})`,
      );
    after();
    this.accept(status, true);
    this.publish(target, status, command.id);
  }

  private nextSeq(): number {
    this.seq = (this.seq % 255) + 1;
    return this.seq;
  }

  /** Sends with a reply, retrying once (UDP may drop a datagram). */
  private async request(
    address: string,
    build: (seq: number) => Uint8Array,
  ): Promise<Lamp15Status | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.closed) return null;
      const seq = this.nextSeq();
      const status = await new Promise<Lamp15Status | null>((resolve) => {
        const timer = this.clock.setTimeout(() => {
          this.waiting.delete(seq);
          resolve(null);
        }, replyTimeoutMs);
        this.waiting.set(seq, {
          address,
          resolve: (reply) => {
            this.clock.clearTimeout(timer);
            resolve(reply);
          },
        });
        try {
          this.transport.send(address, LAMP15_CONTROL_PORT, build(seq));
        } catch {
          // A send error is a missing reply.
        }
      });
      if (status) return status;
    }
    return null;
  }

  /**
   * Finds the lamp again: the configured host first (when it is not the
   * address that just failed), then a broadcast status request. One search
   * runs at a time; true when the lamp answered somewhere.
   */
  private rediscover(): Promise<boolean> {
    this.searching ??= this.find().finally(() => {
      this.searching = null;
    });
    return this.searching.then((found) => {
      if (!found) return false;
      if (found !== this.address)
        this.log(
          this.address
            ? `lamp15 answers at a new address ${found} (was ${this.address})`
            : `lamp15 found at ${found}`,
        );
      this.address = found;
      return true;
    });
  }

  private async find(): Promise<string | null> {
    const hint = this.config.host;
    if (hint && hint !== this.address) {
      const status = await this.request(hint, encodeStatusRequest);
      if (status) return hint;
    }
    if (!this.config.discover || this.closed) return null;
    const seq = this.nextSeq();
    const replies = new Map<string, Lamp15Status>();
    this.search = { seq, replies };
    const packet = encodeStatusRequest(seq);
    const sendAll = () => {
      for (const address of this.transport.broadcastAddresses())
        try {
          this.transport.send(address, LAMP15_CONTROL_PORT, packet);
        } catch {
          // An interface without a route answers nothing.
        }
    };
    sendAll();
    // Once more half way, in case a datagram was lost.
    await new Promise<void>((resolve) =>
      this.clock.setTimeout(resolve, discoveryWindowMs / 2),
    );
    if (replies.size === 0) sendAll();
    await new Promise<void>((resolve) =>
      this.clock.setTimeout(resolve, discoveryWindowMs / 2),
    );
    if (this.search?.seq === seq) this.search = null;
    const chosen = chooseLamp([...replies.keys()], this.address, hint);
    if (replies.size > 1)
      this.log(
        `several lamp15 bars answered (${[...replies.keys()].sort(compareIpv4).join(', ')}); using ${chosen}`,
      );
    return chosen;
  }

  private async poll(): Promise<void> {
    if (!this.polling) return;
    const generation = this.commandGeneration;
    let status = this.address
      ? await this.request(this.address, encodeStatusRequest)
      : null;
    if (!this.polling) return;
    // Until the lamp has answered (or while it is down) a silent address is
    // searched for at once; a known-good one gets a second poll first.
    if (
      !status &&
      (this.address === null ||
        this.linkState !== 'native' ||
        ++this.misses >= 2)
    ) {
      if ((await this.rediscover()) && this.polling)
        status = await this.request(this.address!, encodeStatusRequest);
      if (!status) this.goDown('no reply to status polls or a search');
    }
    if (!this.polling) return;
    if (status) {
      this.misses = 0;
      const fresh = this.commandGeneration === generation;
      this.accept(status, fresh);
      if (fresh)
        for (const target of this.targets) this.publish(target, status);
    }
    if (this.polling)
      this.pollTimer = this.clock.setTimeout(
        () => void this.poll(),
        this.config.pollMs,
      );
  }

  /**
   * A 0x85 from the lamp in use: new when its counter is ahead of the last
   * one (a jump counts the events in between as missed, never replayed); the
   * second copy and anything older is dropped. Listeners run after the
   * bookkeeping and can never disturb the light path.
   */
  private receiveDial(bytes: Uint8Array, address: string): void {
    const arrivedAt = this.clock.monotonicNow();
    if (this.closed || address !== this.address) return;
    const event = decodeDialEvent(bytes);
    if (!event) return;
    const stats = (this.dialStats ??= {
      events: 0,
      missed: 0,
      last: null,
      lastAt: null,
    });
    if (this.dialSeq !== null) {
      const ahead = (event.seq - this.dialSeq) & 0xff;
      if (ahead === 0 || ahead >= 128) return;
      stats.missed += ahead - 1;
    }
    this.dialSeq = event.seq;
    this.dialAhead = null;
    const receivedAt = this.clock.now();
    stats.events++;
    stats.last = event.gesture;
    stats.lastAt = receivedAt;
    for (const listener of this.dialListeners)
      try {
        listener({ ...event, receivedAt, arrivedAt });
      } catch (error) {
        this.log(
          `lamp15 dial listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
  }

  /**
   * Follows the status reply's dial counter: a new boot (or first contact)
   * starts from it; a counter that stays ahead of the events received for
   * `dialMissGraceMs` counts the difference as missed.
   */
  private noteDialCounter(status: Lamp15Status, restart: boolean): void {
    if (status.dialSeq === null) return;
    this.dialStats ??= { events: 0, missed: 0, last: null, lastAt: null };
    const now = this.clock.monotonicNow();
    if (restart || this.dialSeq === null) {
      this.dialSeq = status.dialSeq;
      this.dialAhead = null;
      return;
    }
    const pending = this.dialAhead;
    if (pending && now - pending.at >= dialMissGraceMs) {
      const gap = (pending.seq - this.dialSeq) & 0xff;
      if (gap > 0 && gap < 128) {
        this.dialStats.missed += gap;
        this.dialSeq = pending.seq;
      }
      this.dialAhead = null;
    }
    // The oldest counter still ahead is the one that waits out the grace.
    const ahead = (status.dialSeq - this.dialSeq) & 0xff;
    if (ahead === 0 || ahead >= 128) this.dialAhead = null;
    else this.dialAhead ??= { seq: status.dialSeq, at: now };
  }

  /** Link and reboot bookkeeping for any status reply. */
  private accept(status: Lamp15Status, fresh: boolean): void {
    this.misses = 0;
    const rebooted =
      this.lastUptime !== null && status.uptimeS + 2 < this.lastUptime;
    const firstContact = this.linkState !== 'native';
    this.noteDialCounter(status, rebooted || firstContact);
    this.lastUptime = status.uptimeS;
    const wasConfirmed = this.status?.confirmed;
    this.status = status;
    if (
      !firstContact &&
      !rebooted &&
      wasConfirmed === false &&
      status.confirmed
    )
      this.log(`lamp15 native firmware ${status.firmware} confirmed itself`);
    if (fresh) this.rearOn = status.rearTarget.some((channel) => channel > 0);
    if (!firstContact && !rebooted) return;
    // The lamp's earlier state is gone (or came from the fallback): make the
    // next observation a recovery, never a manual change.
    this.emitted.clear();
    for (const target of this.targets)
      this.emit({
        target,
        values: {},
        availability: 'unavailable',
        observedAt: this.clock.now(),
        provenance,
      });
    if (rebooted) {
      this.frontSent = undefined;
      this.frontKelvin = undefined;
      this.rearSent = undefined;
    }
    this.linkState = 'native';
    this.log(
      `lamp15 native firmware ${status.firmware} answering${rebooted ? ' after a reboot' : ''} (${status.confirmed ? 'confirmed' : 'not confirmed yet: it confirms itself after about 30 s of healthy running, a reset before that returns to stock'})`,
    );
    void this.pushBootSettings();
    this.onLinkChange('native');
  }

  private goDown(reason: string): void {
    if (this.linkState === 'down') return;
    this.linkState = 'down';
    this.rearOn = false;
    this.emitted.clear();
    this.log(
      `lamp15 native firmware not answering (${reason}); using the fallback`,
    );
    for (const target of this.targets)
      this.emit({
        target,
        values: {},
        availability: 'unavailable',
        observedAt: this.clock.now(),
        provenance,
      });
    this.onLinkChange('down');
  }

  private async pushBootSettings(): Promise<void> {
    const boot = this.config.boot;
    const sections: Array<[string, Record<string, unknown> | undefined]> = [
      // A profile name reloads its defaults, so it goes first.
      ['profile', boot.profile],
      ['calib', boot.calib],
      ['front', boot.front],
      ['back', boot.back],
    ];
    for (const [path, values] of sections) {
      const entries = Object.entries(values ?? {}).filter(
        ([, value]) => value !== undefined,
      );
      if (entries.length === 0) continue;
      const query = new URLSearchParams(
        entries.map(([key, value]) => [key, String(value)]),
      );
      const address = this.address;
      if (!address) return;
      const ok = await this.transport.post(
        address,
        `/${path}?${query.toString()}`,
      );
      if (!ok) this.log(`lamp15 did not accept the boot settings for /${path}`);
    }
  }

  private publish(
    target: string,
    status: Lamp15Status,
    commandId?: string,
  ): void {
    const observation = this.observe(target, status);
    const key = JSON.stringify([observation.values, observation.colorMode]);
    if (commandId === undefined && this.emitted.get(target) === key) return;
    this.emitted.set(target, key);
    this.emit({
      ...observation,
      ...(commandId === undefined ? {} : { commandId }),
    });
  }

  private observe(target: string, status: Lamp15Status): LightingObservation {
    const observedAt = this.clock.now();
    if (target === this.config.front.target) {
      const on = status.frontOn && status.frontTargetPermille > 0;
      if (!on)
        return { target, values: { power: false }, observedAt, provenance };
      const values: LightingValues = {
        power: true,
        brightness:
          this.frontSent?.permille === status.frontTargetPermille
            ? this.frontSent.percent
            : frontPercent(status.frontTargetPermille, this.config.front),
        colorTemperature:
          this.frontKelvin?.applied === status.frontTargetKelvin
            ? this.frontKelvin.requested
            : status.frontTargetKelvin,
      };
      return {
        target,
        values,
        colorMode: 'color_temp',
        observedAt,
        provenance,
      };
    }
    const bytes = status.rearTarget;
    if (bytes.every((channel) => channel === 0))
      return { target, values: { power: false }, observedAt, provenance };
    const sent = this.rearSent;
    if (sent && sent.bytes.every((byte, index) => byte === bytes[index])) {
      const values: LightingValues = {
        power: true,
        brightness: sent.look.brightness,
        ...(sent.look.rgb !== undefined
          ? { rgb: sent.look.rgb }
          : { colorTemperature: sent.look.colorTemperature! }),
      };
      return {
        target,
        values,
        colorMode: sent.look.rgb !== undefined ? 'rgb' : 'color_temp',
        observedAt,
        provenance,
      };
    }
    const read = rearSolidValues(bytes, this.config.rear.maxBrightness)!;
    this.rearLook = { rgb: read.rgb, brightness: read.brightness };
    return {
      target,
      values: { power: true, brightness: read.brightness, rgb: read.rgb },
      colorMode: 'rgb',
      observedAt,
      provenance,
    };
  }
}

/** Orders IPv4 addresses numerically. */
function compareIpv4(first: string, second: string): number {
  const a = first.split('.').map(Number);
  const b = second.split('.').map(Number);
  for (let index = 0; index < 4; index++)
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  return 0;
}

/**
 * The lamp to use among those that answered a search: the one already in
 * use, else the configured host, else the lowest address, so the choice never
 * depends on which reply came first.
 */
export function chooseLamp(
  answered: readonly string[],
  current: string | null,
  hint: string | undefined,
): string | null {
  if (answered.length === 0) return null;
  if (current && answered.includes(current)) return current;
  if (hint && answered.includes(hint)) return hint;
  return [...answered].sort(compareIpv4)[0]!;
}
