/**
 * Music measurements from the computer that plays the music (`lugn-audio`,
 * agents/linux/ambilight), received over UDP. The wire format is the
 * computer's; Lugn's light logic sees only `MusicFeatures`.
 *
 * | Byte  | Field                                               |
 * | ----- | --------------------------------------------------- |
 * | 0..4  | `LGAU`                                              |
 * | 4     | version 1                                           |
 * | 5     | flags: bit 0 silent, bits 1-3 bass/mid/high onset   |
 * | 6..8  | sequence (u16 LE, wraps)                            |
 * | 8..12 | sender time, ms (u32 LE, wraps)                     |
 * | 12-14 | bass, mid, high level (0..255)                      |
 * | 15    | loudness: (dBFS + 90) × 2.5                         |
 * | 16-18 | bass, mid, high onset strength (0..255)             |
 * | 19    | hop length in 0.1 ms                                |
 * | 20-24 | reserved                                            |
 *
 * Datagrams arrive every 10 ms while music plays, at once on an onset, and
 * twice a second while it is silent. A reordered datagram (older sequence) is
 * dropped. Nothing is authenticated: the worst a stranger on the LAN can do
 * is make a lamp pulse, and `senders` limits who is heard.
 */
import { z } from 'zod';
import type { Clock } from '../core/clock.js';
import type { MusicFeatures } from '../core/music-reactive.js';

export const AUDIO_FEATURES_PORT = 21330;
export const AUDIO_FEATURES_BYTES = 24;

export type DecodedAudioFeatures = {
  seq: number;
  senderMs: number;
  level: [number, number, number];
  onset: [number, number, number];
  loudDb: number;
  silent: boolean;
};

export function decodeAudioFeatures(
  bytes: Uint8Array,
): DecodedAudioFeatures | null {
  if (bytes.length !== AUDIO_FEATURES_BYTES) return null;
  if (
    bytes[0] !== 0x4c ||
    bytes[1] !== 0x47 ||
    bytes[2] !== 0x41 ||
    bytes[3] !== 0x55 ||
    bytes[4] !== 1
  )
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[5]!;
  const unit = (i: number) => bytes[i]! / 255;
  return {
    seq: view.getUint16(6, true),
    senderMs: view.getUint32(8, true),
    level: [unit(12), unit(13), unit(14)],
    // An onset counts only with its flag (a strength byte alone is noise).
    onset: [
      flags & 2 ? unit(16) : 0,
      flags & 4 ? unit(17) : 0,
      flags & 8 ? unit(18) : 0,
    ],
    loudDb: bytes[15]! / 2.5 - 90,
    silent: (flags & 1) === 1,
  };
}

export const MusicReactiveSourceSchema = z
  .object({
    /** UDP port Lugn listens on. */
    port: z.number().int().min(1).max(65_535).default(AUDIO_FEATURES_PORT),
    /** Senders heard (IPv4); empty or absent: any. */
    senders: z.array(z.ipv4()).default([]),
  })
  .strict();

export type AudioFeaturesTransport = {
  /** Opens the port; the listener gets each datagram and its sender. */
  listen(
    port: number,
    listener: (bytes: Uint8Array, address: string) => void,
  ): () => void;
};

/** Sequence `a` is newer than `b` (u16, wrapping). */
function newer(a: number, b: number): boolean {
  const d = (a - b) & 0xffff;
  return d !== 0 && d < 0x8000;
}

/**
 * Receives the measurements and hands them on, stamped with Lugn's time.
 * A new sender (or a sender restarting) starts a new sequence.
 */
export class AudioFeaturesReceiver {
  private readonly listeners = new Set<(features: MusicFeatures) => void>();
  private stop: (() => void) | null = null;
  private last: { address: string; seq: number; at: number } | null = null;
  private latestFeatures: MusicFeatures | null = null;
  /** Datagrams taken, dropped (format, sender, order). */
  readonly counts = { taken: 0, malformed: 0, foreign: 0, reordered: 0 };

  constructor(
    private readonly options: {
      clock: Clock;
      transport: AudioFeaturesTransport;
      port: number;
      senders: readonly string[];
    },
  ) {}

  start(): void {
    if (this.stop) return;
    this.stop = this.options.transport.listen(this.options.port, (b, a) =>
      this.receive(b, a),
    );
  }

  dispose(): void {
    this.stop?.();
    this.stop = null;
    this.listeners.clear();
  }

  latest(): MusicFeatures | null {
    return this.latestFeatures;
  }

  subscribe(listener: (features: MusicFeatures) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  receive(bytes: Uint8Array, address: string): void {
    const { senders, clock } = this.options;
    if (senders.length > 0 && !senders.includes(address)) {
      this.counts.foreign += 1;
      return;
    }
    const decoded = decodeAudioFeatures(bytes);
    if (!decoded) {
      this.counts.malformed += 1;
      return;
    }
    const now = clock.monotonicNow();
    const last = this.last;
    // The same sender, recently: only newer sequences count. Another sender
    // or a pause of over 2 s (a restarted program) starts afresh.
    if (
      last &&
      last.address === address &&
      now - last.at < 2_000 &&
      !newer(decoded.seq, last.seq)
    ) {
      this.counts.reordered += 1;
      return;
    }
    this.last = { address, seq: decoded.seq, at: now };
    this.counts.taken += 1;
    const features: MusicFeatures = {
      receivedAt: now,
      level: decoded.level,
      onset: decoded.onset,
      loudDb: decoded.loudDb,
      silent: decoded.silent,
    };
    this.latestFeatures = features;
    for (const listener of this.listeners) listener(features);
  }
}
