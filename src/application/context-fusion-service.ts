import type { Clock, TimerHandle } from '../core/clock.js';
import {
  ContextFusion,
  sameContextStructure,
  type ContextEstimate,
  type ContextFusionConfig,
  type ContextSource,
  type ExternalEvidenceSource,
  type FusionInputs,
} from '../core/context-fusion.js';
import type { LugnEngine } from './lugn-engine.js';

export type ContextFusionServiceOptions = {
  clock: Clock;
  engine: LugnEngine;
  /** `shadow` and `active` both publish; `off` makes the service inert. */
  config: ContextFusionConfig;
  /** Evidence from sources other than the computers and the presence sensor. */
  external?: readonly ExternalEvidenceSource[];
  /** One info line each time the in-room level or the primary device changes. */
  onChange?: (message: string) => void;
  /** A step that failed (never thrown: it would surface as an unhandled rejection). */
  onError?: (message: string) => void;
};

/** A published score that moved this much is republished, even when nothing else did. */
const SCORE_REPUBLISH = 1;

/**
 * Glue between the engine and the pure fusion model. It steps the model when
 * a computer observation or the room's presence/home state changes, and on a
 * single timer armed for the next moment time alone could change the answer
 * (a dwell running out, evidence fading across a threshold). It never polls.
 *
 * It publishes `state.context` and sends no command: the presence sensor stays
 * authoritative and consumers decide what to do with the context.
 */
export class ContextFusionService implements ContextSource {
  private readonly fusion: ContextFusion;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: Array<() => void> = [];
  private estimate: ContextEstimate | null = null;
  private published: ContextEstimate | null = null;
  private wake: TimerHandle | undefined;
  private lastLogged = '';
  private queued = false;
  private disposed = false;

  constructor(private readonly options: ContextFusionServiceOptions) {
    this.fusion = new ContextFusion(options.config);
    if (options.config.mode === 'off') {
      this.disposed = true;
      return;
    }
    this.unsubscribe.push(
      options.engine.stream.subscribe((update) => {
        // Reading `domains` is cheap; `patch` copies it all.
        if (
          update.domains.includes('computer') ||
          update.domains.includes('presence')
        )
          this.schedule();
      }),
    );
    for (const source of options.external ?? [])
      this.unsubscribe.push(source.subscribe(() => this.schedule()));
    this.observe();
  }

  current(): ContextEstimate | null {
    return this.estimate ? structuredClone(this.estimate) : null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Events arrive inside the engine's publication loop. Publishing from there
   * would deliver revision n+1 to later listeners before n, so the step runs
   * in a microtask; a burst of events becomes one step.
   */
  private schedule(): void {
    if (this.disposed || this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.observe();
    });
  }

  /** Steps the model at the clock's time and re-arms the timer. */
  observe(): void {
    if (this.disposed) return;
    try {
      this.step();
    } catch (error) {
      // Context is advisory: a failed step must never take the runtime down.
      this.options.onError?.(
        `context fusion step failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  private step(): void {
    const { engine, clock, config } = this.options;
    const now = clock.now();
    const state = engine.state;
    const inputs: FusionInputs = {
      now,
      computers: state.computer.devices,
      presence: {
        state: state.presence.state,
        ...(state.presence.exitPending ? { exitPending: true } : {}),
      },
      home: state.presence.home.state,
      external: (this.options.external ?? []).flatMap((source) =>
        source.current(now),
      ),
    };
    const estimate = this.fusion.update(inputs);
    this.arm(this.fusion.nextWakeAt(), now);

    const published = this.published;
    const changed =
      published === null ||
      !sameContextStructure(published, estimate) ||
      Math.abs(published.inRoom.score - estimate.inRoom.score) >=
        SCORE_REPUBLISH;
    if (!changed) {
      this.estimate = estimate;
      return;
    }
    // `current()` and `state.context` must agree: only a published estimate
    // is adopted, so a rejected one leaves the previous pair in place and the
    // next step tries again.
    engine.acceptContext({ mode: config.mode, estimate });
    this.estimate = estimate;
    this.published = estimate;
    this.log(estimate);
    for (const listener of [...this.listeners]) listener();
  }

  dispose(): void {
    this.disposed = true;
    this.clearWake();
    for (const stop of this.unsubscribe.splice(0)) stop();
    this.listeners.clear();
  }

  private arm(at: number | null, now: number): void {
    this.clearWake();
    if (at === null) return;
    this.wake = this.options.clock.setTimeout(
      () => {
        this.wake = undefined;
        this.observe();
      },
      Math.max(1, at - now),
    );
  }

  private clearWake(): void {
    if (this.wake !== undefined) this.options.clock.clearTimeout(this.wake);
    this.wake = undefined;
  }

  private log(estimate: ContextEstimate): void {
    const conflicts =
      estimate.inRoom.conflicts.length > 0
        ? ` [${estimate.inRoom.conflicts.join(', ')}]`
        : '';
    const line = `context fusion (${this.options.config.mode}): in room ${estimate.inRoom.level}, primary ${estimate.primaryDeviceId ?? 'none'}${conflicts}`;
    if (line === this.lastLogged) return;
    this.lastLogged = line;
    this.options.onChange?.(line);
  }
}
