import { ClockMap } from './clock-map.js';
import type {
  GridObservation,
  MeterReading,
  MusicDatagram,
  MusicEvent,
  MusicSection,
} from './types.js';

/** Numbers older than this count as no numbers. */
export const FEED_STALE_MS = 300;
/** Events and grid observations are kept this long (covers any lamp delay). */
const HISTORY_MS = 3_000;
/** Event ids are remembered this long for deduplication. */
const DEDUPE_MS = 5_000;
/** A pause this long means the sender may have restarted its counters. */
const RESTART_GAP_MS = 2_000;
const SILENT_LEVELS: readonly number[] = Object.freeze(new Array(8).fill(0));

/**
 * Everything one music sender said, on Lugn's clock: the events (deduplicated,
 * each once), the beat grid as each datagram saw it, and the section values.
 * One feed serves every lamp; each lamp pulls what is due at its own delay.
 */
export class MusicFeed {
  readonly clock = new ClockMap();
  /** Oldest first. */
  readonly events: MusicEvent[] = [];
  /** Oldest first. */
  readonly grid: GridObservation[] = [];
  /** Spectrum and loudness per datagram, oldest first. */
  readonly meter: MeterReading[] = [];
  section: MusicSection = {
    energy: 0,
    build: 0,
    bands: [0, 0, 0],
    centroidHz: 1_000,
    percussiveness: 0,
  };
  silent = true;
  /** Lugn ms the last datagram arrived; -Infinity before the first. */
  lastReceivedAt = -Infinity;
  private eventSerial = 0;
  private gridSerial = 0;
  private readonly seen = new Map<number, number>();

  /** Takes one datagram that arrived at `receivedAt` (Lugn monotonic ms). */
  ingest(datagram: MusicDatagram, receivedAt: number): void {
    const { senderMs, reset } = this.clock.observe(
      datagram.senderMs,
      receivedAt,
    );
    if (reset || receivedAt - this.lastReceivedAt > RESTART_GAP_MS)
      this.seen.clear();
    this.lastReceivedAt = receivedAt;
    this.silent = datagram.silent;
    this.section = {
      energy: datagram.energy,
      build: datagram.build,
      bands: datagram.bands,
      centroidHz: datagram.centroidHz,
      percussiveness: datagram.percussiveness,
    };
    const sentAt = this.clock.toLocal(senderMs);
    // Oldest first, so serials follow time.
    for (let i = datagram.events.length - 1; i >= 0; i--) {
      const event = datagram.events[i]!;
      if (this.seen.has(event.id)) continue;
      this.seen.set(event.id, receivedAt);
      this.eventSerial += 1;
      // Serials follow arrival; a lamp queues them and plays each when due.
      this.events.push({
        type: event.type,
        strength: event.strength,
        at: sentAt - event.ageMs,
        serial: this.eventSerial,
      });
    }
    for (const [id, at] of this.seen)
      if (receivedAt - at > DEDUPE_MS) this.seen.delete(id);
    this.gridSerial += 1;
    const periodMs = datagram.tempoBpm > 0 ? 60_000 / datagram.tempoBpm : 0;
    this.grid.push({
      at: sentAt,
      serial: this.gridSerial,
      periodMs,
      nextBeatAt: sentAt + datagram.nextBeatMs,
      beatCounter: datagram.beatCounter,
      nextBeatIndex: datagram.nextBeatIndex & 3,
      gridTrusted: datagram.gridTrusted && periodMs > 0,
      barTrusted: datagram.barTrusted,
      beatConfidence: datagram.beatConfidence,
      barConfidence: datagram.barConfidence,
    });
    this.meter.push({
      at: sentAt,
      levels: datagram.silent ? SILENT_LEVELS : datagram.levels,
      loudDb: datagram.silent ? -90 : datagram.loudDb,
    });
    const horizon = receivedAt - HISTORY_MS;
    while (this.events.length > 0 && this.events[0]!.at < horizon)
      this.events.shift();
    // Grid observations are only pulled forward in time; one always stays.
    while (this.grid.length > 1 && this.grid[0]!.at < horizon)
      this.grid.shift();
    while (this.meter.length > 1 && this.meter[0]!.at < horizon)
      this.meter.shift();
  }

  /** The newest meter reading due at `t` (Lugn ms), if any. */
  meterAt(t: number): MeterReading | null {
    for (let i = this.meter.length - 1; i >= 0; i--)
      if (this.meter[i]!.at <= t) return this.meter[i]!;
    return null;
  }

  /** Fresh, non-silent numbers arrived within FEED_STALE_MS of `now`. */
  live(now: number): boolean {
    return !this.silent && now - this.lastReceivedAt <= FEED_STALE_MS;
  }
}
