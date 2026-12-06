import { z } from 'zod';
import type { ContextEstimate } from './context-fusion.js';
import {
  viewingHold,
  type DynamicFront,
  type DynamicViewingConfig,
  type ViewingHold,
} from './dynamic-context.js';
import type { PlexObservation, PlexSession } from './plex.js';

/**
 * Plex playback as a reason for Dynamisk's film look (docs/DYNAMIC-LIGHTING.md).
 *
 * The decision is pure: it reads the Plex observation, whether you are in the
 * room and the time, and returns whether the film look applies. A film counts
 * only when it is yours (`attribution: own`), plays on a player placed in the
 * room (`location: room`), is a movie or an episode, and you are in the room.
 * Anything unknown never starts a film, and an unknown that arrives while one
 * runs keeps the look for a while before it is let go, never at once.
 *
 * Ending is the same context-dependent hysteresis as for a video in the
 * browser: the wait is worked out by `viewingHold`, so a pause, a finished
 * episode and a stopped film each keep the room dark for their own time.
 */
export const PlexFilmConfigSchema = z
  .object({
    /** Off by default: nothing in this module runs until it is switched on. */
    enabled: z.boolean().default(false),
    /** The last part of a title counts as its end credits. */
    endCreditsMs: z.number().int().min(0).max(1_800_000).default(180_000),
    /** Stopped before the credits: the room follows soon. */
    stoppedHoldMs: z.number().int().min(5_000).max(600_000).default(30_000),
    /** Plex, or whether you are here, went unknown: the look stays this long, then goes. */
    unsureHoldMs: z.number().int().min(10_000).max(1_800_000).default(300_000),
  })
  .strict();
export type PlexFilmConfig = z.output<typeof PlexFilmConfigSchema>;

/** Whether you are in the room, from the fused context. */
export type FilmPresence = 'in_room' | 'unknown' | 'away';

/** Maps the fused in-room level; no estimate yet is unknown, never away. */
export function filmPresence(
  estimate: Pick<ContextEstimate, 'inRoom'> | null | undefined,
): FilmPresence {
  switch (estimate?.inRoom.level) {
    case 'present':
    case 'likely':
      return 'in_room';
    case 'absent':
    case 'unlikely':
      return 'away';
    default:
      return 'unknown';
  }
}

export type PlexFilmReason =
  | 'not_watching'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'stopped'
  | 'plex_unsure'
  | 'plex_restart'
  | 'presence_unsure'
  | 'left_room';

export type PlexFilmDecision = {
  /** `watching` is the film look; `holding` wants it kept; `off` lets it go. */
  mode: 'off' | 'watching' | 'holding';
  reason: PlexFilmReason;
  /** No titles or user names: this reaches the log. */
  evidence: string;
  /** Present while `holding`; the same shape the browser context produces. */
  hold: ViewingHold | null;
  /** The computer the player runs on, when the configuration links one. */
  computerDeviceId: string | null;
  /** Time since the playback state last changed, when known. */
  stateAgeMs: number | null;
};

type Watched = {
  sessionKey: string;
  state: 'playing' | 'paused';
  stateSince: number;
  mediaType: 'movie' | 'episode';
  deviceKey: string | null;
  computerDeviceId: string | null;
  viewOffsetMs: number;
  positionObservedAt: number;
  durationMs: number | null;
};

type Gone = {
  at: number;
  kind: 'ended' | 'stopped' | 'restart';
  watched: Watched;
};

/** What the decision remembers between two looks; the caller keeps it. */
export type PlexFilmMemory = {
  watched: Watched | null;
  gone: Gone | null;
  /** When Plex or the in-room signal first went unknown during a film. */
  unsureSince: number | null;
};

export const emptyPlexFilmMemory = (): PlexFilmMemory => ({
  watched: null,
  gone: null,
  unsureSince: null,
});

export type PlexFilmInput = {
  /** Wall time, the same clock Plex's session times are on. */
  now: number;
  plex: PlexObservation;
  presence: FilmPresence;
};

const MINUTE = 60_000;
const minutes = (ms: number) => Math.max(1, Math.round(ms / MINUTE));

const off = (reason: PlexFilmReason, evidence: string): PlexFilmDecision => ({
  mode: 'off',
  reason,
  evidence,
  hold: null,
  computerDeviceId: null,
  stateAgeMs: null,
});

const isFilm = (session: PlexSession): boolean =>
  session.attribution === 'own' &&
  session.placement.location === 'room' &&
  (session.mediaType === 'movie' || session.mediaType === 'episode');

function plexReliable(plex: PlexObservation): boolean {
  return (
    plex.availability === 'online' &&
    plex.freshness === 'fresh' &&
    plex.reason === 'live'
  );
}

const where = (watched: Watched): string =>
  watched.deviceKey ?? 'a player in the room';

/** A Plex pause is a paused video to `viewingHold`; its own wording is added. */
function pausedHold(
  watched: Watched,
  now: number,
  viewing: DynamicViewingConfig,
): ViewingHold | null {
  const sincePause = Math.max(0, now - watched.stateSince);
  const hold = viewingHold(mediaFront('paused', sincePause), viewing);
  return (
    hold && { ...hold, evidence: `Plex paused ${minutes(sincePause)} min ago` }
  );
}

function mediaFront(
  state: 'paused' | 'ended',
  stateAgeMs: number,
): DynamicFront {
  return {
    kind: 'video_page',
    page: null,
    pageAgeMs: null,
    frontAgeMs: null,
    media: { state, stateAgeMs, interactionAgeMs: null, ad: false },
  };
}

/** Where the title had got to at `at`, assuming it kept playing from the last report. */
function positionAt(watched: Watched, at: number): number {
  const elapsed =
    watched.state === 'playing'
      ? Math.max(0, at - watched.positionObservedAt)
      : 0;
  return watched.viewOffsetMs + elapsed;
}

function endedHold(
  gone: Gone,
  now: number,
  viewing: DynamicViewingConfig,
  film: PlexFilmConfig,
): PlexFilmDecision {
  const sinceEnd = Math.max(0, now - gone.at);
  if (gone.kind === 'restart')
    return unsureDecision(
      'plex_restart',
      gone.at,
      now,
      film,
      'Plex restarted while a film played',
      gone.watched,
      viewing,
    );
  const nearEnd =
    gone.watched.durationMs !== null &&
    positionAt(gone.watched, gone.at) >=
      gone.watched.durationMs - film.endCreditsMs;
  // A finished episode may be followed by the next; a stopped film is not.
  const config: DynamicViewingConfig =
    nearEnd && gone.watched.mediaType === 'episode'
      ? viewing
      : { ...viewing, endedHoldMs: film.stoppedHoldMs };
  const hold = viewingHold(mediaFront('ended', sinceEnd), config);
  const reason = nearEnd ? 'ended' : 'stopped';
  if (!hold || hold.remainingMs <= 0)
    return off(reason, `Plex playback ${reason}; nothing keeps the room dark`);
  const evidence = nearEnd
    ? `Plex playback ended ${sinceEnd < MINUTE ? 'just now' : `${minutes(sinceEnd)} min ago`}; the next may start`
    : `Plex playback stopped ${sinceEnd < MINUTE ? 'just now' : `${minutes(sinceEnd)} min ago`}`;
  return {
    mode: 'holding',
    reason,
    evidence,
    hold: { ...hold, evidence },
    computerDeviceId: gone.watched.computerDeviceId,
    stateAgeMs: sinceEnd,
  };
}

function unsureDecision(
  reason: 'plex_unsure' | 'presence_unsure' | 'plex_restart',
  since: number,
  now: number,
  film: PlexFilmConfig,
  evidence: string,
  watched?: Watched,
  viewing?: DynamicViewingConfig,
): PlexFilmDecision {
  let remainingMs = film.unsureHoldMs - Math.max(0, now - since);
  // A pause already running keeps its own, longer wait.
  const pause =
    watched?.state === 'paused' && viewing
      ? pausedHold(watched, now, viewing)
      : null;
  if (pause) remainingMs = Math.max(remainingMs, pause.remainingMs);
  if (remainingMs <= 0)
    return off(reason, `${evidence} for long enough; the room is let go`);
  const text = `${evidence}; the look stays ${minutes(remainingMs)} min more`;
  return {
    mode: 'holding',
    reason,
    evidence: text,
    hold: { reason: 'source_unsure', remainingMs, evidence: text },
    computerDeviceId: watched?.computerDeviceId ?? null,
    stateAgeMs: null,
  };
}

/**
 * One look at the situation. Returns the next memory and the decision; give
 * the returned memory back on the next call. Calling again with the same input
 * gives the same decision, so repeated evaluations are harmless.
 */
export function stepPlexFilm(
  memory: PlexFilmMemory,
  input: PlexFilmInput,
  film: PlexFilmConfig,
  viewing: DynamicViewingConfig,
): { memory: PlexFilmMemory; decision: PlexFilmDecision } {
  const { now, plex, presence } = input;
  const reset = (decision: PlexFilmDecision) => ({
    memory: emptyPlexFilmMemory(),
    decision,
  });

  if (presence === 'away')
    return reset(off('left_room', 'You are not in the room'));

  // A film that has ended keeps its own wait, whatever else is unknown.
  if (memory.gone) {
    const decision = endedHold(memory.gone, now, viewing, film);
    // A new film that has begun (a next episode) takes over below.
    const playsAgain = plex.sessions.some(
      (s) => isFilm(s) && s.state !== 'stopped',
    );
    if (!plexReliable(plex) || !playsAgain)
      return decision.mode === 'off'
        ? reset(decision)
        : { memory: { ...memory, unsureSince: null }, decision };
  }

  if (!plexReliable(plex)) {
    // Unknown is not "nothing playing": keep what was, for a while.
    if (!memory.watched)
      return reset(off('not_watching', 'Plex playback is not confirmed'));
    const since = memory.unsureSince ?? now;
    const decision = unsureDecision(
      'plex_unsure',
      since,
      now,
      film,
      'Plex cannot be read',
      memory.watched,
      viewing,
    );
    return decision.mode === 'off'
      ? reset(decision)
      : { memory: { ...memory, unsureSince: since }, decision };
  }

  const films = plex.sessions.filter(isFilm);
  const byRecent = (a: PlexSession, b: PlexSession) =>
    b.stateChangedAt - a.stateChangedAt;
  const playing = films
    .filter((s) => s.state === 'playing' || s.state === 'buffering')
    .sort(byRecent);
  const paused = films.filter((s) => s.state === 'paused').sort(byRecent);
  const session = playing[0] ?? paused[0];

  if (!session) {
    if (memory.gone || !memory.watched)
      return reset(off('not_watching', 'No film of yours plays in the room'));
    // The film the room was following is no longer there.
    const stopped = plex.sessions.find(
      (s) =>
        s.sessionKey === memory.watched!.sessionKey && s.state === 'stopped',
    );
    const watched = stopped
      ? {
          ...memory.watched,
          state: 'paused' as const,
          viewOffsetMs: stopped.viewOffsetMs,
        }
      : memory.watched;
    const gone: Gone = {
      at: stopped ? Math.min(now, stopped.stateChangedAt) : now,
      kind: stopped?.stopReason === 'server_restart' ? 'restart' : 'ended',
      watched,
    };
    const decision = endedHold(gone, now, viewing, film);
    return decision.mode === 'off'
      ? reset(decision)
      : {
          memory: { watched: null, gone, unsureSince: null },
          decision,
        };
  }

  // A film begins only when you are known to be there; it carries on through
  // an unknown for a while, never indefinitely.
  let unsureSince: number | null = null;
  if (presence === 'unknown') {
    if (!memory.watched && !memory.gone)
      return reset(off('presence_unsure', 'Not known to be in the room'));
    unsureSince = memory.unsureSince ?? now;
    if (now - unsureSince >= film.unsureHoldMs)
      return reset(
        off('presence_unsure', 'Not known to be in the room for long enough'),
      );
  }

  const watched: Watched = {
    sessionKey: session.sessionKey,
    state: session.state === 'paused' ? 'paused' : 'playing',
    stateSince: session.stateChangedAt,
    mediaType: session.mediaType as 'movie' | 'episode',
    deviceKey: session.placement.deviceKey,
    computerDeviceId: session.placement.computerDeviceId,
    viewOffsetMs: session.viewOffsetMs,
    positionObservedAt: session.positionObservedAt,
    durationMs: session.durationMs,
  };
  const next: PlexFilmMemory = { watched, gone: null, unsureSince };
  const stateAgeMs = Math.max(0, now - session.stateChangedAt);

  if (watched.state === 'playing')
    return {
      memory: next,
      decision: {
        mode: 'watching',
        reason: presence === 'unknown' ? 'presence_unsure' : 'playing',
        evidence: `Plex ${watched.mediaType} plays on ${where(watched)}${
          presence === 'unknown'
            ? ' (not confirmed that you are in the room)'
            : ''
        }`,
        hold: null,
        computerDeviceId: watched.computerDeviceId,
        stateAgeMs,
      },
    };

  // Paused. A pause starts nothing: it only keeps a film the room was already
  // following (or the one that has just ended) for its wait.
  if (!memory.watched && !memory.gone)
    return reset(off('paused', 'A paused Plex film does not start the look'));
  const hold = pausedHold(watched, now, viewing);
  if (!hold || hold.remainingMs <= 0)
    return reset(off('paused', 'Plex has been paused long enough to let go'));
  return {
    memory: next,
    decision: {
      mode: 'holding',
      reason: 'paused',
      evidence: hold.evidence,
      hold,
      computerDeviceId: watched.computerDeviceId,
      stateAgeMs,
    },
  };
}
