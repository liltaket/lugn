import type { Clock, TimerHandle } from '../core/clock.js';
import type {
  ComparedState,
  PresenceReport,
  PresenceSourceId,
} from '../core/presence-comparison.js';
import type { PresenceInputEvent } from '../core/schemas.js';

export type PresenceSourceSettings = {
  /** The sensor Lugn acts on; the other is only watched and logged. */
  source: PresenceSourceId;
  /** How long the radar's "empty" waits before Lugn acts on it. */
  cooldownSeconds: number;
  /** Whether the Hubs draw the radar's own bubble. */
  showRadar: boolean;
};

export const defaultPresenceSourceSettings: PresenceSourceSettings = {
  source: 'stl27',
  cooldownSeconds: 30,
  showRadar: true,
};

export type SourceReading = {
  state: ComparedState;
  count: number | null;
  at: number | null;
};

/**
 * How long Lugn keeps a room it knew was occupied when the doorway sensor
 * says it is unsure but still counts people. Only the radar's word that
 * someone is there extends it.
 */
export const DEFAULT_UNCERTAIN_HOLD_MS = 30 * 60_000;

export type PresenceSourcesSnapshot = {
  /** The sensor Lugn acts on now. */
  selected: PresenceSourceId;
  cooldownSeconds: number;
  showRadar: boolean;
  stl27: SourceReading;
  /** The doorway sensor is unsure and Lugn keeps the room occupied (count unknown). */
  stl27Held: boolean;
  /** Null when no radar is configured. */
  shelly: SourceReading | null;
};

type ChangedEvent = Extract<PresenceInputEvent, { type: 'presence.changed' }>;

const RADAR_SOURCE = 'shelly-presence';

/**
 * Two sensors watch the room; Lugn acts on one of them. Both are read and
 * logged all the time, so the unused one can be judged against the one in use.
 * Only the chosen sensor's reports reach the engine (through the exit grace),
 * except the doorway sensor's approach signal, which no radar can replace.
 */
export class PresenceSources {
  private settings: PresenceSourceSettings;
  private stl27: SourceReading = { state: 'unknown', count: null, at: null };
  private shelly: SourceReading | null;
  private lastStl27Event: ChangedEvent | undefined;
  /** The last time the doorway sensor was sure, and what it was sure of. */
  private lastSure:
    { state: 'occupied' | 'confirmed_empty'; at: number } | undefined;
  /** What Lugn was last told on the doorway sensor's behalf. */
  private lastDelivered: string | undefined;
  private held = false;
  private holdTimer: TimerHandle | undefined;
  private readonly holdMs: number;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly options: {
      clock: Clock;
      /** Receives what Lugn should act on. */
      forward: (event: PresenceInputEvent) => void;
      /** Receives every report of either sensor. */
      record: (report: PresenceReport) => void;
      radarConfigured: boolean;
      initial?: PresenceSourceSettings;
      /** See DEFAULT_UNCERTAIN_HOLD_MS. */
      uncertainHoldMs?: number;
      /** Told when an unsure doorway sensor starts or stops being held. */
      note?: (message: string) => void;
    },
  ) {
    this.holdMs = options.uncertainHoldMs ?? DEFAULT_UNCERTAIN_HOLD_MS;
    this.settings = { ...(options.initial ?? defaultPresenceSourceSettings) };
    this.shelly = options.radarConfigured
      ? { state: 'unknown', count: null, at: null }
      : null;
  }

  /** The sensor in use: a radar that is not there cannot be chosen. */
  get selected(): PresenceSourceId {
    return this.shelly ? this.settings.source : 'stl27';
  }

  /** Seconds the active sensor's "empty" waits; undefined means the normal grace. */
  exitGraceSeconds(): number | undefined {
    return this.selected === 'shelly'
      ? this.settings.cooldownSeconds
      : undefined;
  }

  acceptStl27(event: PresenceInputEvent): void {
    if (event.type !== 'presence.changed') {
      this.options.forward(event);
      return;
    }
    const at = event.occurredAt ?? this.options.clock.now();
    this.stl27 = {
      state: event.presence,
      count: event.personCount ?? null,
      at,
    };
    this.lastStl27Event = event;
    if (event.presence !== 'unknown')
      this.lastSure = { state: event.presence, at: this.options.clock.now() };
    this.options.record({
      t: at,
      source: 'stl27',
      state: event.presence,
      count: event.personCount ?? null,
    });
    if (this.selected === 'stl27') {
      const held = this.asHeld(event);
      this.deliver(held ?? event);
      this.trackHold(held !== undefined);
    }
    this.notify();
  }

  acceptRadar(reading: {
    state: ComparedState;
    count: number | null;
    observedAt: number;
  }): void {
    if (!this.shelly) return;
    this.shelly = {
      state: reading.state,
      count: reading.count,
      at: reading.observedAt,
    };
    this.options.record({
      t: reading.observedAt,
      source: 'shelly',
      state: reading.state,
      count: reading.count,
    });
    if (this.selected === 'shelly') this.options.forward(this.radarEvent());
    else this.reevaluate();
    this.notify();
  }

  /**
   * Applies new settings. A change of sensor hands the engine the new sensor's
   * latest report at once, so Lugn does not keep acting on the old one.
   */
  configure(next: PresenceSourceSettings): void {
    const before = this.selected;
    this.settings = { ...next };
    if (this.selected !== before) this.handOver();
    this.notify();
  }

  snapshot(): PresenceSourcesSnapshot {
    return {
      selected: this.selected,
      cooldownSeconds: this.settings.cooldownSeconds,
      showRadar: this.shelly !== null && this.settings.showRadar,
      stl27: { ...this.stl27 },
      stl27Held: this.held,
      shelly: this.shelly ? { ...this.shelly } : null,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private handOver(): void {
    if (this.selected === 'shelly') {
      if (this.shelly && this.shelly.state !== 'unknown')
        this.options.forward(this.radarEvent());
      return;
    }
    const last = this.lastStl27Event;
    if (!last) return;
    const held = this.asHeld(last);
    this.deliver(this.fresh(held ?? last));
    this.trackHold(held !== undefined);
  }

  /** A copy stamped now, without receipt timing, for events Lugn makes itself. */
  private fresh(event: ChangedEvent): ChangedEvent {
    const copy: ChangedEvent = {
      ...event,
      occurredAt: this.options.clock.now(),
    };
    // Receipt timing would otherwise report this as sensor latency.
    delete copy.localReceivedMonotonicAt;
    return copy;
  }

  private deliver(event: ChangedEvent): void {
    this.lastDelivered = `${event.presence}:${event.personCount ?? 'null'}`;
    this.options.forward(event);
  }

  /**
   * The doorway sensor says `unknown` but guesses people: keep the room
   * occupied, with the count unknown, only when every one of these holds.
   * It is meant to be hard to satisfy, since a false "someone is here" keeps
   * lights on and music playing in an empty room.
   * - The sensor is alive and fresh and guesses at least one person.
   * - Lugn was told the room was occupied by the same sensor when it was sure.
   *   An unsure sensor never starts an occupancy.
   * - That was recent, or the radar says someone is there right now.
   * The count stays unknown, so nothing that reacts to several people runs.
   */
  private asHeld(event: ChangedEvent): ChangedEvent | undefined {
    if (event.presence !== 'unknown' || event.uncertainCount === undefined)
      return undefined;
    const sure = this.lastSure;
    if (!sure || sure.state !== 'occupied') return undefined;
    const radarSaysOccupied = this.shelly?.state === 'occupied';
    if (!radarSaysOccupied && this.options.clock.now() - sure.at > this.holdMs)
      return undefined;
    const held: ChangedEvent = {
      type: 'presence.changed',
      presence: 'occupied',
      personCount: null,
      occurredAt: event.occurredAt ?? this.options.clock.now(),
      source: event.source ?? 'stl27l',
    };
    if (event.localReceivedMonotonicAt !== undefined)
      held.localReceivedMonotonicAt = event.localReceivedMonotonicAt;
    return held;
  }

  /**
   * Something the hold depends on changed without a new doorway report (the
   * radar, or time passing): tell Lugn only if the answer is now different.
   */
  private reevaluate(): void {
    if (this.selected !== 'stl27' || !this.lastStl27Event) return;
    const raw = this.lastStl27Event;
    if (raw.presence !== 'unknown') return;
    const held = this.asHeld(raw);
    const wanted = held ?? raw;
    const key = `${wanted.presence}:${wanted.personCount ?? 'null'}`;
    if (key !== this.lastDelivered) this.deliver(this.fresh(wanted));
    this.trackHold(held !== undefined);
  }

  private trackHold(holding: boolean): void {
    if (holding !== this.held) {
      this.held = holding;
      this.options.note?.(
        holding
          ? 'The doorway sensor is unsure but counts people: keeping the room occupied, count unknown'
          : 'The doorway sensor is no longer held as occupied',
      );
    }
    if (this.holdTimer !== undefined) {
      this.options.clock.clearTimeout(this.holdTimer);
      this.holdTimer = undefined;
    }
    const sure = this.lastSure;
    if (holding && sure && this.shelly?.state !== 'occupied') {
      const wait = Math.max(
        0,
        sure.at + this.holdMs - this.options.clock.now(),
      );
      this.holdTimer = this.options.clock.setTimeout(() => {
        this.holdTimer = undefined;
        this.reevaluate();
        this.notify();
      }, wait + 1);
    }
  }

  private radarEvent(): ChangedEvent {
    const reading = this.shelly!;
    return {
      type: 'presence.changed',
      presence: reading.state,
      personCount:
        reading.state === 'occupied' && (reading.count ?? 0) > 0
          ? reading.count
          : null,
      occurredAt: this.options.clock.now(),
      source: RADAR_SOURCE,
    };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
