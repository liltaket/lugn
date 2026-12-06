import type { Rgb } from '../core/artwork-palette.js';
import type { Clock, TimerHandle } from '../core/clock.js';
import { isHumanActor } from '../core/automation-holds.js';
import {
  browserContext,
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
import type { ContextSource } from '../core/context-fusion.js';
import {
  emptyPlexFilmMemory,
  deskInputAgeMs,
  filmPresence,
  stepPlexFilm,
  type PlexFilmDecision,
  type PlexFilmMemory,
} from '../core/plex-film.js';
import type { Actor, LightingValues, RoomState } from '../core/schemas.js';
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
   * Fused multi-device context. Give it only when context fusion is `active`:
   * the device it names as primary then supplies the computer input, and the
   * legacy choice (`computerDeviceId`, else the first computer) is the fallback.
   * Without it the behaviour is exactly the earlier one.
   */
  context?: ContextSource;
  /**
   * The fused estimate the Plex film look (`config.plexFilm`) reads to know
   * that you are in the room. Give it in both `shadow` and `active` fusion: it
   * weighs your own devices together with the sensor, and it never chooses the
   * computer. Defaults to `context`; without either the film look is inert.
   */
  filmContext?: ContextSource;
  /**
   * With fused context: how long the previous primary computer stays the
   * driver after it stops being usable, before the legacy choice takes over.
   * Defaults to `primaryGraceMs`.
   */
  primaryGraceMs?: number;
};

const actor: Actor = { type: 'automation', id: 'lugn.dynamic' };
const releaseRetryMs = 10_000;
/** Artwork or playback that vanishes for less than this keeps the colours. */
const paletteGraceMs = 8_000;
/** A primary computer that drops out for less than this keeps driving the lamps. */
export const primaryGraceMs = 30_000;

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
  /** The computer last used, tracked only with fused context. */
  private driver: string | undefined;
  /** The driver was chosen as the fused primary, not as the legacy fallback. */
  private driverIsPrimary = false;
  /** When the primary was first not usable while still held as the driver. */
  private lostPrimaryAt: number | null = null;
  /** The held driver is unusable right now but inside its grace period. */
  private holding = false;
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
  /** What the Plex film decision remembers, and its latest answer. */
  private filmMemory: PlexFilmMemory = emptyPlexFilmMemory();
  private film: PlexFilmDecision | null = null;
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
    if (options.context)
      this.unsubscribe.push(options.context.subscribe(() => this.observe()));
    if (options.filmContext && options.filmContext !== options.context)
      this.unsubscribe.push(
        options.filmContext.subscribe(() => this.observe()),
      );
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
      this.filmMemory = emptyPlexFilmMemory();
      this.film = null;
      this.sceneRevision = state.lighting.sceneRevision;
    }

    this.syncDriven(state);
    const music = this.musicWithGrace(
      this.options.palette.current(state),
      clock.monotonicNow(),
    );
    const computer = this.computerInput(state);
    // Only the adaptive mode follows a film from Plex, and only with Plex,
    // a fused estimate and the setting all present; otherwise this is absent.
    const film =
      kind === 'adaptive' ? this.filmInput(state, computer) : undefined;
    // Only the adaptive mode follows a game; Musik is about the music alone.
    const game =
      kind === 'adaptive'
        ? this.gameWithGrace(
            computer?.activity === 'gaming'
              ? (computer.steamAppId ?? null)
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
      ...(film ? { film } : {}),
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
        hold = this.holdFor(state, this.committed, raw, inputs.computer);
        const settleAt = this.candidate.since + config.settleMs;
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
    this.log(kind, plan, hold);
    await this.apply(plan, sceneId!, state.lighting.sceneRevision);
    this.urgent = false;
  }

  /**
   * How long the room should stay dark instead of following `raw`, from the
   * context in front of the person. Only the dark (cinema) look is held, and
   * never against a lock, a lost computer or an unknown state.
   */
  private holdFor(
    state: RoomState,
    committed: DynamicPlan,
    raw: DynamicPlan,
    computer: DynamicComputerInput | null,
  ): ViewingHold | null {
    const { viewing } = this.options.config;
    const filmHold = this.film?.hold ?? null;
    if (
      !viewing.enabled ||
      committed.situation !== 'cinema' ||
      raw.situation === 'cinema' ||
      // An unknown computer is no reason to stay; a Plex film that is paused
      // or has just ended on its own player is.
      (raw.situation === 'unknown' && !filmHold) ||
      raw.situation === 'inactive' ||
      raw.reason === 'screen_locked'
    )
      return null;
    const front = viewingHold(computer?.front, viewing);
    if (!filmHold) return front;
    // A film paused on this very computer is left when something else plainly
    // began there after the pause; a player elsewhere has nothing to do with it.
    const film = this.film!;
    if (
      front?.reason === 'switched_away' &&
      film.computerDeviceId !== null &&
      film.computerDeviceId === this.chooseComputer(state) &&
      film.stateAgeMs !== null &&
      (computer?.front?.frontAgeMs ?? Infinity) < film.stateAgeMs
    )
      return front;
    return filmHold;
  }

  /**
   * The Plex film look, when it is switched on and everything it needs is
   * there. Whether you are in the room comes from the fused estimate only: the
   * presence sensor alone cannot say whose film it is. The desk wins while the
   * driving computer is in use. A film on a computer that is locked is not
   * being watched.
   */
  private filmInput(
    state: RoomState,
    computer: DynamicComputerInput | null,
  ): { evidence: string } | undefined {
    const { config, clock } = this.options;
    const estimates = this.options.filmContext ?? this.options.context;
    const film = config.plexFilm;
    if (!film.enabled || !estimates) {
      this.film = null;
      return undefined;
    }
    const step = stepPlexFilm(
      this.filmMemory,
      {
        now: clock.now(),
        plex: state.plex,
        presence: filmPresence(estimates.current()),
        deskInputAgeMs: deskInputAgeMs(computer),
      },
      film,
      config.viewing,
    );
    this.filmMemory = step.memory;
    this.film = step.decision;
    if (step.recheckInMs !== null) this.armWake(step.recheckInMs + 50);
    if (step.decision.mode !== 'watching') return undefined;
    if (
      computer?.locked === true &&
      step.decision.computerDeviceId !== null &&
      step.decision.computerDeviceId === this.chooseComputer(state)
    )
      return undefined;
    return { evidence: step.decision.evidence };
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
    if (!source || !this.options.config.gameCovers) return [];
    if (appId) {
      const palette = source.current(appId);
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

    const glideOn = config.glide.enabled;
    for (const [target, goal] of entries) {
      if (this.disposed) return;
      if (goal === 'release') continue;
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
      if (glideOn && !sameDynamicValues(this.goals.get(target), goal)) {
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
      this.lastSentAt.set(target, now);
      try {
        // Target scope: one lamp's white must not retune the rest of the scene.
        await engine.setLighting(
          target,
          wanted,
          {
            actor,
            source: 'dynamic-lighting',
            reason: `Dynamic lighting: ${plan.reason}`,
          },
          undefined,
          'target',
        );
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
    const id = this.chooseComputer(state);
    const observation = id ? devices[id] : undefined;
    if (
      !observation ||
      observation.availability !== 'online' ||
      observation.freshness !== 'fresh' ||
      observation.reason !== 'live'
    ) {
      // A held primary keeps its idle clock across a short drop-out.
      if (!this.holding) this.idleSince = null;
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
    // The agent's own input age, when it reports one, ignores idle inhibitors.
    const reportedInputAge = observation.observed.device?.inputIdleMs;
    const inputAgeMs =
      reportedInputAge === null || reportedInputAge === undefined
        ? null
        : reportedInputAge +
          Math.max(
            0,
            clock.now() -
              (observation.receivedAt ?? observation.observedAt ?? clock.now()),
          );
    return {
      locked: observation.observed.locked,
      idle,
      ...(inputAgeMs !== null ? { inputAgeMs } : {}),
      fullscreen: observation.observed.fullscreen,
      activity,
      steamAppId:
        activity === 'gaming'
          ? steamAppIdFromResourceClass(
              observation.observed.activeApplication?.resourceClass,
            )
          : null,
      idleForMs:
        this.idleSince === null ? null : clock.monotonicNow() - this.idleSince,
      ...(context ? { front: context.front, coverage: context.coverage } : {}),
    };
  }

  /**
   * The computer whose activity drives the lamps. With fused context, the
   * device it names primary, when that device is online and live; otherwise
   * (and without fusion) the configured computer, else the first one. A
   * primary that drops out stays the driver for a short grace period, so a
   * flapping connection does not hand the lamps to another machine and reset
   * what was learned about the first one.
   */
  private chooseComputer(state: RoomState): string | undefined {
    const devices = state.computer.devices;
    const legacy =
      this.options.config.computerDeviceId ?? Object.keys(devices)[0];
    const { context, clock } = this.options;
    if (!context) return legacy;
    const primary = context.current()?.primaryDeviceId ?? null;
    const observation = primary ? devices[primary] : undefined;
    const primaryUsable =
      primary !== null &&
      observation?.availability === 'online' &&
      observation.freshness === 'fresh' &&
      observation.reason === 'live';
    const wanted = primaryUsable ? primary : legacy;
    this.holding = false;
    if (wanted === this.driver && primaryUsable === this.driverIsPrimary) {
      this.lostPrimaryAt = null;
      return wanted;
    }
    if (
      !primaryUsable &&
      this.driverIsPrimary &&
      this.driver !== undefined &&
      this.driver !== legacy
    ) {
      const now = clock.monotonicNow();
      this.lostPrimaryAt ??= now;
      const remaining =
        (this.options.primaryGraceMs ?? primaryGraceMs) -
        (now - this.lostPrimaryAt);
      if (remaining > 0) {
        this.holding = true;
        this.armWake(remaining);
        return this.driver;
      }
    }
    this.lostPrimaryAt = null;
    this.driverIsPrimary = primaryUsable;
    if (wanted !== this.driver) {
      // Another computer's idle time and active application are not this one's.
      this.driver = wanted;
      this.idleSince = null;
      this.appKey = null;
      this.appSince = null;
    }
    return wanted;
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
    this.filmMemory = emptyPlexFilmMemory();
    this.film = null;
    this.idleSince = null;
    this.driver = undefined;
    this.driverIsPrimary = false;
    this.lostPrimaryAt = null;
    this.holding = false;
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

  private log(kind: string, plan: DynamicPlan, hold: ViewingHold | null): void {
    const staying =
      hold && hold.remainingMs > 0
        ? ` [stays: ${hold.reason} — ${hold.evidence}]`
        : '';
    const line = `dynamic lighting (${kind}): ${plan.situation} — ${plan.reason} (${plan.evidence.join('; ')})${staying}`;
    if (line === this.lastLogged) return;
    this.lastLogged = line;
    this.options.onDecision?.(line);
  }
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
