import { isHumanActor } from '../core/automation-holds.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import {
  AmbilightHysteresis,
  ambilightWish,
  type AmbilightAnswer,
  type AmbilightPreset,
  type AmbilightTiming,
} from '../core/lamp15-ambilight.js';
import type { LightingValues, RoomState } from '../core/schemas.js';
import type { DynamicLightingStatus } from './dynamic-lighting.js';

export type AmbilightRequestOptions = {
  clock: Clock;
  engine: {
    readonly state: RoomState;
    readonly stream: { subscribe(listener: () => void): () => void };
  };
  /** Dynamisk's current decision; absent without dynamic lighting. */
  dynamic?: { snapshot(): DynamicLightingStatus };
  rearTarget: string;
  timing: AmbilightTiming;
  /** Called after the answered preset changed (not for a new reason alone). */
  onChange?: (preset: AmbilightPreset) => void;
  /** One line each time the answer (preset or reason) changes. */
  onDecision?: (message: string) => void;
};

/** How often the request is looked at without an outside event. */
const recheckMs = 1_000;

/**
 * What the rear of the monitor light bar keeps as its own solid colour while
 * the screen ambilight streams over it: barely lit and warm, so the lamp
 * falls back to almost nothing if the computer stops streaming.
 */
export const AMBILIGHT_UNDERLAY: LightingValues = {
  power: true,
  brightness: 1,
  colorTemperature: 2200,
};

/**
 * Answers the screen ambilight's question "should I run, and how?", from
 * Dynamisk's view of the screen, the room and the rear's own state, with
 * hysteresis. The answer is reached through `current()` and re-evaluated on
 * every room change and once a second.
 */
export class AmbilightRequest {
  private readonly hysteresis: AmbilightHysteresis;
  private readonly unsubscribe: () => void;
  private timer: TimerHandle | undefined;
  private lastLine = '';
  private disposed = false;

  constructor(private readonly options: AmbilightRequestOptions) {
    this.hysteresis = new AmbilightHysteresis(options.timing);
    this.unsubscribe = options.engine.stream.subscribe(() => this.evaluate());
    this.tick();
  }

  /** The answer now; evaluates first so a request never reads a stale one. */
  current(): AmbilightAnswer {
    if (!this.disposed) this.evaluate();
    return { ...this.hysteresis.current };
  }

  /** The preset as last evaluated, without evaluating (cheap, for callers in a loop). */
  get preset(): AmbilightPreset {
    return this.hysteresis.current.ambilight;
  }

  /** The look that replaces Dynamisk's own for `target`, or null. */
  underlay(target: string): LightingValues | null {
    return target === this.options.rearTarget && this.preset !== 'off'
      ? AMBILIGHT_UNDERLAY
      : null;
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    if (this.disposed) return;
    this.evaluate();
    this.timer = this.options.clock.setTimeout(() => this.tick(), recheckMs);
  }

  private evaluate(): void {
    const { engine, dynamic, rearTarget, clock } = this.options;
    const state = engine.state;
    const status = dynamic?.snapshot();
    const rear = state.lighting.devices[rearTarget];
    const before = this.hysteresis.current.ambilight;
    const answer = this.hysteresis.step(
      ambilightWish({
        dynamicMode: status?.mode ?? null,
        screen: status?.screen ?? null,
        roomConfirmedEmpty: state.presence.state === 'confirmed_empty',
        rearOff:
          !rear ||
          rear.effectiveDesired.power === false ||
          rear.observed.power === false,
        rearHeldByHand:
          rear !== undefined &&
          Object.values(rear.ownership).some(
            (entry) => entry?.kind === 'override' && isHumanActor(entry.actor),
          ),
      }),
      clock.monotonicNow(),
    );
    const line = `screen ambilight: ${answer.ambilight} (${answer.reason})`;
    if (line !== this.lastLine) {
      this.lastLine = line;
      this.options.onDecision?.(line);
    }
    if (answer.ambilight !== before) this.options.onChange?.(answer.ambilight);
  }
}
