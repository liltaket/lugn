import { describe, expect, it } from 'vitest';
import { DynamicViewingConfigSchema } from '../src/core/dynamic-context.js';
import {
  deskInputAgeMs,
  DESK_USE_GAP_MS,
  emptyPlexFilmMemory,
  filmPresence,
  PlexFilmConfigSchema,
  stepPlexFilm,
  type FilmPresence,
  type PlexFilmMemory,
} from '../src/core/plex-film.js';
import type { PlexObservation } from '../src/core/plex.js';
import {
  estimate,
  live,
  MINUTE,
  SECOND,
  session,
  stale,
  unreachable,
} from './support/plex-film.js';

const film = PlexFilmConfigSchema.parse({ enabled: true });
const viewing = DynamicViewingConfigSchema.parse({});

/** Feeds a simulated timeline through the pure decision, one look at a time. */
function run(viewingConfig = viewing) {
  let memory: PlexFilmMemory = emptyPlexFilmMemory();
  let now = 1_000_000;
  let recheckInMs: number | null = null;
  const look = (
    plex: PlexObservation,
    presence: FilmPresence = 'in_room',
    deskInputAgeMs?: number | null,
  ) => {
    const step = stepPlexFilm(
      memory,
      {
        now,
        plex,
        presence,
        ...(deskInputAgeMs === undefined ? {} : { deskInputAgeMs }),
      },
      film,
      viewingConfig,
    );
    memory = step.memory;
    recheckInMs = step.recheckInMs;
    return step.decision;
  };
  return {
    look,
    recheck: () => recheckInMs,
    at: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    /** A session whose state changed `agoMs` ago. */
    s: (over: Parameters<typeof session>[0] = {}, agoMs = 0) =>
      session({ at: now - agoMs, ...over }),
  };
}

describe('filmPresence', () => {
  it('maps the fused level, and treats no estimate as unknown, never away', () => {
    expect(filmPresence(estimate('present'))).toBe('in_room');
    expect(filmPresence(estimate('likely'))).toBe('in_room');
    expect(filmPresence(estimate('unknown'))).toBe('unknown');
    expect(filmPresence(estimate('unlikely'))).toBe('away');
    expect(filmPresence(estimate('absent'))).toBe('away');
    expect(filmPresence(null)).toBe('unknown');
  });
});

describe('what counts as a film', () => {
  it('starts with your own movie or episode on a player in the room', () => {
    for (const mediaType of ['movie', 'episode'] as const) {
      const t = run();
      const decision = t.look(live(t.s({ mediaType })));
      expect(decision).toMatchObject({ mode: 'watching', reason: 'playing' });
      expect(decision.evidence).toContain('living-room-tv');
    }
  });

  it('treats buffering and seeking as still watching', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(30 * SECOND);
    expect(t.look(live(t.s({ state: 'buffering' }))).mode).toBe('watching');
    t.advance(5 * SECOND);
    expect(t.look(live(t.s({ viewOffsetMs: 50 * MINUTE }))).mode).toBe(
      'watching',
    );
  });

  it.each([
    ['another user', { attribution: 'other' as const }],
    ['an unknown user', { attribution: 'unknown' as const }],
    [
      'a player in another room',
      {
        placement: {
          deviceKey: 'bedroom-tv',
          location: 'elsewhere' as const,
          computerDeviceId: null,
        },
      },
    ],
    [
      'a player of unknown placement',
      {
        placement: {
          deviceKey: null,
          location: 'unknown' as const,
          computerDeviceId: null,
        },
      },
    ],
    ['music', { mediaType: 'track' as const }],
    ['a trailer or clip', { mediaType: 'clip' as const }],
    ['other media', { mediaType: 'other' as const }],
  ])('ignores %s', (_name, over) => {
    const t = run();
    expect(t.look(live(t.s(over)))).toMatchObject({
      mode: 'off',
      reason: 'not_watching',
    });
  });

  it('prefers your film in the room over somebody else’s playing at the same time', () => {
    const t = run();
    const decision = t.look(
      live(
        t.s({ sessionKey: 'a', attribution: 'other' }),
        t.s({ sessionKey: 'b' }),
      ),
    );
    expect(decision.mode).toBe('watching');
  });

  it('never starts when you are not known to be in the room', () => {
    const t = run();
    expect(t.look(live(t.s()), 'unknown')).toMatchObject({
      mode: 'off',
      reason: 'presence_unsure',
    });
    expect(t.look(live(t.s()), 'away')).toMatchObject({
      mode: 'off',
      reason: 'left_room',
    });
  });

  it('never starts from Plex that cannot be read', () => {
    for (const plex of [unreachable(), stale()]) {
      const t = run();
      expect(t.look(plex).mode).toBe('off');
    }
  });

  it('a paused film does not start the look', () => {
    const t = run();
    expect(t.look(live(t.s({ state: 'paused' }, MINUTE))).mode).toBe('off');
  });
});

describe('pausing', () => {
  it('holds the look for a 3 minute pause and lets go after 20 minutes', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(10 * MINUTE);
    const pausedAt = t.at();
    const sessionPaused = () =>
      session({ state: 'paused', at: pausedAt, stateChangedAt: pausedAt });
    expect(t.look(live(sessionPaused())).mode).toBe('holding');
    t.advance(3 * MINUTE);
    const three = t.look(live(sessionPaused()));
    expect(three).toMatchObject({ mode: 'holding', reason: 'paused' });
    expect(three.hold).toMatchObject({
      reason: 'paused',
      remainingMs: viewing.pausedHoldMs - 3 * MINUTE,
    });
    expect(three.evidence).toBe('Plex paused 3 min ago');
    t.advance(17 * MINUTE);
    expect(t.look(live(sessionPaused()))).toMatchObject({
      mode: 'off',
      reason: 'paused',
    });
    // Still paused later: nothing brings the look back until it plays again.
    t.advance(MINUTE);
    expect(t.look(live(sessionPaused())).mode).toBe('off');
    expect(
      t.look(live(session({ at: t.at(), stateChangedAt: t.at() }))).mode,
    ).toBe('watching');
  });

  it('resuming ends the hold at once', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(MINUTE);
    t.look(live(t.s({ state: 'paused' })));
    t.advance(5 * MINUTE);
    expect(t.look(live(t.s())).mode).toBe('watching');
  });

  it('follows the configured pause time', () => {
    const t = run(DynamicViewingConfigSchema.parse({ pausedHoldMs: 60_000 }));
    t.look(live(t.s()));
    t.look(live(t.s({ state: 'paused' })));
    t.advance(2 * MINUTE);
    expect(t.look(live(t.s({ state: 'paused' }, 2 * MINUTE))).mode).toBe('off');
  });

  it('holds nothing when the viewing context is switched off', () => {
    const t = run(DynamicViewingConfigSchema.parse({ enabled: false }));
    t.look(live(t.s()));
    expect(t.look(live(t.s({ state: 'paused' }))).mode).toBe('off');
  });
});

describe('the end of playback', () => {
  it('keeps the look for a stop before the credits only briefly', () => {
    const t = run();
    t.look(live(t.s({ viewOffsetMs: 30 * MINUTE })));
    t.advance(MINUTE);
    const stopped = t.look(live());
    expect(stopped).toMatchObject({ mode: 'holding', reason: 'stopped' });
    expect(stopped.hold!.remainingMs).toBe(film.stoppedHoldMs);
    t.advance(film.stoppedHoldMs - SECOND);
    expect(t.look(live()).mode).toBe('holding');
    t.advance(2 * SECOND);
    expect(t.look(live())).toMatchObject({ mode: 'off', reason: 'stopped' });
  });

  it('keeps the look for the credits of an episode while the next may start', () => {
    const t = run();
    t.look(
      live(
        t.s({
          mediaType: 'episode',
          durationMs: 45 * MINUTE,
          viewOffsetMs: 44 * MINUTE,
        }),
      ),
    );
    t.advance(30 * SECOND);
    const ended = t.look(live());
    expect(ended).toMatchObject({ mode: 'holding', reason: 'ended' });
    expect(ended.hold!.remainingMs).toBe(viewing.endedHoldMs);
    t.advance(viewing.endedHoldMs + SECOND);
    expect(t.look(live())).toMatchObject({ mode: 'off', reason: 'ended' });
  });

  it('extrapolates the position of a film that played on without further reports', () => {
    const t = run();
    // Reported at 20 min, played on for 25 minutes without another event.
    t.look(
      live(
        t.s({
          mediaType: 'episode',
          durationMs: 45 * MINUTE,
          viewOffsetMs: 20 * MINUTE,
        }),
      ),
    );
    t.advance(25 * MINUTE - 10 * SECOND);
    const ended = t.look(live());
    expect(ended.reason).toBe('ended');
  });

  it('does not flicker between two episodes', () => {
    const t = run();
    const episode = (key: string, offset: number) =>
      t.s({
        sessionKey: key,
        mediaType: 'episode',
        durationMs: 45 * MINUTE,
        viewOffsetMs: offset,
      });
    expect(t.look(live(episode('1', 44 * MINUTE))).mode).toBe('watching');
    t.advance(20 * SECOND);
    // Plex shows the finished episode as stopped for a moment.
    const stoppedEntry = {
      ...episode('1', 45 * MINUTE),
      state: 'stopped' as const,
      stopReason: 'ended' as const,
      stateChangedAt: t.at(),
    };
    const modes = [t.look(live(stoppedEntry)).mode];
    t.advance(5 * SECOND);
    modes.push(t.look(live()).mode);
    t.advance(8 * SECOND);
    modes.push(t.look(live(episode('2', 0))).mode);
    expect(modes).toEqual(['holding', 'holding', 'watching']);
  });

  it('keeps no look for a film that was never started in this run', () => {
    const t = run();
    expect(t.look(live())).toMatchObject({
      mode: 'off',
      reason: 'not_watching',
    });
  });
});

describe('when something is unknown', () => {
  it('holds for a while when Plex cannot be read, then lets go', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(MINUTE);
    const first = t.look(unreachable());
    expect(first).toMatchObject({
      mode: 'holding',
      reason: 'plex_unsure',
      hold: { reason: 'source_unsure', remainingMs: film.unsureHoldMs },
    });
    t.advance(4 * MINUTE);
    expect(t.look(stale()).mode).toBe('holding');
    t.advance(MINUTE + SECOND);
    expect(t.look(unreachable())).toMatchObject({
      mode: 'off',
      reason: 'plex_unsure',
    });
  });

  it('goes straight back to watching when Plex returns with the film playing', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(MINUTE);
    t.look(unreachable());
    t.advance(2 * MINUTE);
    expect(t.look(live(t.s({}, 3 * MINUTE))).mode).toBe('watching');
    // The unknown clock starts again for the next outage.
    t.advance(MINUTE);
    expect(t.look(unreachable()).hold!.remainingMs).toBe(film.unsureHoldMs);
  });

  it('keeps a pause that was already running through an outage', () => {
    const t = run();
    t.look(live(t.s()));
    t.look(live(t.s({ state: 'paused' })));
    t.advance(2 * MINUTE);
    const decision = t.look(unreachable());
    expect(decision.hold!.remainingMs).toBe(viewing.pausedHoldMs - 2 * MINUTE);
  });

  it('does not take an unknown for an end', () => {
    const t = run();
    t.look(live(t.s({ viewOffsetMs: 10 * MINUTE })));
    t.advance(MINUTE);
    expect(t.look(unreachable()).reason).toBe('plex_unsure');
    // A server restart reported by Plex is the same, not "stopped".
    const r = run();
    r.look(live(r.s()));
    r.advance(10 * SECOND);
    const restart = r.look(
      live({
        ...r.s(),
        state: 'stopped',
        stopReason: 'server_restart',
        stateChangedAt: r.at(),
      }),
    );
    expect(restart).toMatchObject({ mode: 'holding', reason: 'plex_restart' });
  });

  it('carries on through an unknown presence for a while, then lets go', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(MINUTE);
    expect(t.look(live(t.s({}, MINUTE)), 'unknown')).toMatchObject({
      mode: 'watching',
      reason: 'presence_unsure',
    });
    t.advance(film.unsureHoldMs + SECOND);
    expect(t.look(live(t.s({}, 6 * MINUTE)), 'unknown')).toMatchObject({
      mode: 'off',
      reason: 'presence_unsure',
    });
  });

  it('lets go at once when you are known to have left', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(MINUTE);
    expect(t.look(live(t.s({}, MINUTE)), 'away')).toMatchObject({
      mode: 'off',
      reason: 'left_room',
    });
    // Back in the room with the film still playing: it starts again.
    expect(t.look(live(t.s({}, MINUTE)), 'in_room').mode).toBe('watching');
  });
});

describe('a pause while presence is unknown', () => {
  it('keeps the longer pause wait when the unknown outlasts the unsure wait', () => {
    const t = run();
    t.look(live(t.s()));
    t.advance(10 * MINUTE);
    const pausedAt = t.at();
    const paused = () =>
      session({ state: 'paused', at: pausedAt, stateChangedAt: pausedAt });
    expect(t.look(live(paused()), 'in_room').mode).toBe('holding');
    // Presence turns unknown right away; five minutes later the unsure wait is
    // over, but ten minutes of the pause wait remain.
    expect(t.look(live(paused()), 'unknown').mode).toBe('holding');
    t.advance(film.unsureHoldMs);
    const later = t.look(live(paused()), 'unknown');
    expect(later).toMatchObject({ mode: 'holding', reason: 'paused' });
    expect(later.hold!.remainingMs).toBe(
      viewing.pausedHoldMs - film.unsureHoldMs,
    );
    // The pause wait runs out as it would with presence known.
    t.advance(viewing.pausedHoldMs - film.unsureHoldMs - SECOND);
    expect(t.look(live(paused()), 'unknown').mode).toBe('holding');
    t.advance(2 * SECOND);
    expect(t.look(live(paused()), 'unknown').mode).toBe('off');
  });

  it('lets go after the unsure wait when the film plays on', () => {
    const t = run();
    t.look(live(t.s()));
    t.look(live(t.s()), 'unknown');
    t.advance(film.unsureHoldMs);
    expect(t.look(live(t.s({}, film.unsureHoldMs)), 'unknown')).toMatchObject({
      mode: 'off',
      reason: 'presence_unsure',
    });
  });
});

describe('deskInputAgeMs', () => {
  const base = { locked: false, idle: null, idleForMs: null };
  it('prefers the agent’s own input age over the idle flag', () => {
    expect(deskInputAgeMs({ ...base, idle: false, inputAgeMs: 90_000 })).toBe(
      90_000,
    );
  });
  it('reads a locked computer as not in use', () => {
    expect(deskInputAgeMs({ ...base, locked: true, idle: false })).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
  it('falls back to the idle flag: busy now, or still for as long as seen idle', () => {
    expect(deskInputAgeMs({ ...base, idle: false })).toBe(0);
    expect(deskInputAgeMs({ ...base, idle: true, idleForMs: 70_000 })).toBe(
      70_000,
    );
    expect(deskInputAgeMs({ ...base, idle: true })).toBe(0);
  });
  it('is unknown when nothing says, or there is no computer', () => {
    expect(deskInputAgeMs(base)).toBeNull();
    expect(deskInputAgeMs(null)).toBeNull();
    expect(deskInputAgeMs(undefined)).toBeNull();
  });
});

describe('the desk wins during active use', () => {
  const settle = film.deskSettleMs;
  const release = film.deskReleaseMs;

  it('defaults to 60 s to settle and 90 s to release, and keeps them above the use gap', () => {
    expect(settle).toBe(60_000);
    expect(release).toBe(90_000);
    expect(() => PlexFilmConfigSchema.parse({ deskSettleMs: 5_000 })).toThrow();
    expect(() =>
      PlexFilmConfigSchema.parse({ deskReleaseMs: 5_000 }),
    ).toThrow();
    expect(DESK_USE_GAP_MS).toBeLessThanOrEqual(15_000);
  });

  it('does not start a film while the computer is in use, and says when to look again', () => {
    const t = run();
    const decision = t.look(live(t.s()), 'in_room', 5 * SECOND);
    expect(decision).toMatchObject({ mode: 'off', reason: 'desk_in_use' });
    expect(t.recheck()).toBe(settle - 5 * SECOND);
    t.advance(30 * SECOND);
    expect(
      t.look(live(t.s({}, 30 * SECOND)), 'in_room', 35 * SECOND),
    ).toMatchObject({ mode: 'off', reason: 'desk_in_use' });
    expect(t.recheck()).toBe(settle - 35 * SECOND);
  });

  it('starts once the computer has been still for the settle time', () => {
    const t = run();
    t.look(live(t.s()), 'in_room', 0);
    t.advance(settle - SECOND);
    expect(
      t.look(live(t.s({}, settle - SECOND)), 'in_room', settle - SECOND).mode,
    ).toBe('off');
    t.advance(SECOND);
    expect(t.look(live(t.s({}, settle)), 'in_room', settle)).toMatchObject({
      mode: 'watching',
      reason: 'playing',
    });
    expect(t.recheck()).toBeNull();
  });

  it.each([
    ['unknown input age', null],
    ['no input age given', undefined],
    ['a locked computer', Number.POSITIVE_INFINITY],
  ])('does not hold a film back for %s', (_name, age) => {
    const t = run();
    expect(t.look(live(t.s()), 'in_room', age).mode).toBe('watching');
  });

  it('survives a brief touch while the film is on', () => {
    const t = run();
    t.look(live(t.s()), 'in_room', 10 * MINUTE);
    t.advance(MINUTE);
    // A quick adjustment, then still again.
    expect(t.look(live(t.s({}, MINUTE)), 'in_room', 2 * SECOND).mode).toBe(
      'watching',
    );
    expect(t.recheck()).toBe(release);
    t.advance(20 * SECOND);
    expect(
      t.look(live(t.s({}, 80 * SECOND)), 'in_room', 20 * SECOND).mode,
    ).toBe('watching');
    // A later touch starts a new stretch: the first one is not added to it.
    t.advance(60 * SECOND);
    t.look(live(t.s({}, 140 * SECOND)), 'in_room', 3 * SECOND);
    t.advance(60 * SECOND);
    expect(
      t.look(live(t.s({}, 200 * SECOND)), 'in_room', 3 * SECOND).mode,
    ).toBe('watching');
  });

  it('is left to the desk only after sustained use, and returns after the settle time', () => {
    const t = run();
    t.look(live(t.s()), 'in_room', 10 * MINUTE);
    t.advance(MINUTE);
    t.look(live(t.s({}, MINUTE)), 'in_room', 0);
    for (let i = 0; i < 2; i++) {
      t.advance(30 * SECOND);
      expect(t.look(live(t.s({}, MINUTE)), 'in_room', 0).mode).toBe('watching');
    }
    t.advance(30 * SECOND);
    expect(t.look(live(t.s({}, MINUTE)), 'in_room', 0)).toMatchObject({
      mode: 'off',
      reason: 'desk_in_use',
    });
    // Still in use: the film does not come back. Then still for 60 s: it does.
    t.advance(30 * SECOND);
    expect(t.look(live(t.s({}, MINUTE)), 'in_room', 0).mode).toBe('off');
    t.advance(settle);
    expect(t.look(live(t.s({}, MINUTE)), 'in_room', settle).mode).toBe(
      'watching',
    );
  });

  it('counts only continuous use: a gap of more than the use gap starts a new stretch', () => {
    const t = run();
    t.look(live(t.s()), 'in_room', 10 * MINUTE);
    for (let i = 0; i < 5; i++) {
      t.advance(40 * SECOND);
      t.look(live(t.s({}, MINUTE)), 'in_room', 0);
      t.advance(40 * SECOND);
      expect(t.look(live(t.s({}, MINUTE)), 'in_room', 40 * SECOND).mode).toBe(
        'watching',
      );
    }
  });

  it('releases a paused film that is being held, and an ended one, to the desk', () => {
    const t = run();
    t.look(live(t.s()), 'in_room', 10 * MINUTE);
    t.advance(MINUTE);
    const pausedAt = t.at();
    const paused = () =>
      session({ state: 'paused', at: pausedAt, stateChangedAt: pausedAt });
    expect(t.look(live(paused()), 'in_room', 10 * MINUTE).mode).toBe('holding');
    t.advance(10 * SECOND);
    expect(t.look(live(paused()), 'in_room', 0).mode).toBe('holding');
    t.advance(release);
    expect(t.look(live(paused()), 'in_room', 0)).toMatchObject({
      mode: 'off',
      reason: 'desk_in_use',
    });
  });

  it('ignores the desk when no film is involved', () => {
    const t = run();
    expect(t.look(live(), 'in_room', 0)).toMatchObject({
      mode: 'off',
      reason: 'not_watching',
    });
    expect(t.recheck()).toBeNull();
  });
});

describe('purity', () => {
  it('gives the same answer for the same input and does not change its input', () => {
    const t = run();
    const plex = live(t.s());
    const frozen = structuredClone(plex);
    const a = t.look(plex);
    const b = t.look(plex);
    expect(b).toEqual(a);
    expect(plex).toEqual(frozen);
  });

  it('keeps titles and names out of its evidence', () => {
    const t = run();
    const decision = t.look(
      live(
        t.s({ title: 'Secret Title', user: { id: '2', name: 'secret-user' } }),
      ),
    );
    expect(JSON.stringify(decision)).not.toMatch(/Secret|secret/);
  });
});
