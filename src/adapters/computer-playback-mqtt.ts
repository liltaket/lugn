import { z } from 'zod';
import {
  ComputerSessionMqttTransport,
  Integer,
  SessionIdentity as Identity,
  UUID,
  sameIdentity,
  type ComputerMqttPort,
  type ComputerSessionMqttOptions,
  type ComputerSessionSnapshot,
} from './computer-session-mqtt.js';
const PlayerName = z
  .string()
  .max(255)
  .regex(
    /^org\.mpris\.MediaPlayer2\.[A-Za-z_-][A-Za-z0-9_-]*(?:\.[A-Za-z_-][A-Za-z0-9_-]*)*$/,
  );
const ComputerPlaybackActionSchema = z.enum([
  'pause',
  'resume',
  'next',
  'previous',
  'seek',
]);
export const ComputerPlaybackPlayerSchema = z.strictObject({
  player: PlayerName,
  player_instance_id: UUID,
  content_id: UUID.nullable(),
  playback_status: z.enum(['Playing', 'Paused', 'Stopped']).nullable(),
  can_pause: z.boolean(),
  can_play: z.boolean(),
  // Absent from agents without track and position control.
  can_go_next: z.boolean().optional(),
  can_go_previous: z.boolean().optional(),
  can_seek: z.boolean().optional(),
  pause_lease: z
    .strictObject({
      pause_command_id: UUID,
      resume_token: UUID,
      expires_at_ms: Integer,
    })
    .nullable(),
});
export const ComputerPlaybackStateSchema = z
  .strictObject({
    ...Identity,
    sequence: Integer.min(1),
    timestamp_ms: Integer,
    heartbeat_interval_ms: Integer.min(5_000).max(300_000),
    players: z.array(ComputerPlaybackPlayerSchema).max(64),
  })
  .refine(
    (s) => new Set(s.players.map((p) => p.player)).size === s.players.length,
  );
export const ComputerPlaybackCommandSchema = z
  .strictObject({
    ...Identity,
    command_id: UUID,
    action: ComputerPlaybackActionSchema,
    player: PlayerName,
    player_instance_id: UUID,
    content_id: UUID,
    issued_at_ms: Integer,
    expires_at_ms: Integer,
    pause_command_id: UUID.nullable(),
    resume_token: UUID.nullable(),
    lease_ttl_ms: Integer.nullable(),
    /** A seek's position; every other command omits it. */
    position_ms: Integer.max(604_800_000).optional(),
  })
  .refine((c) => (c.action === 'seek') === (c.position_ms !== undefined))
  .refine(
    (c) =>
      c.expires_at_ms > c.issued_at_ms &&
      c.expires_at_ms - c.issued_at_ms <= 15_000,
  )
  .refine((c) =>
    c.action === 'pause'
      ? c.pause_command_id === null &&
        c.resume_token === null &&
        c.lease_ttl_ms !== null &&
        c.lease_ttl_ms >= 1_000 &&
        c.lease_ttl_ms <= 3_600_000
      : c.action === 'resume'
        ? c.pause_command_id !== null &&
          c.resume_token !== null &&
          c.lease_ttl_ms === null
        : c.pause_command_id === null &&
          c.resume_token === null &&
          c.lease_ttl_ms === null,
  );
export const ComputerPlaybackAckSchema = z
  .strictObject({
    ...Identity,
    command_id: UUID,
    action: ComputerPlaybackActionSchema,
    player: PlayerName,
    player_instance_id: UUID,
    content_id: UUID,
    timestamp_ms: Integer,
    outcome: z.enum(['applied', 'rejected', 'uncertain']),
    reason: z.enum([
      'paused',
      'resumed',
      'skipped',
      'sought',
      'disabled',
      'retained',
      'expired',
      'invalid_command',
      'wrong_session',
      'wrong_connection',
      'unknown_player',
      'player_changed',
      'content_changed',
      'not_playing',
      'not_paused',
      'not_capable',
      'not_owner',
      'lease_expired',
      'id_conflict',
      'busy',
      'unavailable',
      'timeout',
      'unconfirmed',
    ]),
    resume_token: UUID.nullable(),
    lease_expires_at_ms: Integer.nullable(),
  })
  .refine(
    (a) =>
      a.outcome !== 'applied' ||
      (a.action === 'pause'
        ? a.reason === 'paused' &&
          a.resume_token !== null &&
          a.lease_expires_at_ms !== null &&
          a.lease_expires_at_ms > a.timestamp_ms
        : a.reason ===
            (a.action === 'resume'
              ? 'resumed'
              : a.action === 'seek'
                ? 'sought'
                : 'skipped') &&
          a.resume_token === null &&
          a.lease_expires_at_ms === null),
  );

export type ComputerPlaybackPlayer = z.infer<
  typeof ComputerPlaybackPlayerSchema
>;
export type ComputerPlaybackState = z.infer<typeof ComputerPlaybackStateSchema>;
export type ComputerPlaybackCommand = z.infer<
  typeof ComputerPlaybackCommandSchema
>;
export type ComputerPlaybackAck = z.infer<typeof ComputerPlaybackAckSchema>;
export type ComputerPlaybackControlSnapshot =
  ComputerSessionSnapshot<ComputerPlaybackState>;
export type ComputerPlaybackMqttPort = ComputerMqttPort;
export type ComputerPlaybackMqttOptions = ComputerSessionMqttOptions;

/** CONTROL v1 transport. Only a live snapshot received on this broker connection authorizes commands. */
export class ComputerPlaybackMqttAdapter extends ComputerSessionMqttTransport<
  ComputerPlaybackState,
  ComputerPlaybackCommand,
  ComputerPlaybackAck
> {
  constructor(options: ComputerPlaybackMqttOptions) {
    super(options, {
      channel: 'control',
      label: 'Computer playback',
      configLabel: 'Computer control',
      state: ComputerPlaybackStateSchema,
      stateLimit: 65_536,
      ack: ComputerPlaybackAckSchema,
      ackLimit: 8_192,
    });
  }

  sendCommand(
    input: ComputerPlaybackCommand,
    signal?: AbortSignal,
  ): Promise<ComputerPlaybackAck> {
    const parsed = ComputerPlaybackCommandSchema.safeParse(input);
    if (!parsed.success)
      return Promise.reject(new Error('Invalid computer playback command'));
    const command = parsed.data;
    const payload = JSON.stringify(command);
    const snapshot = this.getSnapshot();
    const now = this.clock.now();
    if (
      !snapshot?.fresh ||
      !sameIdentity(command, snapshot.state) ||
      command.expires_at_ms <= now ||
      command.issued_at_ms > now + 2_000 ||
      command.issued_at_ms < now - 15_000 ||
      Buffer.byteLength(payload) > 8_192
    )
      return Promise.reject(
        new Error('Computer playback command has no fresh matching context'),
      );
    if (signal?.aborted)
      return Promise.reject(new Error('Computer playback command aborted'));
    if (this.hasPending(command.command_id))
      return Promise.reject(
        new Error('Computer playback command already pending'),
      );
    const player = snapshot.state.players.find(
      (p) => p.player === command.player,
    );
    if (
      !player ||
      player.player_instance_id !== command.player_instance_id ||
      player.content_id !== command.content_id
    )
      return Promise.reject(new Error('Computer playback player changed'));
    const authorized = () => {
      switch (command.action) {
        case 'pause':
          return (
            player.playback_status === 'Playing' &&
            player.can_pause &&
            player.pause_lease === null
          );
        case 'resume':
          return (
            player.playback_status === 'Paused' &&
            player.can_play &&
            !!player.pause_lease &&
            player.pause_lease.pause_command_id === command.pause_command_id &&
            player.pause_lease.resume_token === command.resume_token &&
            player.pause_lease.expires_at_ms > now
          );
        default:
          return (
            player.playback_status === 'Playing' &&
            player[
              command.action === 'next'
                ? 'can_go_next'
                : command.action === 'previous'
                  ? 'can_go_previous'
                  : 'can_seek'
            ] === true
          );
      }
    };
    if (!authorized())
      return Promise.reject(
        new Error(
          'Computer playback action is not authorized by current state',
        ),
      );
    return this.publishCommand(command, payload, now, signal);
  }

  protected ackMatches(
    ack: ComputerPlaybackAck,
    command: ComputerPlaybackCommand,
  ): boolean {
    return (
      ack.player === command.player &&
      ack.player_instance_id === command.player_instance_id &&
      ack.content_id === command.content_id
    );
  }
}
