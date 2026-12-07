import type { Rgb } from '../core/artwork-palette.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import { isHumanActor } from '../core/automation-holds.js';
import {
  browserContext,
  frontFullscreen,
  viewingHold,
  type ViewingHold,
} from '../core/dynamic-context.js';
import {
  glideDuration,
  glideFinished,
  glideValueAt,
  makeGlide,
  type Glide,
} from '../core/dynamic-glide.js';
import {
  adaptivePlan,
  blockersShowVideo,
  dayCurveDepth,
  msUntilDayCurveChange,
  planDynamicLighting,
  sameDynamicValues,
  steamAppIdFromResourceClass,
  type DynamicComputerInput,
  type DynamicInputs,
  type DynamicLightingConfig,
  type DynamicPlan,
  type DynamicSituation,
} from '../core/dynamic-lighting.js';
import type { Actor, LightingValues, RoomState } from '../core/schemas.js';
import type { AmbilightScreenCue } from '../core/lamp15-ambilight.js';
import type { LugnEngine } from './lugn-engine.js';

/** Supplies what is playing and the colours of its artwork, without blocking. */
export type PaletteSource = {
  current(state: RoomState): { playing: boolean; palette: readonly Rgb[] };
  subscribe(listener: () => void): () => void;
};

/** Supplies the colours of a game's cover without blocking; empty until known. */
export type GameCoverSource = {
  current(appId: string): readonly Rgb[];
  subscribe(listener: () => void): () => void;
};

export type DynamicLightingStatus = {
  mode: 'music' | 'adaptive' | null;
  situation: DynamicPlan['situation'] | null;
  reason: string | null;
  evidence: string[];
  /** Lamps a person adjusted by hand; the modes leave them alone. */
  heldByUser: string[];
  /**
   * A film or a game on the screen, in the adaptive mode only: what the screen
   * ambilight request follows. Absent when there is neither.
   */
  screen?: AmbilightScreenCue;
  /** Present while the room stays as it is because of what is in front of the person. */
  hold?: {
    reason: ViewingHold['reason'];
    evidence: string;
    remainingMs: number;
  };
};

export type DynamicLightingOptions = {
  /**
   * The computer's idle blockers as PowerDevil lists them (null when
   * unreadable), plus the applications to ignore. Firefox and Zen report a
   * playing video this way even when the agent cannot classify the activity.
   */
  idleBlockers?: (deviceId: string) => {
    blockers: ReadonlyArray<{ app: string; reason: string }> | null;
    ignored: readonly string[];
  } | null;
  clock: Clock;
  engine: LugnEngine;
  config: DynamicLightingConfig;
  palette: PaletteSource;
  /** Cover colours of the running game; without it games do not colour the lamps. */
  gameCover?: GameCoverSource;
  /** Receives one line each time the controller's decision changes. */
  onDecision?: (message: string) => void;
  /**
   * A look that replaces this controller's own for one lamp while something
   * else lights it (the screen ambilight on the monitor bar's rear): kept dim
   * underneath, still as an automatic change. Null for the controller's look.
   * Call `observe()` when the answer changes.
   */
  underlay?: (target: string) => LightingValues | null;
};

const actor: Actor = { type: 'automation', id: 'lugn.dynamic' };
const releaseRetryMs = 10_000;
/** Artwork or playback that vanishes for less than this keeps the colours. */
const paletteGraceMs = 8_000;

/**
 * Drives lamps for scenes marked `dynamic`. The engine stays authoritative:
 * every change is an ordinary automatic lighting command, a hand adjustment
 * wins, and leaving a dynamic scene (or having nothing to follow) returns the
 * lamps to the scene's own static definition.
 */
export class DynamicLightingController {
  private readonly applied = new Map<string, LightingValues>();
  private readonly lastSentAt = new Map<string, number>();
  private committed: DynamicPlan | null = null;
  private candidate: {
    situation: DynamicPlan['situation'];
    since: number;
  } | null = null;
  private idleSince: number | null = null;
  private lastMusic: {
    playing: boolean;
    palette: readonly Rgb[];
    at: number;
  } | null = null;
  private lastGame: {
    appId: string;
    palette: readonly Rgb[];
    /** When the game was first missing (alt-tab); null while it is focused. */
    lostAt: number | null;
  } | null = null;
  private sceneRevision = -1;
  /** The active application and when it last changed, on the monotonic clock. */
  private appKey: string | null = null;
  private appSince: number | null = null;
  /** The path each lamp is on, and the look it is heading for. */
  private readonly glides = new Map<string, Glide>();
  private readonly goals = new Map<string, LightingValues>();
  /** Lamps whose fade has ended but whose exact final look is not yet sent. */
  private readonly finishing = new Set<string>();
  /** The situation just changed because a person plainly began something else. */
  private urgent = false;
  /** Instant lamps with a command still on its way. */
  private readonly instantInFlight = new Set<string>();
  /** Lamps that may still hold a value this controller put there. */
  private readonly driven = new Set<string>();
  private wake: TimerHandle | undefined;
  private wakeAt: number | null = null;
  private running = false;
  private rerun = false;
  private disposed = false;
  private status: DynamicLightingStatus = {
    mode: null,
    situation: null,
    reason: null,
    evidence: [],
    heldByUser: [],
  };
  private readonly unsubscribe: Array<() => void> = [];
  private lastLogged = '';

  constructor(private readonly options: DynamicLightingOptions) {
    this.unsubscribe.push(
      options.engine.stream.subscribe(() => this.observe()),
      options.palette.subscribe(() => this.observe()),
    );
    if (options.gameCover)
      this.unsubscribe.push(options.gameCover.subscribe(() => this.observe()));
    this.observe();
  }

  snapshot(): DynamicLightingStatus {
    return structuredClone(this.status);
  }

  observe(): void {
    if (this.disposed) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    void this.evaluate()
      .catch(() => undefined)
      .finally(() => {
        this.running = false;
        if (this.rerun && !this.disposed) {
          this.rerun = false;
          this.observe();
        }
      });
  }

  dispose(): void {
    this.disposed = true;
    this.clearWake();
    for (const stop of this.unsubscribe.splice(0)) stop();
  }

  private async evaluate(): Promise<void> {
    const { engine, config, clock } = this.options;
    const state = engine.state;
    // Every pending deadline is requested again below; the earliest one wins.
    this.clearWake();
    const sceneId = state.lighting.currentScene;
    const kind = sceneId ? engine.scenes.get(sceneId)?.dynamic : undefined;
    if (!kind) {
      this.reset();
      return;
    }
    if (state.lighting.sceneRevision !== this.sceneRevision) {
      // A person (or routine) selected a scene: whatever we sent is superseded.
      this.applied.clear();
      this.lastSentAt.clear();
      this.driven.clear();
      this.glides.clear();
      this.goals.clear();
      this.finishing.clear();
      this.committed = null;
      this.candidate = null;
      this.lastMusic = null;
      this.lastGame = null;
      this.sceneRevision = state.lighting.sceneRevision;
    }

    this.syncDriven(state);
    const music = this.musicWithGrace(
      this.options.palette.current(state),
      clock.monotonicNow(),
    );
    const computer = this.computerInput(state);
    // Only the adaptive mode follows a game; Musik is about the music alone.
    const game =
      kind === 'adaptive'
        ? this.gameWithGrace(
            computer?.activity === 'gaming'
              ? (computer.steamAppId ??
                  (computer.gameClass &&
                  this.fixedGameColour(computer.gameClass)
                    ? `class:${computer.gameClass}`
                    : null))
              : null,
            clock.monotonicNow(),
          )
        : [];
    const inputs: DynamicInputs = {
      roomOccupied:
        state.presence.state === 'occupied' &&
        state.presence.home.state !== 'away',
      computer,
      // The game on screen outranks background music for the accent colours.
      palette: game.length > 0 ? game : music.palette,
      musicPlaying: music.playing,
      ...(game.length > 0 ? { gameCover: true } : {}),
      dayDepth: dayCurveDepth(clock.now(), config.dayCurve),
    };
    // Nothing else may happen as the time of day changes the look.
    if (kind === 'adaptive') {
      const next = msUntilDayCurveChange(clock.now(), config.dayCurve);
      if (next !== null) this.armWake(next);
    }
    const raw = planDynamicLighting(kind, inputs, config);

    const now = clock.monotonicNow();
    let plan = raw;
    let hold: ViewingHold | null = null;
    // Only the adaptive mode settles: a new situation must hold for a few
    // seconds before lamps follow it, so a quick alt-tab never flashes the room.
    if (kind === 'adaptive') {
      if (
        !this.committed ||
        raw.situation === 'inactive' ||
        raw.situation === this.committed.situation
      ) {
        this.committed = raw;
        this.candidate = null;
      } else {
        if (this.candidate?.situation !== raw.situation)
          this.candidate = { situation: raw.situation, since: now };
        // Leaving the dark: what is in front of the person decides how long
        // the room waits. A paused video or the search for the next one keeps
        // it; another page or application releases it after a few seconds.
        hold = this.holdFor(this.committed, raw, inputs.computer);
        const settleAt =
          this.candidate.since +
          (raw.situation === 'cinema'
            ? (config.cinemaSettleMs ?? config.settleMs)
            : config.settleMs);
        const commitAt = Math.max(
          settleAt,
          hold ? now + hold.remainingMs : settleAt,
        );
        if (now >= commitAt) {
          this.urgent = hold?.reason === 'switched_away';
          this.committed = raw;
          this.candidate = null;
          hold = null;
        } else {
          // Keep the committed situation, with the current inputs, meanwhile.
          plan =
            this.committed.situation === 'inactive'
              ? this.committed
              : adaptivePlan(
                  this.committed.situation as DynamicSituation,
                  this.committed.reason,
                  this.committed.evidence,
                  inputs,
                  config,
                );
          this.armWake(commitAt - now);
        }
      }
    }
    this.armIdleWake(inputs.computer);

    this.status = {
      mode: kind,
      situation: plan.situation,
      reason: plan.reason,
      evidence: plan.evidence,
      heldByUser: this.status.heldByUser,
      ...(kind === 'adaptive' ? screenCue(plan, inputs.computer) : {}),
      ...(hold && hold.remainingMs > 0
        ? {
            hold: {
              reason: hold.reason,
              evidence: hold.evidence,
              remainingMs: hold.remainingMs,
            },
          }
        : {}),
    };
    this.log(kind, plan, hold, inputs.computer);
    await this.apply(plan, sceneId!, state.lighting.sceneRevision);
    this.urgent = false;
  }

  /**
   * How long the room should stay dark instead of following `raw`, from the
   * context in front of the person. Only the dark (cinema) look is held, and
   * never against a lock, a lost computer or an unknown state.
   */
  private holdFor(
    committed: DynamicPlan,
    raw: DynamicPlan,
    computer: DynamicComputerInput | null,
  ): ViewingHold | null {
    const { viewing } = this.options.config;
    if (
      !viewing.enabled ||
      committed.situation !== 'cinema' ||
      raw.situation === 'cinema' ||
      raw.situation === 'unknown' ||
      raw.situation === 'inactive' ||
      raw.reason === 'screen_locked'
    )
      return null;
    return viewingHold(computer?.front, viewing);
  }

  /**
   * Metadata from players and Home Assistant disagrees for a moment at track
   * changes and while a player refreshes. Colours that disappear for a few
   * seconds are kept, so the lamps do not fall back to the scene and recolour.
   */
  private musicWithGrace(
    music: { playing: boolean; palette: readonly Rgb[] },
    now: number,
  ): { playing: boolean; palette: readonly Rgb[] } {
    if (music.playing && music.palette.length > 0) {
      this.lastMusic = { ...music, at: now };
      return music;
    }
    const last = this.lastMusic;
    if (last && now - last.at < paletteGraceMs) {
      this.armWake(paletteGraceMs - (now - last.at) + 50);
      return { playing: last.playing, palette: last.palette };
    }
    this.lastMusic = null;
    return music;
  }

  /**
   * The cover colours of the focused Steam game. Alt-tabbing out of the game
   * for a few seconds keeps them, so the lamps do not blink to white and back.
   */
  private gameWithGrace(appId: string | null, now: number): readonly Rgb[] {
    const source = this.options.gameCover;
    if (!this.options.config.gameCovers) return [];
    if (appId) {
      // `class:<window class>` is a game without a Steam cover that has a fixed colour.
      const fixed = appId.startsWith('class:')
        ? this.fixedGameColour(appId.slice(6))
        : null;
      const palette = fixed ? [fixed] : (source?.current(appId) ?? []);
      if (palette.length > 0) {
        this.lastGame = { appId, palette, lostAt: null };
        return palette;
      }
    }
    const last = this.lastGame;
    if (last && (appId === null || appId === last.appId)) {
      // The grace runs from the moment the game was lost, not from the last
      // heartbeat that still showed it.
      last.lostAt ??= now;
      if (now - last.lostAt < paletteGraceMs) {
        this.armWake(paletteGraceMs - (now - last.lostAt) + 50);
        return last.palette;
      }
    }
    this.lastGame = null;
    return [];
  }

  private fixedGameColour(gameClass: string): Rgb | null {
    const hex = Object.entries(this.options.config.gameColors).find(
      ([name]) => name.toLowerCase() === gameClass,
    )?.[1];
    if (!hex) return null;
    return [
      Number.parseInt(hex.slice(1, 3), 16),
      Number.parseInt(hex.slice(3, 5), 16),
      Number.parseInt(hex.slice(5, 7), 16),
    ];
  }

  private async apply(
    plan: DynamicPlan,
    sceneId: string,
    revision: number,
  ): Promise<void> {
    const { engine, clock, config } = this.options;
    const state = engine.state;
    const held: string[] = [];
    const entries = Object.entries(plan.targets);

    if (plan.situation === 'inactive') {
      // The room engine owns an empty room. Forget what was sent so the next
      // entry sends the current look again, rather than assuming it survived.
      this.applied.clear();
      this.glides.clear();
      this.goals.clear();
      this.finishing.clear();
      return;
    }

    if (entries.length > 0 && entries.every(([, v]) => v === 'release')) {
      // Nothing to follow: return to the scene's own look, once.
      if (this.driven.size === 0) return;
      if (await this.releaseToScene()) {
        this.applied.clear();
        this.lastSentAt.clear();
        this.glides.clear();
        this.goals.clear();
        this.finishing.clear();
        // Lamps the engine had to skip (an external effect) stay on the list.
        this.syncDriven(engine.state);
        this.status.heldByUser = [];
      } else {
        // The engine refused (for example an OFF hold); keep trying.
        this.armWake(releaseRetryMs);
      }
      return;
    }

    const instant = new Set(config.glide.instant);
    // Instant lamps go first so they do not wait for the other lamps.
    const ordered = [...entries].sort(
      ([a], [b]) => Number(instant.has(b)) - Number(instant.has(a)),
    );
    for (const [target, planned] of ordered) {
      if (this.disposed) return;
      if (planned === 'release') continue;
      const goal = this.options.underlay?.(target) ?? planned;
      const device = state.lighting.devices[target];
      if (!device || device.availability === 'unavailable') continue;
      if (device.externalControl || isHeldByUser(device)) {
        if (isHeldByUser(device)) held.push(target);
        // A hand on the lamp ends its fade; it is left exactly as it is.
        this.glides.delete(target);
        this.goals.delete(target);
        this.finishing.delete(target);
        continue;
      }
      const now = clock.monotonicNow();
      // A new goal starts a new glide from where the lamp is right now, which
      // is how a half-finished fade turns round without a jump.
      let glide = this.glides.get(target);
      const fades = config.glide.enabled && !instant.has(target);
      if (fades && !sameDynamicValues(this.goals.get(target), goal)) {
        const current = this.currentLook(target, now, state);
        glide =
          makeGlide(
            current,
            goal,
            glideDuration(current, goal, config.glide, this.urgent),
            now,
          ) ?? undefined;
        this.goals.set(target, goal);
        if (glide) {
          this.glides.set(target, glide);
          this.finishing.add(target);
        } else {
          this.glides.delete(target);
          this.finishing.delete(target);
        }
      }
      const gliding = glide !== undefined && !glideFinished(glide, now);
      const wanted = glide && gliding ? glideValueAt(glide, now) : goal;
      // About a dozen steps to a fade, never closer together than `stepMs`.
      const stepMs = glide
        ? Math.max(config.glide.stepMs, Math.ceil(glide.durationMs / 12))
        : instant.has(target)
          ? config.glide.stepMs
          : config.minChangeIntervalMs;
      if (gliding) this.armWake(stepMs);
      // The last step of a fade is the exact look, not one within a lamp's
      // tolerance, so the lamp ends precisely where a snap would have put it.
      const exactFinal =
        glide !== undefined &&
        !gliding &&
        this.finishing.has(target) &&
        !exactlySame(this.applied.get(target), goal);
      if (!exactFinal && sameDynamicValues(this.applied.get(target), wanted))
        continue;
      const since = now - (this.lastSentAt.get(target) ?? -Infinity);
      // Steps of a fade are spaced by the step length; other changes by the
      // ordinary minimum interval.
      if (since < stepMs) {
        this.armWake(stepMs - since);
        continue;
      }
      if (instant.has(target)) {
        // At most one command per lamp; its completion asks again.
        if (this.instantInFlight.has(target)) continue;
        this.lastSentAt.set(target, now);
        this.sendInstant(target, wanted, plan.reason);
        continue;
      }
      this.lastSentAt.set(target, now);
      try {
        await this.send(target, wanted, plan.reason);
        this.applied.set(target, wanted);
        this.driven.add(target);
        if (!gliding) this.finishing.delete(target);
      } catch {
        // Held or unavailable lamps keep their state; the next change retries.
      }
      // A person or scene change during the await supersedes the rest.
      if (
        engine.state.lighting.sceneRevision !== revision ||
        engine.state.lighting.currentScene !== sceneId
      ) {
        this.rerun = true;
        return;
      }
    }
    this.status.heldByUser = held;
  }

  private send(
    target: string,
    values: LightingValues,
    reason: string,
  ): Promise<unknown> {
    // Target scope: one lamp's white must not retune the rest of the scene.
    return this.options.engine.setLighting(
      target,
      values,
      {
        actor,
        source: 'dynamic-lighting',
        reason: `Dynamic lighting: ${reason}`,
      },
      undefined,
      'target',
    );
  }

  /**
   * Sends an instant lamp its look without holding up the pass: a slow bulb
   * must not delay the others' fades. The value is recorded up front, so
   * whatever forgets what was sent (a scene, an empty room) also forgets this.
   */
  private sendInstant(
    target: string,
    values: LightingValues,
    reason: string,
  ): void {
    this.instantInFlight.add(target);
    this.applied.set(target, values);
    this.driven.add(target);
    void this.send(target, values, reason).then(
      () => {
        this.instantInFlight.delete(target);
        this.observe();
      },
      () => {
        // Held or unavailable lamps keep their state; the next change retries.
        this.instantInFlight.delete(target);
        if (this.applied.get(target) === values) this.applied.delete(target);
      },
    );
  }

  /**
   * Where a lamp is now: on its glide, else at the last value sent, else as
   * the device was last seen. Unknown (null from `makeGlide`) means set directly.
   */
  private currentLook(
    target: string,
    now: number,
    state: RoomState,
  ): LightingValues | undefined {
    const glide = this.glides.get(target);
    if (glide) return glideValueAt(glide, now);
    const applied = this.applied.get(target);
    if (applied) return applied;
    const observed = state.lighting.devices[target]?.observed;
    if (!observed || Object.keys(observed).length === 0) return undefined;
    return observed.power === false
      ? { power: false }
      : { power: true, ...observed };
  }

  /**
   * The engine's own record says which lamps still carry a value this
   * controller put there, so a restart or an external effect never loses track.
   */
  private syncDriven(state: RoomState): void {
    for (const target of Object.keys(this.options.config.targets)) {
      const owners = Object.values(
        state.lighting.devices[target]?.ownership ?? {},
      );
      if (
        owners.some(
          (owner) =>
            owner.kind === 'override' &&
            owner.actor.type === actor.type &&
            owner.actor.id === actor.id,
        )
      )
        this.driven.add(target);
      else this.driven.delete(target);
    }
  }

  /**
   * Hands the lamps this controller drove back to the scene, one by one. The
   * engine skips any lamp a person has adjusted, so that adjustment is never
   * overwritten, and leaves every other lamp untouched.
   */
  private async releaseToScene(): Promise<boolean> {
    try {
      await this.options.engine.releaseAutomaticLighting(
        [...this.driven],
        'dynamic-lighting',
      );
      return true;
    } catch {
      return false;
    }
  }

  private computerInput(state: RoomState): DynamicComputerInput | null {
    const { clock, config } = this.options;
    const devices = state.computer.devices;
    const id = config.computerDeviceId ?? Object.keys(devices)[0];
    const observation = id ? devices[id] : undefined;
    if (
      !observation ||
      observation.availability !== 'online' ||
      observation.freshness !== 'fresh' ||
      observation.reason !== 'live'
    ) {
      this.idleSince = null;
      return null;
    }
    const idle = observation.observed.idle;
    if (idle === true) this.idleSince ??= clock.monotonicNow();
    else this.idleSince = null;
    let activity: DynamicComputerInput['activity'] =
      observation.activity.classification;
    // What is in front of the person, from the browser feed and the window list.
    const now = clock.monotonicNow();
    const appKey = observation.observed.activeApplication
      ? `${observation.observed.activeApplication.id ?? ''}|${observation.observed.activeApplication.resourceClass ?? ''}`
      : null;
    if (appKey !== this.appKey) {
      // The first sighting says nothing about how long the application has been there.
      this.appSince = this.appKey === null ? null : now;
      this.appKey = appKey;
    }
    const desktopNow =
      (observation.observedAt ?? clock.now()) +
      (clock.now() - (observation.receivedAt ?? clock.now()));
    const context = config.viewing.enabled
      ? browserContext(
          observation.observed,
          desktopNow,
          this.appSince === null ? null : now - this.appSince,
        )
      : null;
    if (activity !== 'gaming' && activity !== 'video') {
      const listed = this.options.idleBlockers?.(id!);
      // The display power policy's evidence, stricter for lamps (a wrong guess
      // changes light, not just keeps a screen awake): a video blocker, or a
      // full-screen window with sound and a playing player that is not music.
      const fullscreenPlayback =
        observation.observed.fullscreen === true &&
        observation.observed.audio?.playing === true &&
        activity !== 'music' &&
        observation.observed.media?.some(
          (player) =>
            player.playback === 'playing' &&
            (player.contentType === null ||
              player.contentType.startsWith('video/')),
        ) === true;
      const guessed =
        fullscreenPlayback ||
        (listed && blockersShowVideo(listed.blockers, listed.ignored));
      // PowerDevil lists a video in any tab, also one nobody sees. When the
      // browser says nothing on screen is playing, that guess is not trusted.
      if (
        context?.videoPlaying === true ||
        (guessed && context?.videoPlaying !== false)
      )
        activity = 'video';
    }
    return {
      locked: observation.observed.locked,
      idle,
      fullscreen:
        observation.observed.fullscreen === true ||
        (config.viewing.enabled &&
          frontFullscreen(observation.observed, desktopNow))
          ? true
          : observation.observed.fullscreen,
      activity,
      steamAppId:
        activity === 'gaming'
          ? steamAppIdFromResourceClass(
              observation.observed.activeApplication?.resourceClass,
            )
          : null,
      gameClass:
        activity === 'gaming'
          ? (observation.observed.activeApplication?.resourceClass?.toLowerCase() ??
            null)
          : null,
      idleForMs:
        this.idleSince === null ? null : clock.monotonicNow() - this.idleSince,
      ...(context ? { front: context.front, coverage: context.coverage } : {}),
    };
  }

  private armIdleWake(computer: DynamicComputerInput | null): void {
    if (!computer || computer.idle !== true || computer.idleForMs === null)
      return;
    const remaining = this.options.config.idleAfterMs - computer.idleForMs;
    if (remaining > 0) this.armWake(remaining + 50);
  }

  /** Requests a re-evaluation; the earliest pending request wins. */
  private armWake(delayMs: number): void {
    const { clock } = this.options;
    const at = clock.monotonicNow() + Math.max(50, Math.ceil(delayMs));
    if (this.wakeAt !== null && this.wakeAt <= at) return;
    this.clearWake();
    this.wakeAt = at;
    this.wake = clock.setTimeout(() => {
      this.wake = undefined;
      this.wakeAt = null;
      this.observe();
    }, at - clock.monotonicNow());
  }

  private clearWake(): void {
    if (this.wake !== undefined) this.options.clock.clearTimeout(this.wake);
    this.wake = undefined;
    this.wakeAt = null;
  }

  private reset(): void {
    if (this.status.mode === null && this.applied.size === 0) return;
    this.clearWake();
    this.driven.clear();
    this.applied.clear();
    this.lastSentAt.clear();
    this.glides.clear();
    this.goals.clear();
    this.finishing.clear();
    this.urgent = false;
    this.appKey = null;
    this.appSince = null;
    this.committed = null;
    this.candidate = null;
    this.lastMusic = null;
    this.lastGame = null;
    this.idleSince = null;
    this.sceneRevision = -1;
    this.lastLogged = '';
    this.status = {
      mode: null,
      situation: null,
      reason: null,
      evidence: [],
      heldByUser: [],
    };
  }

  private log(
    kind: string,
    plan: DynamicPlan,
    hold: ViewingHold | null,
    computer: DynamicComputerInput | null = null,
  ): void {
    const staying =
      hold && hold.remainingMs > 0
        ? ` [stays: ${hold.reason} — ${hold.evidence}]`
        : '';
    const line = `dynamic lighting (${kind}): ${plan.situation} — ${plan.reason} (${plan.evidence.join('; ')})${staying}${describeInputs(computer)}`;
    if (line === this.lastLogged) return;
    this.lastLogged = line;
    this.options.onDecision?.(line);
  }
}

/**
 * A game in front (unlocked) is a game, whether full screen or not; otherwise
 * the committed cinema situation (full-screen or tiled media, a Plex film,
 * also while a viewing hold keeps it) is a film.
 */
function screenCue(
  plan: DynamicPlan,
  computer: DynamicComputerInput | null,
): { screen?: AmbilightScreenCue } {
  if (plan.situation === 'inactive') return {};
  if (computer && computer.locked !== true && computer.activity === 'gaming')
    return {
      screen: {
        kind: 'game',
        reason: computer.fullscreen === true ? 'game_fullscreen' : 'game',
      },
    };
  if (plan.situation === 'cinema')
    return { screen: { kind: 'film', reason: plan.reason } };
  return {};
}

/** The inputs behind a decision, without timers, so a line changes only when they do. */
function describeInputs(computer: DynamicComputerInput | null): string {
  if (!computer) return '';
  const front = computer.front;
  const where = !front
    ? 'front unknown'
    : front.kind === 'video_page'
      ? `front ${front.page ?? 'video site'}${front.media ? ` ${front.media.state}` : ''}`
      : front.kind === 'other_page'
        ? `front ${front.category} page`
        : 'front other app';
  const tiled = computer.coverage?.evidence.length
    ? `, ${computer.coverage.windows} media windows ${computer.coverage.percent} %`
    : '';
  return ` {${computer.activity}, ${computer.fullscreen === true ? 'full screen' : 'windowed'}, ${where}${tiled}}`;
}

function exactlySame(
  left: LightingValues | undefined,
  right: LightingValues,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isHeldByUser(
  device: RoomState['lighting']['devices'][string],
): boolean {
  return Object.values(device.ownership).some(
    (entry) => entry?.kind === 'override' && isHumanActor(entry.actor),
  );
}
