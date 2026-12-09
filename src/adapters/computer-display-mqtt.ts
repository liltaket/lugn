import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ComputerSessionMqttTransport,
  Integer,
  SessionIdentity as Identity,
  UUID,
  type ComputerSessionMqttOptions,
  type ComputerSessionSnapshot,
} from './computer-session-mqtt.js';
// DISPLAY v1 echoes command IDs in state. Mark explicit sleeps using a
// custom UUID v8 so they stay distinguishable after a controller restart.
const REQUESTED_SLEEP_ID = /^bed0ff00-[0-9a-f]{4}-8/;

export function isRequestedSleepCommand(id: string): boolean {
  return REQUESTED_SLEEP_ID.test(id);
}

const Action = z.enum(['off', 'on']);
const Outcome = z.enum(['applied', 'rejected', 'uncertain']);
const Reason = z.enum([
  'display_off',
  'display_on',
  'retained',
  'expired',
  'invalid_command',
  'wrong_session',
  'wrong_connection',
  'id_conflict',
  'busy',
  'unavailable',
  'timeout',
  'failed',
  'not_observed',
  'no_output',
]);
export const ComputerDisplayStateSchema = z.strictObject({
  ...Identity,
  sequence: Integer.min(1),
  timestamp_ms: Integer,
  heartbeat_interval_ms: Integer.min(5_000).max(300_000),
  backend: z.enum(['kscreen', 'xset']).nullable(),
  /** The GPU's picture-signal state across connected outputs. */
  power: z.enum(['on', 'off', 'partial', 'none', 'unknown']),
  outputs: z
    .array(
      z.strictObject({
        connector: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
        power: z.enum(['on', 'off', 'unknown']),
      }),
    )
    .max(16),
  power_changed_at_ms: Integer.nullable(),
  /** No real keyboard/pointer input recently, ignoring idle inhibitors. */
  input_idle: z.boolean().nullable(),
  /** Estimated time of the last input while `input_idle` is true. */
  input_idle_since_ms: Integer.nullable(),
  /** What PowerDevil lists as holding the machine awake; null when unreadable. */
  idle_blockers: z
    .array(
      z.strictObject({ app: z.string().max(64), reason: z.string().max(64) }),
    )
    .max(8)
    .nullable(),
  last_command: z
    .strictObject({
      command_id: UUID,
      action: Action,
      outcome: Outcome,
      reason: Reason,
      timestamp_ms: Integer,
    })
    .nullable(),
});
export const ComputerDisplayCommandSchema = z
  .strictObject({
    ...Identity,
    command_id: UUID,
    action: Action,
    issued_at_ms: Integer,
    expires_at_ms: Integer,
  })
  .refine(
    (c) =>
      c.expires_at_ms > c.issued_at_ms &&
      c.expires_at_ms - c.issued_at_ms <= 15_000,
  );
export const ComputerDisplayAckSchema = z.strictObject({
  ...Identity,
  command_id: UUID,
  action: Action,
  timestamp_ms: Integer,
  outcome: Outcome,
  reason: Reason,
});

export type ComputerDisplayState = z.infer<typeof ComputerDisplayStateSchema>;
export type ComputerDisplayCommand = z.infer<
  typeof ComputerDisplayCommandSchema
>;
export type ComputerDisplayAck = z.infer<typeof ComputerDisplayAckSchema>;
export type ComputerDisplayAction = z.infer<typeof Action>;
export type ComputerDisplaySnapshot =
  ComputerSessionSnapshot<ComputerDisplayState>;
/** What the policy needs from the transport; the MQTT adapter implements it. */
export interface ComputerDisplayTransport {
  getSnapshot(): ComputerDisplaySnapshot | undefined;
  sendCommand(
    action: ComputerDisplayAction,
    signal?: AbortSignal,
    requestedSleep?: boolean,
  ): Promise<ComputerDisplayAck>;
}
export type ComputerDisplayMqttOptions = ComputerSessionMqttOptions & {
  uuid?: () => string;
};
/**
 * DISPLAY v1 transport. Like CONTROL v1, only a live state received on this
 * broker connection authorizes a request; retained state only seeds a display.
 * The display request is idempotent, so no lease or content identity exists:
 * the connection nonce and the short expiry fence replays.
 */
export class ComputerDisplayMqttAdapter
  extends ComputerSessionMqttTransport<
    ComputerDisplayState,
    ComputerDisplayCommand,
    ComputerDisplayAck
  >
  implements ComputerDisplayTransport
{
  constructor(private readonly displayOptions: ComputerDisplayMqttOptions) {
    super(displayOptions, {
      channel: 'display',
      label: 'Computer display',
      configLabel: 'Computer display',
      state: ComputerDisplayStateSchema,
      stateLimit: 8_192,
      ack: ComputerDisplayAckSchema,
      ackLimit: 4_096,
    });
  }

  sendCommand(
    action: ComputerDisplayAction,
    signal?: AbortSignal,
    requestedSleep = false,
  ): Promise<ComputerDisplayAck> {
    const snapshot = this.getSnapshot();
    const now = this.clock.now();
    if (!snapshot?.fresh || snapshot.state.backend === null)
      return Promise.reject(
        new Error('Computer display has no fresh usable context'),
      );
    if (signal?.aborted)
      return Promise.reject(new Error('Computer display command aborted'));
    const id = (this.displayOptions.uuid ?? randomUUID)();
    const commandId = requestedSleep
      ? `bed0ff00${id.slice(8, 14)}8${id.slice(15)}`
      : id;
    const parsed = ComputerDisplayCommandSchema.safeParse({
      schema_version: 1,
      device_id: this.options.deviceId,
      session_id: snapshot.state.session_id,
      connection_id: snapshot.state.connection_id,
      command_id: commandId,
      action,
      issued_at_ms: now,
      expires_at_ms: now + 10_000,
    });
    if (!parsed.success)
      return Promise.reject(new Error('Invalid computer display command'));
    return this.publishCommand(
      parsed.data,
      JSON.stringify(parsed.data),
      now,
      signal,
    );
  }

  protected ackMatches(): boolean {
    return true;
  }
}
