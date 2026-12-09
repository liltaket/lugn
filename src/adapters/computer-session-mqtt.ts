import { z } from 'zod';
import { systemClock, type Clock, type TimerHandle } from '../core/clock.js';
import { ComputerDeviceIdSchema } from '../core/computer.js';
import type { PresenceMqttSubscriber } from '../runtime/mqttjs-subscriber.js';

export const Integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const UUID = z.uuid().regex(/^[0-9a-f-]{36}$/);
/** The fields every CONTROL v1 and DISPLAY v1 message starts with. */
export const SessionIdentity = {
  schema_version: z.literal(1),
  device_id: ComputerDeviceIdSchema,
  session_id: UUID,
  connection_id: UUID,
};

/** An MQTT client that can both subscribe and publish. */
export type ComputerMqttPort = PresenceMqttSubscriber & {
  publish(
    topic: string,
    payload: string,
    options: { qos: 1; retain: boolean },
    signal?: AbortSignal,
  ): Promise<void>;
};

/**
 * `<prefix>/<deviceId>` for a computer's topics, rejecting a prefix that is
 * empty or contains MQTT wildcards.
 */
export function computerTopic(
  baseTopic: string | undefined,
  deviceId: string,
  label: string,
): string {
  const prefix = (baseTopic ?? 'lugn/computers').replace(/\/+$/, '');
  if (!prefix || /[+#\0]/.test(prefix))
    throw new Error(`${label} prefix must be a concrete topic`);
  return `${prefix}/${deviceId}`;
}

/** Parses a JSON payload of at most `limit` bytes of valid UTF-8; undefined otherwise. */
export function decodeJsonPayload(payload: unknown, limit: number): unknown {
  try {
    let text: string;
    if (typeof payload === 'string' && Buffer.byteLength(payload) <= limit)
      text = payload;
    else if (payload instanceof Uint8Array && payload.byteLength <= limit)
      text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
    else return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type Identity = {
  device_id: string;
  session_id: string;
  connection_id: string;
};
type SessionState = Identity & { sequence: number; timestamp_ms: number };
type SessionCommand = Identity & {
  command_id: string;
  action: string;
  issued_at_ms: number;
  expires_at_ms: number;
};
type SessionAck = Identity & {
  command_id: string;
  action: string;
  timestamp_ms: number;
};

export function sameIdentity(a: Identity, b: Identity): boolean {
  return (
    a.device_id === b.device_id &&
    a.session_id === b.session_id &&
    a.connection_id === b.connection_id
  );
}

export type ComputerSessionSnapshot<State> = {
  state: State;
  receivedAtMs: number;
  fresh: boolean;
};

export type ComputerSessionMqttOptions = {
  deviceId: string;
  baseTopic?: string;
  mqtt: ComputerMqttPort;
  maxAgeMs?: number;
  clock?: Clock;
  onChange?: () => void;
};

type Protocol<State, Ack> = {
  /** Topic segment after the device id: `display` or `control`. */
  channel: string;
  /** Names the transport in runtime errors, e.g. `Computer display`. */
  label: string;
  /** Names the transport in configuration errors. */
  configLabel: string;
  state: z.ZodType<State>;
  stateLimit: number;
  ack: z.ZodType<Ack>;
  ackLimit: number;
};

type Pending<Command, Ack> = {
  command: Command;
  finish: (error?: Error, ack?: Ack) => void;
};

/**
 * The session transport shared by CONTROL v1 and DISPLAY v1. Only a live state
 * received on this broker connection authorizes a command; a retained state
 * only seeds a display. A changed session or connection retires the old one,
 * so its late states and acknowledgements are ignored.
 */
export abstract class ComputerSessionMqttTransport<
  State extends SessionState,
  Command extends SessionCommand,
  Ack extends SessionAck,
> {
  protected readonly topic: string;
  protected readonly clock: Clock;
  private readonly maxAgeMs: number;
  private active = false;
  private connected = false;
  private snapshot: ComputerSessionSnapshot<State> | undefined;
  private expiresAt = 0;
  private expiryTimer: TimerHandle | undefined;
  private unsubscribers: Array<() => void> = [];
  private readonly pending = new Map<string, Pending<Command, Ack>>();
  private readonly sequences = new Map<string, number>();
  private readonly retired = new Set<string>();
  private currentIdentity: string | undefined;
  private lastTimestamp = -1;

  constructor(
    protected readonly options: ComputerSessionMqttOptions,
    private readonly protocol: Protocol<State, Ack>,
  ) {
    ComputerDeviceIdSchema.parse(options.deviceId);
    this.topic = `${computerTopic(options.baseTopic, options.deviceId, protocol.configLabel)}/${protocol.channel}`;
    this.clock = options.clock ?? systemClock;
    this.maxAgeMs = options.maxAgeMs ?? 90_000;
    if (
      !Number.isSafeInteger(this.maxAgeMs) ||
      this.maxAgeMs < 1_000 ||
      this.maxAgeMs > 90_000
    )
      throw new Error(
        `${protocol.configLabel} maximum age must be between 1000 and 90000 ms`,
      );
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    try {
      for (const suffix of ['state', 'ack'] as const) {
        this.unsubscribers.push(
          this.options.mqtt.subscribe(
            `${this.topic}/${suffix}`,
            { qos: 1 },
            (topic, payload, metadata) => {
              if (
                !this.active ||
                !this.connected ||
                topic !== `${this.topic}/${suffix}`
              )
                return;
              if (suffix === 'state')
                this.receiveState(payload, metadata.retain);
              else if (!metadata.retain) this.receiveAck(payload);
            },
          ),
        );
      }
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  setBrokerConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.invalidate('Broker connection changed');
  }

  stop(): void {
    this.active = false;
    this.connected = false;
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.invalidate(`${this.protocol.label} transport stopped`);
  }

  getSnapshot(): ComputerSessionSnapshot<State> | undefined {
    if (!this.snapshot) return undefined;
    const fresh =
      this.active &&
      this.connected &&
      this.snapshot.fresh &&
      this.clock.monotonicNow() < this.expiresAt &&
      this.validTimestamp(this.snapshot.state.timestamp_ms);
    return structuredClone({ ...this.snapshot, fresh });
  }

  /** Whether an acknowledgement answers `command`, beyond the shared checks. */
  protected abstract ackMatches(ack: Ack, command: Command): boolean;

  /** Publishes a validated command and settles with its acknowledgement. */
  protected publishCommand(
    command: Command,
    payload: string,
    now: number,
    signal?: AbortSignal,
  ): Promise<Ack> {
    const { label } = this.protocol;
    return new Promise((resolve, reject) => {
      const abort = new AbortController();
      let settled = false;
      const finish = (error?: Error, ack?: Ack) => {
        if (settled) return;
        settled = true;
        this.pending.delete(command.command_id);
        this.clock.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        abort.abort();
        if (error) reject(error);
        else resolve(ack!);
      };
      const onAbort = () => finish(new Error(`${label} command aborted`));
      const timer = this.clock.setTimeout(
        () => finish(new Error(`${label} acknowledgement timed out`)),
        Math.min(15_000, command.expires_at_ms - now),
      );
      this.pending.set(command.command_id, { command, finish });
      signal?.addEventListener('abort', onAbort, { once: true });
      const failed = (error: unknown) =>
        finish(
          error instanceof Error ? error : new Error(`${label} publish failed`),
        );
      try {
        void this.options.mqtt
          .publish(
            `${this.topic}/command`,
            payload,
            { qos: 1, retain: false },
            abort.signal,
          )
          .catch(failed);
      } catch (error) {
        failed(error);
      }
    });
  }

  protected hasPending(commandId: string): boolean {
    return this.pending.has(commandId);
  }

  private receiveState(payload: unknown, retained: boolean): void {
    const { label } = this.protocol;
    const parsed = this.protocol.state.safeParse(
      decodeJsonPayload(payload, this.protocol.stateLimit),
    );
    if (!parsed.success || parsed.data.device_id !== this.options.deviceId) {
      this.invalidate(`Invalid ${label.toLowerCase()} state`);
      return;
    }
    const state = parsed.data;
    const identity = `${state.session_id}/${state.connection_id}`;
    if (this.retired.has(identity) || this.retired.has(state.session_id))
      return;
    if (retained) {
      if (!this.snapshot) {
        this.snapshot = { state, receivedAtMs: this.clock.now(), fresh: false };
        this.changed();
      }
      return;
    }
    if (
      state.sequence <= (this.sequences.get(identity) ?? 0) ||
      state.timestamp_ms < this.lastTimestamp
    )
      return;
    if (!this.validTimestamp(state.timestamp_ms)) {
      this.invalidate(`Stale ${label.toLowerCase()} state`);
      return;
    }
    if (this.currentIdentity && identity !== this.currentIdentity) {
      this.rememberRetired(this.currentIdentity);
      const oldSession = this.currentIdentity.split('/')[0]!;
      if (oldSession !== state.session_id) this.rememberRetired(oldSession);
      this.failPending(`${label} identity changed`);
    }
    this.currentIdentity = identity;
    this.lastTimestamp = state.timestamp_ms;
    this.sequences.delete(identity);
    this.sequences.set(identity, state.sequence);
    if (this.sequences.size > 64)
      this.sequences.delete(this.sequences.keys().next().value!);
    this.clearExpiry();
    this.snapshot = { state, receivedAtMs: this.clock.now(), fresh: true };
    const lifetime = Math.min(
      this.maxAgeMs,
      state.timestamp_ms + this.maxAgeMs - this.clock.now(),
    );
    this.expiresAt = this.clock.monotonicNow() + lifetime;
    this.expiryTimer = this.clock.setTimeout(
      () => this.invalidate(`${label} state expired`),
      lifetime,
    );
    this.changed();
  }

  private receiveAck(payload: unknown): void {
    const parsed = this.protocol.ack.safeParse(
      decodeJsonPayload(payload, this.protocol.ackLimit),
    );
    if (!parsed.success) return;
    const ack = parsed.data;
    const pending = this.pending.get(ack.command_id);
    if (!pending) return;
    const command = pending.command;
    const now = this.clock.now();
    if (
      !sameIdentity(ack, command) ||
      ack.action !== command.action ||
      !this.ackMatches(ack, command) ||
      ack.timestamp_ms < command.issued_at_ms - 2_000 ||
      ack.timestamp_ms >= command.expires_at_ms ||
      ack.timestamp_ms > now + 2_000 ||
      now >= command.expires_at_ms
    )
      return;
    pending.finish(undefined, ack);
  }

  private validTimestamp(timestamp: number): boolean {
    const age = this.clock.now() - timestamp;
    return age < this.maxAgeMs && age >= -2_000;
  }
  private rememberRetired(identity: string): void {
    this.retired.add(identity);
    if (this.retired.size > 128)
      this.retired.delete(this.retired.values().next().value!);
  }
  private failPending(reason: string): void {
    for (const p of [...this.pending.values()]) p.finish(new Error(reason));
  }
  private clearExpiry(): void {
    if (this.expiryTimer !== undefined)
      this.clock.clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
  }
  private invalidate(reason: string): void {
    this.clearExpiry();
    if (this.snapshot) this.snapshot.fresh = false;
    this.failPending(reason);
    this.changed();
  }
  private changed(): void {
    this.options.onChange?.();
  }
}
