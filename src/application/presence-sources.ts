import type { Clock } from '../core/clock.js';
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

export type PresenceSourcesSnapshot = {
  /** The sensor Lugn acts on now. */
  selected: PresenceSourceId;
  cooldownSeconds: number;
  showRadar: boolean;
  stl27: SourceReading;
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
    },
  ) {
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
    this.options.record({
      t: at,
      source: 'stl27',
      state: event.presence,
      count: event.personCount ?? null,
    });
    if (this.selected === 'stl27') this.options.forward(event);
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
    const delivered: ChangedEvent = {
      ...last,
      occurredAt: this.options.clock.now(),
    };
    // Receipt timing would otherwise report the handover as sensor latency.
    delete delivered.localReceivedMonotonicAt;
    this.options.forward(delivered);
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
