/**
 * Maps the sender's clock (ms, u32, wraps) onto Lugn's monotonic clock.
 *
 * `offset = min(receivedAt − senderMs)` over the last 5 s: the datagram with
 * the least network delay sets it, so jitter only ever makes a sample later,
 * never the map. A sender whose clock goes backwards (a restart), or whose
 * offset moves by more than 50 ms and stays there, starts the map afresh.
 */

const WINDOW_MS = 5_000;
/** A move of the offset larger than this is a jump, not jitter. */
const JUMP_MS = 50;
/** A later offset must hold this long before it counts as a jump. */
const JUMP_HOLD_MS = 500;
/** The sender's clock going back by more than this is a restart. */
const RESTART_BACK_MS = 1_000;

export class ClockMap {
  private samples: Array<{ at: number; offset: number }> = [];
  private lastRaw: number | null = null;
  /** Unwrapped sender ms of the last datagram. */
  private unwrapped = 0;
  private currentOffset = 0;
  /** Since when every sample was more than JUMP_MS late. */
  private lateSince: number | null = null;
  /** How many times the map started afresh (a restart or a jump). */
  resets = 0;

  /** True once a datagram was seen. */
  get ready(): boolean {
    return this.lastRaw !== null;
  }

  get offset(): number {
    return this.currentOffset;
  }

  /**
   * Takes one datagram's sender time and arrival time. Returns the unwrapped
   * sender ms, and whether the map started afresh with it.
   */
  observe(
    senderMs: number,
    receivedAt: number,
  ): { senderMs: number; reset: boolean } {
    let reset = false;
    if (this.lastRaw === null) {
      this.unwrapped = senderMs;
    } else {
      // Signed difference on the u32 circle.
      let delta = (senderMs - this.lastRaw) >>> 0;
      if (delta >= 0x80000000) delta -= 0x100000000;
      if (delta < -RESTART_BACK_MS) {
        reset = true;
        this.unwrapped = senderMs;
      } else this.unwrapped += delta;
    }
    this.lastRaw = senderMs;
    const sample = receivedAt - this.unwrapped;
    if (!reset && this.samples.length > 0) {
      if (sample < this.currentOffset - JUMP_MS) reset = true;
      else if (sample > this.currentOffset + JUMP_MS) {
        this.lateSince ??= receivedAt;
        if (receivedAt - this.lateSince >= JUMP_HOLD_MS) reset = true;
      } else this.lateSince = null;
    }
    if (reset) {
      this.samples = [];
      this.lateSince = null;
      this.resets += 1;
    }
    this.samples.push({ at: receivedAt, offset: sample });
    while (
      this.samples.length > 0 &&
      receivedAt - this.samples[0]!.at > WINDOW_MS
    )
      this.samples.shift();
    let min = Infinity;
    for (const s of this.samples) min = Math.min(min, s.offset);
    this.currentOffset = min;
    return { senderMs: this.unwrapped, reset };
  }

  /** Lugn ms of an unwrapped sender time. */
  toLocal(unwrappedSenderMs: number): number {
    return unwrappedSenderMs + this.currentOffset;
  }
}
