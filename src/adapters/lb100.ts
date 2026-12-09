import { z } from 'zod';
import { UNDER_DESK_MODES } from '../core/lamp15-ambilight.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import { frontPercent, frontPermille, type Rgb } from '../core/lamp15.js';
import {
  LB100_ANNOUNCE_PORT,
  LB100_CONTROL_PORT,
  LB100_STREAM_PORT,
  decodeStatus,
  encodeColor,
  encodeDrgb16,
  encodeOff,
  encodeRgbcw16,
  encodeStatusRequest,
  encodeWhite,
  linear16ToRgb,
  parseLb100Info,
  rgbToLinear16,
  type Lb100Curve,
  type Lb100Info,
  type Lb100Status,
  type Lb100ThermalState,
} from '../core/lb100.js';
import {
  SemanticLightingIdSchema,
  type LightingValues,
} from '../core/schemas.js';
import { chooseLamp } from './lamp15.js';
import {
  LightingDeliveryUnknownError,
  type LightingCommand,
  type LightingObservation,
} from './simulated-lighting.js';

const PortSchema = z.number().int().min(1).max(65_535);
const ParameterSchema = z.number().finite().min(0).max(100_000);
/** Calibration keys of `POST /calib` (PROTOCOL.md "HTTP"); RAM only on the lamp. */
const calibKeys = [
  'period',
  'd0_r',
  'd0_g',
  'd0_b',
  'd0_cw',
  'd0_ww',
  'cap_r',
  'cap_g',
  'cap_b',
  'cap_cw',
  'cap_ww',
  'total_cap',
  'floor',
  'split_on',
  'split_off',
  'gamma',
  'wb_r',
  'wb_g',
  'wb_b',
  'lum_cw',
  'lum_ww',
  'cold_k',
  'warm_k',
  'lum_norm',
  'knee_lo',
  'knee_hi',
  'blend',
  'blend_k',
  'blend_gain',
  'dither',
  'dither_floor',
  'dither_max',
  'stream_max',
  'stream_tau',
] as const;
const curves = { linear: 0, smooth: 1, smoother: 2 } as const;

export const Lb100ConfigSchema = z
  .object({
    /** The Lugn light this strip is; not mapped in homeAssistant.entities. */
    target: SemanticLightingIdSchema,
    /**
     * IPv4 address tried first. Optional: with `discover` the strip is found
     * by a broadcast status request, again whenever it stops answering.
     */
    host: z.ipv4().optional(),
    /**
     * The strip's station MAC (`aa:bb:cc:dd:ee:ff`). With it Lugn follows the
     * strip to any address: it takes the sender of a matching announce or
     * search reply and ignores other strips. Needs firmware 0.1.25+.
     */
    mac: z
      .string()
      .regex(/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/, 'aa:bb:cc:dd:ee:ff')
      .transform((mac) => mac.toLowerCase())
      .optional(),
    discover: z.boolean().default(true),
    /** Where the strip's announces arrive; `false` does not listen. */
    announcePort: z
      .union([PortSchema, z.literal(false)])
      .default(LB100_ANNOUNCE_PORT),
    controlPort: PortSchema.default(LB100_CONTROL_PORT),
    streamPort: PortSchema.default(LB100_STREAM_PORT),
    httpPort: PortSchema.default(80),
    /** Status poll; two missed polls and a failed search mark it unavailable. */
    pollMs: z.number().int().min(1_000).max(60_000).default(5_000),
    /** `GET /info` (temperature, signal); also right after every reboot. */
    infoPollMs: z.number().int().min(10_000).max(600_000).default(60_000),
    /** Fade of an ordinary change; `immediate` commands use 0. */
    transitionMs: z.number().int().min(0).max(10_000).default(500),
    /** Fade curve sent with every command; without it the lamp's default (smoother). */
    curve: z.enum(['linear', 'smooth', 'smoother']).optional(),
    brightness: z
      .object({
        /** Permille at 1 %: the dimmest stable glow. */
        minPermille: z.number().int().min(1).max(999).default(1),
        maxPermille: z.number().int().min(2).max(1000).default(1000),
        /** 2.2: Lugn's percentage is linear light; 1: straight permille. */
        gamma: z.number().min(1).max(3).default(2.2),
      })
      .strict()
      .default({ minPermille: 1, maxPermille: 1000, gamma: 2.2 }),
    /** Pushed when Lugn first reaches the strip and after every reboot. */
    boot: z
      .object({
        calib: z
          .object(
            Object.fromEntries(
              calibKeys.map((key) => [key, ParameterSchema.optional()]),
            ),
          )
          .strict()
          .optional() as unknown as z.ZodOptional<
          z.ZodType<Partial<Record<(typeof calibKeys)[number], number>>>
        >,
        /** Realtime sender that takes over the stream at once. */
        preferStreamSource: z.ipv4().optional(),
      })
      .strict()
      .default({}),
    /**
     * The desk computer's screen ambilight on this strip, answered with the
     * lamp15 ambilight request: where its one colour comes from in a film
     * and in a game (`off`: not at all). Lugn only answers; the strip itself
     * is driven by the computer.
     */
    ambilight: z
      .object({
        cinema: z.enum(UNDER_DESK_MODES).default('off'),
        gaming: z.enum(UNDER_DESK_MODES).default('off'),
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
        message: 'Without discovery the strip needs a host',
      });
    if (config.brightness.minPermille >= config.brightness.maxPermille)
      context.addIssue({
        code: 'custom',
        path: ['brightness', 'minPermille'],
        message: 'minPermille must be below maxPermille',
      });
  });
export type Lb100Config = z.input<typeof Lb100ConfigSchema>;
export type ResolvedLb100Config = z.output<typeof Lb100ConfigSchema>;

/** Device I/O, injectable for tests. Replies arrive through `onReply`. */
export interface Lb100Transport {
  send(address: string, port: number, bytes: Uint8Array): void;
  /** Every datagram received, with the IPv4 address that sent it. */
  onReply(listener: (bytes: Uint8Array, address: string) => void): () => void;
  /** HTTP GET of JSON; null on any failure or timeout. */
  getJson(url: string, timeoutMs: number): Promise<unknown>;
  /** HTTP POST without a body; false on any failure. */
  post(url: string, timeoutMs: number): Promise<boolean>;
  /** Where a discovery request goes: the limited and the subnet broadcasts. */
  broadcastAddresses(): string[];
  /** Datagrams arriving on a local port (the strips' announces). */
  listen(
    port: number,
    listener: (bytes: Uint8Array, address: string) => void,
  ): () => void;
  close(): void;
}

export type Lb100Link = 'unknown' | 'native' | 'down';

/**
 * The strip's details for an "About" view (`deviceInfo` in the panel
 * overview). Live fields come from the status reply (every `pollMs`), the
 * temperature and thermal guard from `GET /info` (every `infoPollMs`).
 */
export type Lb100DeviceInfo = {
  kind: 'lb100';
  deviceId: string;
  /** Where the strip answers; null until found. */
  host: string | null;
  /** Station MAC the strip reports (firmware 0.1.25+), else the configured one. */
  mac: string | null;
  /** `native` while it answers, `down` after missed polls, `unknown` before contact. */
  link: Lb100Link;
  /** Epoch ms of the last status reply; null if never. */
  lastStatusAt: number | null;
  /** Epoch ms of the last announce from this strip; null if never. */
  lastAnnounceAt: number | null;
  /** A realtime stream drives the strip; null until a status reply. */
  streamLive: boolean | null;
  /** That stream is Lugn's own (sent within the last 3 s). */
  ownStream: boolean;
  /** Answers status requests now. */
  reachable: boolean;
  /** Epoch ms of the last status reply or `/info`; null if never. */
  lastSeenAt: number | null;
  firmware: string | null;
  uptimeS: number | null;
  bootId: number | null;
  /** 0 power-on, 1 reboot, 2 watchdog, 5-10 crash. */
  resetReason: number | null;
  rssiDbm: number | null;
  /** The running image is confirmed (a reset keeps it). */
  confirmed: boolean | null;
  temperatureC: number | null;
  /** Highest chip temperature since boot. */
  temperatureMaxC: number | null;
  /** 0 normal, 1 derated, 2 off; null on firmware without the guard. */
  thermalState: Lb100ThermalState | null;
  thermalScalePermille: number | null;
  /** Epoch ms of the last `/info` answer; null if never. */
  infoAt: number | null;
};

const replyTimeoutMs = 300;
const discoveryWindowMs = 400;
const infoTimeoutMs = 2_000;
const calibTimeoutMs = 3_000;
/** A stream Lugn sent within this window is Lugn's own. */
const ownStreamMs = 3_000;
const provenance = {
  actor: { type: 'home_assistant' as const },
  source: 'lb100.status',
};

type Look = { rgb: Rgb } | { colorTemperature: number };
/** What the last command asked for, so the reply reads back as sent. */
type Sent = {
  permille?: number;
  brightness?: number;
  look?: Look;
  kelvin?: number;
  rgb16?: Rgb;
};

/**
 * Drives the Cleverio LB100 strip's native firmware: white and colour over
 * the control port with the status reply as the ack, state from status
 * polls, realtime frames on the stream port, and the device details from
 * `GET /info`. A changed `boot_id` means the strip restarted with its RAM
 * settings gone: Lugn reports the light unavailable (so the engine re-applies
 * the scene as a recovery, not a manual change) and pushes the boot settings.
 */
export class Lb100Controller {
  private linkState: Lb100Link = 'unknown';
  private address: string | null;
  private seq = 0;
  private readonly waiting = new Map<
    number,
    { address: string; resolve: (status: Lb100Status) => void }
  >();
  private search: { seq: number; replies: Map<string, string | null> } | null =
    null;
  private readonly unsubscribeAnnounces: () => void;
  private announceAt: number | null = null;
  private searching: Promise<string | null> | null = null;
  private readonly unsubscribeReplies: () => void;
  private pollTimer: TimerHandle | undefined;
  private infoTimer: TimerHandle | undefined;
  private polling = false;
  private inPoll = false;
  private misses = 0;
  private status: Lb100Status | null = null;
  private statusAt: number | null = null;
  private info: Lb100Info | null = null;
  private infoAt: number | null = null;
  private infoFetch: Promise<void> | null = null;
  /** Bumped by every command so an older poll reply cannot overwrite it. */
  private commandGeneration = 0;
  private generation = 0;
  private write: Promise<void> = Promise.resolve();
  private sent: Sent | undefined;
  private look: Look | undefined;
  private brightness: number | undefined;
  private lastStreamAt = -Infinity;
  private emittedKey: string | undefined;
  private readonly infoListeners = new Set<() => void>();
  private readonly mean = new Float32Array(3);
  private closed = false;

  constructor(
    readonly config: ResolvedLb100Config,
    private readonly transport: Lb100Transport,
    private readonly clock: Clock,
    private readonly emit: (observation: LightingObservation) => void,
    private readonly log: (message: string) => void = () => undefined,
    /** Epoch ms for `lastSeenAt`; the clock may be monotonic. */
    private readonly wallClock: () => number = Date.now,
  ) {
    this.address = config.host ?? null;
    this.unsubscribeReplies = transport.onReply((bytes, address) => {
      const status = decodeStatus(bytes);
      if (!status) return;
      if (this.search?.seq === status.seq) {
        this.search.replies.set(address, status.mac);
        return;
      }
      const waiting = this.waiting.get(status.seq);
      if (!waiting || waiting.address !== address) return;
      // Another strip now holds the address this one had.
      if (this.foreign(status.mac)) return;
      this.waiting.delete(status.seq);
      waiting.resolve(status);
    });
    this.unsubscribeAnnounces =
      config.announcePort === false
        ? () => undefined
        : transport.listen(config.announcePort, (bytes, address) =>
            this.onAnnounce(bytes, address),
          );
  }

  /** A MAC that is not the configured strip's; unknown MACs pass. */
  private foreign(mac: string | null): boolean {
    return (
      this.config.mac !== undefined && mac !== null && mac !== this.config.mac
    );
  }

  /**
   * The strip broadcasts its status every 30 s and after joining Wi-Fi. With
   * a configured MAC a matching announce from a new address moves Lugn there
   * at once; without one only an announce from the current address (or the
   * first one when none is known) counts. The status poll then confirms it.
   */
  private onAnnounce(bytes: Uint8Array, address: string): void {
    if (this.closed) return;
    const status = decodeStatus(bytes);
    if (!status || status.mac === null) return;
    const mine =
      this.config.mac !== undefined
        ? status.mac === this.config.mac
        : address === this.address || this.address === null;
    if (!mine) return;
    this.announceAt = this.wallClock();
    const moved = address !== this.address;
    if (moved) {
      this.log(
        this.address
          ? `LB100 announces a new address ${address} (was ${this.address})`
          : `LB100 announces itself at ${address}`,
      );
      this.address = address;
    }
    if (moved || this.linkState !== 'native') this.pollNow();
  }

  get target(): string {
    return this.config.target;
  }

  get host(): string | null {
    return this.address;
  }

  get link(): Lb100Link {
    return this.linkState;
  }

  get lastStatus(): Lb100Status | null {
    return this.status;
  }

  /** Polls status and `/info` until `stop`; the first poll runs at once. */
  start(): void {
    if (this.polling || this.closed) return;
    this.polling = true;
    void this.poll();
    this.scheduleInfo(this.config.infoPollMs);
  }

  stop(): void {
    this.polling = false;
    if (this.pollTimer !== undefined) this.clock.clearTimeout(this.pollTimer);
    if (this.infoTimer !== undefined) this.clock.clearTimeout(this.infoTimer);
    this.pollTimer = undefined;
    this.infoTimer = undefined;
  }

  close(): void {
    this.stop();
    this.closed = true;
    this.unsubscribeReplies();
    this.unsubscribeAnnounces();
    this.infoListeners.clear();
    this.transport.close();
  }

  /** Forget in-flight commands (listeners went away). */
  invalidate(): void {
    this.generation++;
  }

  async dispatch(command: LightingCommand): Promise<void> {
    if (command.target !== this.config.target)
      throw new Error(`The LB100 strip is ${this.config.target}`);
    this.invalidate();
    const generation = this.generation;
    const write = this.write
      .catch(() => undefined)
      .then(async () => {
        if (this.generation !== generation) return;
        if (command.isCurrent && !command.isCurrent()) return;
        await this.execute(command);
      });
    this.write = write;
    await write;
  }

  /** True while Lugn may stream: the strip answers, is on, and no other sender streams. */
  streamReady(): boolean {
    if (this.linkState !== 'native' || this.address === null) return false;
    if (!this.status?.on) return false;
    const foreign =
      this.status.streamLive &&
      this.clock.now() - this.lastStreamAt > ownStreamMs;
    return !foreign;
  }

  /**
   * Sends one realtime frame of linear light (0..1): three channels as
   * DRGB16, five (R, G, B, CW, WW) as RGBCW16, and an LED strip's frame of
   * 3 × n channels as the mean colour the strip would show anyway. After
   * `timeoutS` without frames the strip fades back to its own state. False
   * without sending when streaming is not allowed now.
   */
  sendFrame(channels: ArrayLike<number>, timeoutS = 2): boolean {
    if (!this.streamReady()) return false;
    // A fresh datagram each time: the previous one may still be queued.
    let packet: Uint8Array;
    if (channels.length === 5) {
      packet = encodeRgbcw16(channels, timeoutS);
    } else if (channels.length >= 3 && channels.length % 3 === 0) {
      const leds = channels.length / 3;
      this.mean.fill(0);
      for (let led = 0; led < leds; led++)
        for (let channel = 0; channel < 3; channel++)
          this.mean[channel]! += channels[led * 3 + channel]!;
      for (let channel = 0; channel < 3; channel++) this.mean[channel]! /= leds;
      packet = encodeDrgb16(this.mean, timeoutS);
    } else {
      throw new Error('An LB100 frame has 3, 5 or 3 × n channels');
    }
    this.transport.send(this.address!, this.config.streamPort, packet);
    this.lastStreamAt = this.clock.now();
    return true;
  }

  /** The strip's details for the panel; see `Lb100DeviceInfo`. */
  deviceInfo(): Lb100DeviceInfo {
    const status = this.status;
    const info = this.info;
    // The fresher of the two sources wins for fields both carry.
    const statusNewer =
      status !== null &&
      (this.infoAt === null || (this.statusAt ?? 0) >= this.infoAt);
    const seen = [this.statusAt, this.infoAt].filter(
      (at): at is number => at !== null,
    );
    return {
      kind: 'lb100',
      deviceId: this.config.target,
      host: this.address,
      mac: status?.mac ?? this.config.mac ?? null,
      link: this.linkState,
      lastStatusAt: this.statusAt,
      lastAnnounceAt: this.announceAt,
      streamLive: status?.streamLive ?? null,
      ownStream: this.clock.now() - this.lastStreamAt <= ownStreamMs,
      reachable: this.linkState === 'native',
      lastSeenAt: seen.length > 0 ? Math.max(...seen) : null,
      firmware: (statusNewer ? status?.firmware : info?.firmware) ?? null,
      uptimeS: (statusNewer ? status?.uptimeS : info?.uptimeS) ?? null,
      bootId: (statusNewer ? status?.bootId : info?.bootId) ?? null,
      resetReason:
        (statusNewer ? status?.resetReason : info?.resetReason) ?? null,
      rssiDbm:
        statusNewer && status && status.rssiDbm !== 0
          ? status.rssiDbm
          : (info?.rssiDbm ?? null),
      confirmed: (statusNewer ? status?.confirmed : info?.confirmed) ?? null,
      temperatureC: info?.temperatureC ?? null,
      temperatureMaxC: info?.temperatureMaxC ?? null,
      thermalState: info?.thermalState ?? null,
      thermalScalePermille: info?.thermalScalePermille ?? null,
      infoAt: this.infoAt,
    };
  }

  /** Called when the device details change (an `/info` read, the link). */
  subscribeInfo(listener: () => void): () => void {
    this.infoListeners.add(listener);
    return () => this.infoListeners.delete(listener);
  }

  /**
   * Reads `GET /info` now (one read at a time). A `boot_id` other than the
   * status reply's asks for a status poll at once, which handles the reboot.
   */
  refreshInfo(): Promise<void> {
    this.infoFetch ??= this.readInfo().finally(() => {
      this.infoFetch = null;
    });
    return this.infoFetch;
  }

  private async readInfo(): Promise<void> {
    const address = this.address;
    if (!address || this.closed) return;
    const body = await this.transport.getJson(
      `http://${address}:${this.config.httpPort}/info`,
      infoTimeoutMs,
    );
    if (this.closed) return;
    const info = parseLb100Info(body);
    if (!info) return;
    this.info = info;
    this.infoAt = this.wallClock();
    if (
      this.status &&
      info.bootId !== null &&
      info.bootId !== this.status.bootId
    )
      this.pollNow();
    this.notifyInfo();
  }

  private scheduleInfo(delayMs: number): void {
    if (!this.polling) return;
    if (this.infoTimer !== undefined) this.clock.clearTimeout(this.infoTimer);
    this.infoTimer = this.clock.setTimeout(() => {
      this.infoTimer = undefined;
      void this.refreshInfo().finally(() =>
        this.scheduleInfo(this.config.infoPollMs),
      );
    }, delayMs);
  }

  private notifyInfo(): void {
    for (const listener of this.infoListeners)
      try {
        listener();
      } catch {
        // A listener's failure is its own.
      }
  }

  private get curveByte(): Lb100Curve | undefined {
    return this.config.curve === undefined
      ? undefined
      : curves[this.config.curve];
  }

  private kelvinRange(): [number, number] {
    const calib = this.config.boot.calib;
    return [calib?.warm_k ?? 2700, calib?.cold_k ?? 6500];
  }

  private async execute(command: LightingCommand): Promise<void> {
    const values = command.values;
    const off = values.power === false || values.brightness === 0;
    const transitionMs = command.immediate
      ? 0
      : (command.transitionMs ?? this.config.transitionMs);
    const curve = this.curveByte;
    this.commandGeneration++;
    let build: (seq: number) => Uint8Array;
    let after: () => void = () => undefined;
    if (off) {
      // End Lugn's own stream with the fade; leave another sender's alone.
      const endStream = this.clock.now() - this.lastStreamAt < ownStreamMs;
      build = (seq) => encodeOff(endStream, transitionMs, seq, curve);
    } else {
      // Unknown parts stay as the strip has them (it keeps its last values).
      const look: Look | undefined =
        values.rgb !== undefined && rgbToLinear16(values.rgb) !== null
          ? { rgb: values.rgb }
          : values.colorTemperature !== undefined
            ? { colorTemperature: values.colorTemperature }
            : this.look;
      const brightness = values.brightness ?? this.brightness;
      const permille =
        brightness === undefined
          ? undefined
          : frontPermille(brightness, this.config.brightness);
      const sent: Sent = {
        ...(permille === undefined
          ? {}
          : { permille, brightness: brightness! }),
        ...(look === undefined ? {} : { look }),
      };
      const level = permille === undefined ? {} : { permille };
      if (look !== undefined && 'rgb' in look) {
        const rgb16 = rgbToLinear16(look.rgb)!;
        sent.rgb16 = rgb16;
        build = (seq) =>
          encodeColor({ on: true, rgb16, ...level }, transitionMs, seq, curve);
      } else {
        const [warm, cold] = this.kelvinRange();
        const kelvin =
          look === undefined
            ? undefined
            : Math.min(cold, Math.max(warm, Math.round(look.colorTemperature)));
        if (kelvin !== undefined) sent.kelvin = kelvin;
        build = (seq) =>
          encodeWhite(
            { on: true, ...level, ...(kelvin === undefined ? {} : { kelvin }) },
            transitionMs,
            seq,
            curve,
          );
      }
      after = () => {
        if (look !== undefined) this.look = look;
        if (brightness !== undefined) this.brightness = brightness;
        this.sent = sent;
      };
    }
    let status = this.address ? await this.request(this.address, build) : null;
    // The strip may have a new address: look for it once before giving up.
    if (!status && (await this.rediscover()))
      status = await this.request(this.address!, build);
    if (!status) {
      this.goDown('no reply to a command');
      throw new LightingDeliveryUnknownError(
        `The LB100 strip did not answer a command for ${command.target}`,
      );
    }
    if (status.result !== 0)
      throw new Error(
        `The LB100 strip rejected a command for ${command.target} (result ${status.result})`,
      );
    // A reply from a fresh boot clears what was sent before it, not this.
    this.accept(status);
    after();
    this.publish(status, command.id);
  }

  private nextSeq(): number {
    this.seq = (this.seq % 255) + 1;
    return this.seq;
  }

  /** Sends with a reply, retrying once (UDP may drop a datagram). */
  private async request(
    address: string,
    build: (seq: number) => Uint8Array,
  ): Promise<Lb100Status | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.closed) return null;
      const seq = this.nextSeq();
      const status = await new Promise<Lb100Status | null>((resolve) => {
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
          this.transport.send(address, this.config.controlPort, build(seq));
        } catch {
          // A send error is a missing reply.
        }
      });
      if (status) return status;
    }
    return null;
  }

  private rediscover(): Promise<boolean> {
    this.searching ??= this.find().finally(() => {
      this.searching = null;
    });
    return this.searching.then((found) => {
      if (!found) return false;
      if (found !== this.address)
        this.log(
          this.address
            ? `LB100 answers at a new address ${found} (was ${this.address})`
            : `LB100 found at ${found}`,
        );
      this.address = found;
      return true;
    });
  }

  private async find(): Promise<string | null> {
    const hint = this.config.host;
    if (hint && hint !== this.address) {
      if (await this.request(hint, encodeStatusRequest)) return hint;
    }
    if (!this.config.discover || this.closed) return null;
    const seq = this.nextSeq();
    const replies = new Map<string, string | null>();
    this.search = { seq, replies };
    const packet = encodeStatusRequest(seq);
    const sendAll = () => {
      for (const address of this.transport.broadcastAddresses())
        try {
          this.transport.send(address, this.config.controlPort, packet);
        } catch {
          // An interface without a route answers nothing.
        }
    };
    const wait = () =>
      new Promise<void>((resolve) =>
        this.clock.setTimeout(resolve, discoveryWindowMs / 2),
      );
    sendAll();
    await wait();
    if (replies.size === 0) sendAll();
    await wait();
    if (this.search?.seq === seq) this.search = null;
    // With a MAC: the strip that reports it, else one too old to report any.
    const all = [...replies.keys()];
    const exact = all.filter(
      (address) => replies.get(address) === this.config.mac,
    );
    const candidates =
      this.config.mac === undefined
        ? all
        : exact.length > 0
          ? exact
          : all.filter((address) => replies.get(address) === null);
    const chosen = chooseLamp(candidates, this.address, hint);
    if (candidates.length > 1)
      this.log(
        `several LB100 strips answered (${candidates.join(', ')}); using ${chosen}`,
      );
    return chosen;
  }

  /** A status poll now, unless one is running (an `/info` saw a new boot). */
  private pollNow(): void {
    if (!this.polling || this.inPoll) return;
    if (this.pollTimer !== undefined) this.clock.clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    void this.poll();
  }

  private async poll(): Promise<void> {
    if (!this.polling) return;
    this.inPoll = true;
    try {
      const generation = this.commandGeneration;
      let status = this.address
        ? await this.request(this.address, encodeStatusRequest)
        : null;
      if (!this.polling) return;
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
        this.accept(status);
        // A command since the request carries the newer state.
        if (this.commandGeneration === generation) this.publish(status);
      }
    } finally {
      this.inPoll = false;
    }
    if (this.polling)
      this.pollTimer = this.clock.setTimeout(
        () => void this.poll(),
        this.config.pollMs,
      );
  }

  /** Link and reboot bookkeeping for any status reply. */
  private accept(status: Lb100Status): void {
    this.misses = 0;
    const previous = this.status;
    this.status = status;
    this.statusAt = this.wallClock();
    const rebooted = previous !== null && previous.bootId !== status.bootId;
    const firstContact = this.linkState !== 'native';
    if (!firstContact && !rebooted) return;
    // The strip's earlier state is gone (RAM only): make the next observation
    // a recovery, never a manual change, so the engine re-applies the scene.
    this.emittedKey = undefined;
    this.emit({
      target: this.config.target,
      values: {},
      availability: 'unavailable',
      observedAt: this.clock.now(),
      provenance,
    });
    if (rebooted) this.sent = undefined;
    this.linkState = 'native';
    this.log(
      `LB100 native firmware ${status.firmware} answering at ${this.address}${rebooted ? ` after a reboot (reset reason ${status.resetReason})` : ''}`,
    );
    void this.pushBootSettings();
    void this.refreshInfo();
    this.notifyInfo();
  }

  private goDown(reason: string): void {
    if (this.linkState === 'down') return;
    this.linkState = 'down';
    this.emittedKey = undefined;
    this.log(`LB100 strip not answering (${reason})`);
    this.emit({
      target: this.config.target,
      values: {},
      availability: 'unavailable',
      observedAt: this.clock.now(),
      provenance,
    });
    this.notifyInfo();
  }

  private async pushBootSettings(): Promise<void> {
    const boot = this.config.boot;
    const entries: Array<[string, string]> = Object.entries(boot.calib ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]);
    if (boot.preferStreamSource)
      entries.push(['prefer', boot.preferStreamSource]);
    const address = this.address;
    if (entries.length === 0 || !address) return;
    const query = new URLSearchParams(entries).toString();
    const ok = await this.transport.post(
      `http://${address}:${this.config.httpPort}/calib?${query}`,
      calibTimeoutMs,
    );
    if (!ok) this.log('LB100 did not accept the boot settings for /calib');
  }

  private publish(status: Lb100Status, commandId?: string): void {
    const observation = this.observe(status);
    const key = JSON.stringify([observation.values, observation.colorMode]);
    if (commandId === undefined && this.emittedKey === key) return;
    this.emittedKey = key;
    this.emit({
      ...observation,
      ...(commandId === undefined ? {} : { commandId }),
    });
  }

  private observe(status: Lb100Status): LightingObservation {
    const target = this.config.target;
    const observedAt = this.clock.now();
    if (!status.on || status.targetPermille === 0)
      return { target, values: { power: false }, observedAt, provenance };
    const sent = this.sent;
    const brightness =
      sent?.permille === status.targetPermille && sent.brightness !== undefined
        ? sent.brightness
        : frontPercent(status.targetPermille, this.config.brightness);
    if (status.base === 2) {
      const matches =
        sent?.rgb16 !== undefined &&
        sent.rgb16.every((value, index) => value === status.targetRgb16[index]);
      const rgb =
        matches && sent.look !== undefined && 'rgb' in sent.look
          ? sent.look.rgb
          : linear16ToRgb(status.targetRgb16);
      if (rgb) {
        if (!matches) {
          this.look = { rgb };
          this.brightness = brightness;
        }
        return {
          target,
          values: { power: true, brightness, rgb },
          colorMode: 'rgb',
          observedAt,
          provenance,
        };
      }
    }
    if (status.base === 1) {
      const colorTemperature =
        sent?.kelvin === status.targetKelvin &&
        sent.look !== undefined &&
        'colorTemperature' in sent.look
          ? sent.look.colorTemperature
          : status.targetKelvin;
      if (sent?.kelvin !== status.targetKelvin) {
        this.look = { colorTemperature };
        this.brightness = brightness;
      }
      const values: LightingValues = {
        power: true,
        brightness,
        colorTemperature,
      };
      return {
        target,
        values,
        colorMode: 'color_temp',
        observedAt,
        provenance,
      };
    }
    // RAW drives from another client: on, at its brightness, mode unknown.
    return {
      target,
      values: { power: true, brightness },
      colorMode: 'unknown',
      observedAt,
      provenance,
    };
  }
}
