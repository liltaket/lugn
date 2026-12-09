/**
 * Music datagrams from the computer that plays the music (`lugn-audio`,
 * agents/linux/ambilight), received over UDP: LGAU v2, decoded in
 * `./lgau.ts`, collected on Lugn's clock in a `MusicFeed`.
 *
 * Datagrams arrive every 10 ms while music plays, at once on an event, and
 * twice a second while it is silent. A reordered datagram (older sequence) is
 * dropped. Nothing is authenticated: the worst a stranger on the LAN can do
 * is make a lamp pulse, and `senders` limits who is heard.
 */
import { z } from 'zod';
import type { Clock } from '../core/clock.js';
import { MusicFeed } from '../core/music-light/feed.js';
import type { MusicDatagram } from '../core/music-light/types.js';
import { decodeLgau } from './lgau.js';

export const AUDIO_FEATURES_PORT = 21330;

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

/** A sender whose clock went back this far restarted. */
const RESTART_BACK_MS = 1_000;
/** A pause this long starts the sequence afresh. */
const RESTART_GAP_MS = 2_000;

/**
 * Receives the datagrams, feeds them to `feed` stamped with Lugn's time and
 * tells the listeners. A new sender, a pause of over 2 s, or a sender whose
 * clock went back (a restarted program) starts a new sequence.
 */
export class AudioFeaturesReceiver {
  readonly feed: MusicFeed;
  private readonly listeners = new Set<
    (datagram: MusicDatagram, receivedAt: number) => void
  >();
  private stop: (() => void) | null = null;
  private last: {
    address: string;
    seq: number;
    senderMs: number;
    at: number;
  } | null = null;
  /** Datagrams taken, dropped (format, sender, order). */
  readonly counts = { taken: 0, malformed: 0, foreign: 0, reordered: 0 };

  constructor(
    private readonly options: {
      clock: Clock;
      transport: AudioFeaturesTransport;
      port: number;
      senders: readonly string[];
      feed?: MusicFeed;
    },
  ) {
    this.feed = options.feed ?? new MusicFeed();
  }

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

  /** Called after each datagram the feed took. */
  subscribe(
    listener: (datagram: MusicDatagram, receivedAt: number) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  receive(bytes: Uint8Array, address: string): void {
    const { senders, clock } = this.options;
    if (senders.length > 0 && !senders.includes(address)) {
      this.counts.foreign += 1;
      return;
    }
    const decoded = decodeLgau(bytes);
    if (!decoded) {
      this.counts.malformed += 1;
      return;
    }
    const now = clock.monotonicNow();
    const last = this.last;
    if (
      last &&
      last.address === address &&
      now - last.at < RESTART_GAP_MS &&
      !newer(decoded.seq, last.seq)
    ) {
      let back = (last.senderMs - decoded.senderMs) >>> 0;
      if (back >= 0x80000000) back -= 0x100000000;
      if (back <= RESTART_BACK_MS) {
        this.counts.reordered += 1;
        return;
      }
    }
    this.last = {
      address,
      seq: decoded.seq,
      senderMs: decoded.senderMs,
      at: now,
    };
    this.counts.taken += 1;
    this.feed.ingest(decoded, now);
    for (const listener of this.listeners) listener(decoded, now);
  }
}
