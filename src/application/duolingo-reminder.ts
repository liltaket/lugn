import { isHumanActor } from '../core/automation-holds.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import {
  inReminderWindow,
  peekIntervalMinutes,
  pickDuoLine,
  reminderGate,
  reminderStage,
  streakEndsAt,
  type DuolingoConfig,
  type LessonReading,
  type LessonStatus,
  type ReminderGateState,
  type ReminderStage,
} from '../core/duolingo.js';
import { stockholmDate } from '../core/greetings.js';
import { stockholmClock } from '../core/hub-rules.js';
import type { Actor, LightingValues } from '../core/schemas.js';
import { watchingFact } from './hub-policy.js';
import type { LugnEngine } from './lugn-engine.js';

/** Who changes the lamp: an automation, so any hand on it wins. */
export const DUOLINGO_ACTOR: Actor = { type: 'automation', id: 'duolingo' };

/** Where the lesson status comes from. */
export type LessonSource =
  /** Asked now and then (Duolingo's profile). */
  | { kind: 'poll'; read(today: string): Promise<LessonReading> }
  /** Told about every change (a Home Assistant entity). */
  | {
      kind: 'push';
      current(): LessonReading;
      subscribe(listener: () => void): () => void;
    };

type ReminderEngine = Pick<
  LugnEngine,
  'state' | 'stream' | 'scenes' | 'setLighting' | 'releaseAutomaticLighting'
>;

export type DuolingoNudge = {
  id: number;
  stage: ReminderStage;
  title: string;
  message: string;
  startedAt: number;
  until: number;
  /** Midnight in Stockholm, when the streak is lost (Duo's countdown). */
  streakEndsAt: number;
  /** Started by hand to try the effects; it ignores the gate. */
  test: boolean;
};

export type DuolingoLight = {
  target: string;
  state: 'idle' | 'tinted' | 'skipped';
  /** Why the last reminder left the lamp alone. */
  reason: string | null;
};

export type DuolingoSnapshot = {
  version: 1;
  enabled: boolean;
  source: 'duolingo' | 'homeAssistant';
  status: LessonStatus;
  streak: number | null;
  checkedAt: number | null;
  error: string | null;
  /** Why no reminder is shown, or `ready`. */
  gate: ReminderGateState;
  /** How far into the evening it is; null outside the window. */
  stage: ReminderStage | null;
  nudge: DuolingoNudge | null;
  /** The earliest time of the next reminder, once one was shown today. */
  nextAt: number | null;
  snoozedUntil: number | null;
  dismissedToday: boolean;
  window: { from: string; until: string };
  light: DuolingoLight | null;
};

export type DuolingoAction =
  | { action: 'check' }
  | { action: 'snooze'; minutes: number }
  | { action: 'dismiss' }
  | { action: 'resume' }
  | { action: 'test'; stage?: ReminderStage | undefined }
  | { action: 'stop' }
  | { action: 'enable'; value: boolean };

const TICK_MS = 30_000;
/** A new stage is shown at once, but never this soon after the last peek. */
const MIN_GAP_MS = 5 * 60_000;
/** The profile is read from shortly before the window opens. */
const POLL_LEAD_MINUTES = 10;
/** "Klart!" asks Duolingo at most this often. */
const CHECK_MIN_MS = 3_000;

function dayKey(at: number): string {
  const { year, month, day } = stockholmDate(at);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function minutesOf(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

/**
 * Runs the Duolingo reminder. It reads the lesson status, decides from the
 * room (presence, home, a film, the scene, the quiet hours and the person's
 * own snooze) whether Duo may look in, and then:
 *
 *  - the Hub: for a few seconds the snapshot carries a `nudge`, and Duo peeks
 *    in with its line over whatever page the Hub shows, then slips away
 *    (src/ui/duo-peek.js);
 *  - the light: later in the evening, one lamp that is on and follows its
 *    scene is tinted red for a few seconds and then handed back to the scene.
 *    A lamp somebody has set by hand is never tinted, and a hand on it during
 *    the tint keeps what the hand did.
 *
 * Anything unknown (no answer from Duolingo, an unknown room) means no
 * reminder, and a lesson that is done ends the one on screen at once.
 */
export class DuolingoReminder {
  private reading: LessonReading & {
    /** The Stockholm day a polled reading belongs to. */
    date: string | null;
    checkedAt: number | null;
  } = { status: 'unknown', streak: null, date: null, checkedAt: null };
  private day = '';
  private nudge: DuolingoNudge | null = null;
  private nudgeTimer: TimerHandle | undefined;
  private nudgeIds = 0;
  /** Lines shown today, so the evening does not repeat itself. */
  private readonly usedLines = new Set<string>();
  /** The stage of today's last peek, so a new stage is shown when it starts. */
  private lastStage = 0;
  private lastPeekAt = -Infinity;
  private nextAt: number | null = null;
  private snoozedUntil: number | null = null;
  private dismissedDay: string | null = null;
  private lastAttemptAt = -Infinity;
  private lastCheckAt = -Infinity;
  private polling: Promise<void> | null = null;
  private tickTimer: TimerHandle | undefined;
  private tint: {
    target: string;
    timer: TimerHandle | undefined;
    /** The red is still on its way to the lamp. */
    pending: boolean;
    /** Taken back before it arrived: it goes back as soon as it lands. */
    cancelled: boolean;
  } | null = null;
  private light: DuolingoLight | null;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: Array<() => void> = [];
  private lastKey = '';
  private lastStatus: LessonStatus = 'unknown';
  private started = false;
  private disposed = false;

  constructor(
    private readonly options: {
      clock: Clock;
      config: DuolingoConfig;
      engine: ReminderEngine;
      source: LessonSource;
      /** The add-on's switch (Hub settings); on when absent. */
      enabled?: () => boolean;
      setEnabled?: (value: boolean) => Promise<unknown>;
      log?: (message: string) => void;
      /** Picks Duo's lines; Math.random without it. */
      random?: () => number;
    },
  ) {
    const target = options.config.lighting?.target;
    this.light = target ? { target, state: 'idle', reason: null } : null;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const { engine, source } = this.options;
    this.unsubscribe.push(engine.stream.subscribe(() => this.evaluate()));
    if (source.kind === 'push')
      this.unsubscribe.push(source.subscribe(() => this.evaluate()));
    // A tint a restart interrupted goes back to the scene.
    const target = this.options.config.lighting?.target;
    if (target && this.ownsLamp(target)) {
      this.tint = {
        target,
        timer: undefined,
        pending: false,
        cancelled: false,
      };
      void this.untint();
    }
    this.tick();
  }

  dispose(): void {
    this.disposed = true;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    if (this.tickTimer !== undefined)
      this.options.clock.clearTimeout(this.tickTimer);
    if (this.nudgeTimer !== undefined)
      this.options.clock.clearTimeout(this.nudgeTimer);
    if (this.tint?.timer !== undefined)
      this.options.clock.clearTimeout(this.tint.timer);
    this.listeners.clear();
  }

  /** The switch on the Hub settings page changed: act on it at once. */
  settingsChanged(): void {
    this.evaluate();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): DuolingoSnapshot {
    const now = this.options.clock.now();
    const { config } = this.options;
    const status = this.status();
    const minutes = stockholmClock(now).minutes;
    return {
      version: 1,
      enabled: this.enabled(),
      source: config.source.type,
      status: status.status,
      streak: status.streak,
      checkedAt: this.reading.checkedAt,
      error: status.error ?? null,
      gate: this.gate(now),
      stage: inReminderWindow(minutes, config.window)
        ? reminderStage(minutes, config)
        : null,
      nudge: this.nudge ? { ...this.nudge } : null,
      nextAt: this.nextAt,
      snoozedUntil:
        this.snoozedUntil !== null && this.snoozedUntil > now
          ? this.snoozedUntil
          : null,
      dismissedToday: this.dismissedDay === dayKey(now),
      window: { ...config.window },
      light: this.light ? { ...this.light } : null,
    };
  }

  async act(input: DuolingoAction): Promise<DuolingoSnapshot> {
    const now = this.options.clock.now();
    switch (input.action) {
      case 'check':
        // Taps, not the automatic polls, are spaced out.
        if (now - this.lastCheckAt >= CHECK_MIN_MS) {
          this.lastCheckAt = now;
          await this.refresh();
        }
        break;
      case 'snooze':
        this.snoozedUntil = now + input.minutes * 60_000;
        this.endNudge('snoozed');
        break;
      case 'dismiss':
        this.dismissedDay = dayKey(now);
        this.endNudge('not tonight');
        break;
      case 'resume':
        this.snoozedUntil = null;
        this.dismissedDay = null;
        break;
      case 'test': {
        if (this.nudge) this.endNudge('replaced by a test');
        const minutes = stockholmClock(now).minutes;
        this.startNudge(
          now,
          true,
          input.stage ?? reminderStage(minutes, this.options.config),
        );
        break;
      }
      case 'stop':
        this.endNudge('stopped');
        break;
      case 'enable':
        if (!this.options.setEnabled)
          throw new Error('duolingo_switch_unavailable');
        await this.options.setEnabled(input.value);
        break;
    }
    this.evaluate();
    return this.snapshot();
  }

  // ── The status ──

  private enabled(): boolean {
    return this.options.enabled?.() ?? true;
  }

  /** A polled answer counts for its own day and for a few rounds of polling. */
  private status(): LessonReading {
    const { source, clock, config } = this.options;
    if (source.kind === 'push') return source.current();
    const now = clock.now();
    const { reading } = this;
    if (reading.checkedAt === null) return reading;
    if (reading.date !== dayKey(now))
      return { status: 'unknown', streak: reading.streak, error: 'stale' };
    const maxAge = Math.max(3 * config.pollMinutes, 20) * 60_000;
    if (now - reading.checkedAt > maxAge && reading.status !== 'done')
      return { status: 'unknown', streak: reading.streak, error: 'stale' };
    return reading;
  }

  private shouldPoll(now: number): boolean {
    const { source, config } = this.options;
    if (source.kind !== 'poll' || !this.enabled()) return false;
    const minutes = stockholmClock(now).minutes;
    if (
      minutes < minutesOf(config.window.from) - POLL_LEAD_MINUTES ||
      minutes >= minutesOf(config.window.until)
    )
      return false;
    // Done stays done for the day.
    if (this.status().status === 'done') return false;
    return now - this.lastAttemptAt >= config.pollMinutes * 60_000;
  }

  private refresh(): Promise<void> {
    const { source, clock } = this.options;
    if (source.kind !== 'poll') return Promise.resolve();
    if (this.polling) return this.polling;
    const today = dayKey(clock.now());
    this.lastAttemptAt = clock.now();
    this.polling = source
      .read(today)
      .then((reading) => {
        this.reading = { ...reading, date: today, checkedAt: clock.now() };
      })
      .finally(() => {
        this.polling = null;
        this.evaluate();
      });
    return this.polling;
  }

  // ── The decision ──

  private gate(now: number): ReminderGateState {
    const { config, engine } = this.options;
    const state = engine.state;
    return reminderGate({
      enabled: this.enabled(),
      status: this.status().status,
      minutes: stockholmClock(now).minutes,
      window: config.window,
      dismissedToday: this.dismissedDay === dayKey(now),
      snoozed: this.snoozedUntil !== null && now < this.snoozedUntil,
      home: state.presence.home.state,
      room: state.presence.state,
      watching: watchingFact(state),
      scene: state.lighting.currentScene,
      pauseDuringScenes: config.pauseDuringScenes,
    });
  }

  private tick(): void {
    if (this.disposed) return;
    const now = this.options.clock.now();
    if (this.shouldPoll(now)) void this.refresh();
    this.evaluate();
    this.tickTimer = this.options.clock.setTimeout(() => this.tick(), TICK_MS);
  }

  private evaluate(): void {
    if (this.disposed || !this.started) return;
    const now = this.options.clock.now();
    const today = dayKey(now);
    if (today !== this.day) {
      this.day = today;
      this.usedLines.clear();
      this.lastStage = 0;
      this.nextAt = null;
    }
    const status = this.status().status;
    if (status !== this.lastStatus) {
      this.log(`lesson status ${this.lastStatus} → ${status}`);
      this.lastStatus = status;
    }
    const gate = this.gate(now);
    // A reminder on screen ends as soon as anything stands in its way,
    // the lesson being done first of all. A test runs its course.
    if (this.nudge && !this.nudge.test && gate !== 'ready')
      this.endNudge(gate === 'done' ? 'lesson done' : gate);
    if (!this.nudge && gate === 'ready') {
      const stage = reminderStage(
        stockholmClock(now).minutes,
        this.options.config,
      );
      // Due, or a new mood that has not been shown yet.
      const due =
        this.nextAt === null ||
        now >= this.nextAt ||
        (stage > this.lastStage && now - this.lastPeekAt >= MIN_GAP_MS);
      if (due) this.startNudge(now, false, stage);
    }
    this.notify();
  }

  private startNudge(now: number, test: boolean, stage: ReminderStage): void {
    const { config, clock } = this.options;
    const minutes = stockholmClock(now).minutes;
    const endsAt = streakEndsAt(now, minutes);
    const { line, ...copy } = pickDuoLine(
      stage,
      this.status().streak,
      this.options.random ?? Math.random,
      this.usedLines,
      (endsAt - now) / 60_000,
    );
    this.usedLines.add(line);
    const id = ++this.nudgeIds;
    const length = config.hub.peekSeconds * 1000;
    this.nudge = {
      id,
      stage,
      ...copy,
      startedAt: now,
      until: now + length,
      streakEndsAt: endsAt,
      test,
    };
    if (!test) {
      this.lastStage = stage;
      this.lastPeekAt = now;
      this.nextAt =
        now + peekIntervalMinutes(stage, config.everyMinutes) * 60_000;
    }
    this.nudgeTimer = clock.setTimeout(() => {
      this.nudgeTimer = undefined;
      if (this.nudge?.id !== id) return;
      this.endNudge('shown');
      this.evaluate();
    }, length);
    this.log(
      `${test ? 'test reminder' : 'reminder'} ${id} (stage ${stage}): ${copy.message}`,
    );
    if (config.lighting && (test || stage >= config.lighting.fromStage))
      void this.tintLamp();
    this.notify();
  }

  private endNudge(reason: string): void {
    const nudge = this.nudge;
    if (!nudge) return;
    this.nudge = null;
    if (this.nudgeTimer !== undefined)
      this.options.clock.clearTimeout(this.nudgeTimer);
    this.nudgeTimer = undefined;
    this.log(`reminder ${nudge.id} ended: ${reason}`);
    // A peek that simply ran its time leaves the red to its own timer; any
    // other end (the lesson done, a snooze, a stop) takes it back at once.
    if (reason !== 'shown') void this.untint();
    this.notify();
  }

  // ── The lamp ──

  /** Why a lamp is left alone, or null when it may be tinted. */
  private tintBlocker(target: string): string | null {
    const { engine } = this.options;
    const state = engine.state;
    const device = state.lighting.devices[target];
    if (!device || device.availability === 'unavailable') return 'unavailable';
    if (device.externalControl) return 'effect_running';
    const sceneId = state.lighting.currentScene;
    const scene = sceneId ? engine.scenes.get(sceneId) : undefined;
    if (!scene) return 'no_scene';
    if (scene.dynamic) return 'dynamic_scene';
    if (scene.lighting[target] === undefined) return 'not_in_scene';
    if (
      device.effectiveDesired.power !== true ||
      device.observed.power !== true
    )
      return 'lamp_off';
    // Set by hand, or by another automation: not Duo's to touch.
    if (
      Object.values(device.ownership).some(
        (owner) => owner?.kind === 'override',
      )
    )
      return 'adjusted';
    return null;
  }

  private ownsLamp(target: string): boolean {
    const device = this.options.engine.state.lighting.devices[target];
    return Object.values(device?.ownership ?? {}).some(
      (owner) =>
        owner?.kind === 'override' &&
        owner.actor.type === DUOLINGO_ACTOR.type &&
        owner.actor.id === DUOLINGO_ACTOR.id,
    );
  }

  private async tintLamp(): Promise<void> {
    const lighting = this.options.config.lighting;
    if (!lighting || this.tint) return;
    const { target } = lighting;
    const blocker = this.tintBlocker(target);
    if (blocker) {
      this.light = { target, state: 'skipped', reason: blocker };
      this.log(`lamp ${target} left alone: ${blocker}`);
      this.notify();
      return;
    }
    const tint = { target, timer: undefined, pending: true, cancelled: false };
    this.tint = tint;
    // The red lasts its time from the moment it was asked for.
    const endsAt = this.options.clock.now() + lighting.seconds * 1000;
    try {
      await this.options.engine.setLighting(
        target,
        {
          rgb: lighting.rgb,
          ...(lighting.brightness === undefined
            ? {}
            : { brightness: lighting.brightness }),
        },
        {
          actor: DUOLINGO_ACTOR,
          source: 'duolingo',
          reason: 'Duolingo reminder',
        },
        undefined,
        // One lamp only: the rest of the scene keeps its white.
        'target',
      );
    } catch {
      this.tint = null;
      this.light = { target, state: 'skipped', reason: 'refused' };
      this.notify();
      return;
    }
    if (this.disposed) return;
    this.light = { target, state: 'tinted', reason: null };
    this.notify();
    tint.pending = false;
    if (tint.cancelled) {
      await this.untint();
      return;
    }
    const timer = this.options.clock.setTimeout(
      () => void this.untint(),
      Math.max(0, endsAt - this.options.clock.now()),
    );
    if (this.tint) this.tint.timer = timer;
  }

  /**
   * Hands the lamp back to its scene. If a person changed it meanwhile, their
   * change stays and only the colour Duo put there goes back to the scene's.
   */
  private async untint(): Promise<void> {
    const tint = this.tint;
    if (!tint) return;
    if (tint.pending) {
      tint.cancelled = true;
      return;
    }
    this.tint = null;
    if (tint.timer !== undefined) this.options.clock.clearTimeout(tint.timer);
    const { engine } = this.options;
    const { target } = tint;
    const done = () => {
      if (this.light) this.light = { target, state: 'idle', reason: null };
      this.notify();
    };
    // A new scene (or the lamp's own recovery) already replaced the tint.
    if (!this.ownsLamp(target)) return done();
    const touched = Object.values(
      engine.state.lighting.devices[target]!.ownership,
    ).some((owner) => owner?.kind === 'override' && isHumanActor(owner.actor));
    try {
      // Untouched: back to the scene, exactly as Dynamisk hands lamps back.
      const released = touched
        ? false
        : (
            await engine.releaseAutomaticLighting([target], 'duolingo')
          ).includes(target);
      // Touched by hand, or the scene no longer covers the lamp: only what
      // Duo set goes back to the scene's value; the rest stays as it is.
      if (!released && this.ownsLamp(target)) {
        const device = engine.state.lighting.devices[target]!;
        const baseline = device.baselineDesired;
        const ours = (property: 'rgb' | 'brightness') => {
          const owner = device.ownership[property];
          return (
            owner?.kind === 'override' &&
            owner.actor.type === DUOLINGO_ACTOR.type &&
            owner.actor.id === DUOLINGO_ACTOR.id
          );
        };
        const values: LightingValues = {};
        if (ours('rgb')) {
          if (baseline.rgb !== undefined) values.rgb = baseline.rgb;
          else if (baseline.colorTemperature !== undefined)
            values.colorTemperature = baseline.colorTemperature;
        }
        if (ours('brightness') && baseline.brightness !== undefined)
          values.brightness = baseline.brightness;
        if (Object.keys(values).length === 0)
          this.log(`lamp ${target} has no scene colour to go back to`);
        else
          await engine.setLighting(
            target,
            values,
            {
              actor: DUOLINGO_ACTOR,
              source: 'duolingo',
              reason: 'Duolingo reminder: colour back to the scene',
            },
            undefined,
            'target',
          );
      }
    } catch {
      this.log(`lamp ${target} could not be handed back yet`);
    }
    done();
  }

  // ── Telling ──

  private notify(): void {
    const snapshot = this.snapshot();
    const key = JSON.stringify({ ...snapshot, stage: null });
    if (key === this.lastKey) return;
    this.lastKey = key;
    for (const listener of this.listeners) listener();
  }

  private log(message: string): void {
    this.options.log?.(`duolingo: ${message}`);
  }
}
