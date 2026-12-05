/**
 * Compares two presence sensors that watch the same room, to answer: how often
 * do they agree, which one lights first, and which one lets go first, wrongly.
 * Pure: it only reads a list of what each sensor reported.
 */

export const PRESENCE_SOURCES = ['stl27', 'shelly'] as const;
export type PresenceSourceId = (typeof PRESENCE_SOURCES)[number];
export type ComparedState = 'occupied' | 'confirmed_empty' | 'unknown';

/** One report from one sensor, as written to the comparison log. */
export type PresenceReport = {
  /** Epoch milliseconds, local clock. */
  t: number;
  source: PresenceSourceId;
  state: ComparedState;
  count: number | null;
};

/** Differences shorter than this are the two sensors reacting together. */
export const SIMULTANEOUS_MS = 2000;

/**
 * A stretch where both sensors report and disagree.
 * - `on` / `off`: the leader was the first to say occupied / empty.
 * - `followed`: the other sensor then agreed (the leader was right, `lagMs`
 *   later for the other); `reverted`: the leader took it back first, so its
 *   report stood alone and was probably false; `lost`: a sensor dropped out.
 */
export type DisagreementEpisode = {
  startedAt: number;
  endedAt: number | null;
  leader: PresenceSourceId;
  kind: 'on' | 'off';
  outcome: 'followed' | 'reverted' | 'lost' | 'open' | 'simultaneous';
  durationMs: number;
};

export type LeaderStats = {
  /** Said occupied first and the other sensor followed. */
  onFirst: number;
  /** Said empty first and the other sensor followed. */
  offFirst: number;
  /** Said occupied alone, then took it back: a false light. */
  falseOn: number;
  /** Said empty alone, then took it back: a false release. */
  falseOff: number;
  /** Median seconds the other sensor needed to follow, per kind. */
  medianOnLagSeconds: number | null;
  medianOffLagSeconds: number | null;
  /** Episodes still going now, by kind. */
  openOn: number;
  openOff: number;
};

export type PresenceComparison = {
  from: number | null;
  to: number;
  /** Time both sensors had a reading, and the share of it they agreed. */
  bothKnownSeconds: number;
  agreementPercent: number | null;
  bothOccupiedSeconds: number;
  bothEmptySeconds: number;
  onlyStl27OccupiedSeconds: number;
  onlyShellyOccupiedSeconds: number;
  simultaneous: number;
  stl27: LeaderStats;
  shelly: LeaderStats;
  recentEpisodes: DisagreementEpisode[];
};

type Current = Record<PresenceSourceId, ComparedState>;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value / 100) / 10;
}

/** Everything reported between `from` and `to`, oldest first. */
export function comparePresence(
  reports: readonly PresenceReport[],
  to: number,
  options: { recent?: number } = {},
): PresenceComparison {
  const sorted = [...reports].sort((a, b) => a.t - b.t);
  const current: Current = { stl27: 'unknown', shelly: 'unknown' };
  let cursor: number | null = null;
  let bothKnownMs = 0;
  let agreeMs = 0;
  let bothOccupiedMs = 0;
  let bothEmptyMs = 0;
  let onlyStl27Ms = 0;
  let onlyShellyMs = 0;
  let open: DisagreementEpisode | undefined;
  const episodes: DisagreementEpisode[] = [];

  const accrue = (until: number): void => {
    if (cursor === null) return;
    const span = Math.max(0, until - cursor);
    const { stl27, shelly } = current;
    if (stl27 === 'unknown' || shelly === 'unknown') return;
    bothKnownMs += span;
    if (stl27 === shelly) {
      agreeMs += span;
      if (stl27 === 'occupied') bothOccupiedMs += span;
      else bothEmptyMs += span;
    } else if (stl27 === 'occupied') onlyStl27Ms += span;
    else onlyShellyMs += span;
  };

  const close = (at: number, outcome: DisagreementEpisode['outcome']): void => {
    if (!open) return;
    const finished: DisagreementEpisode = {
      ...open,
      endedAt: at,
      durationMs: at - open.startedAt,
      outcome:
        at - open.startedAt < SIMULTANEOUS_MS && outcome === 'followed'
          ? 'simultaneous'
          : outcome,
    };
    episodes.push(finished);
    open = undefined;
  };

  for (const report of sorted) {
    accrue(report.t);
    cursor = report.t;
    current[report.source] = report.state;
    const known = current.stl27 !== 'unknown' && current.shelly !== 'unknown';
    const disagree = known && current.stl27 !== current.shelly;
    if (open) {
      if (!known) close(report.t, 'lost');
      else if (!disagree)
        close(
          report.t,
          report.source === open.leader ? 'reverted' : 'followed',
        );
    }
    if (!open && disagree)
      open = {
        startedAt: report.t,
        endedAt: null,
        leader: report.source,
        kind: report.state === 'occupied' ? 'on' : 'off',
        outcome: 'open',
        durationMs: 0,
      };
  }
  accrue(to);
  if (open) {
    const ongoing = open as DisagreementEpisode;
    episodes.push({
      ...ongoing,
      durationMs: Math.max(0, to - ongoing.startedAt),
    });
  }

  const stats = (leader: PresenceSourceId): LeaderStats => {
    const own = episodes.filter((episode) => episode.leader === leader);
    const lags = (kind: 'on' | 'off') =>
      own
        .filter((e) => e.kind === kind && e.outcome === 'followed')
        .map((e) => e.durationMs);
    const count = (
      kind: 'on' | 'off',
      outcome: DisagreementEpisode['outcome'],
    ) => own.filter((e) => e.kind === kind && e.outcome === outcome).length;
    return {
      onFirst: count('on', 'followed'),
      offFirst: count('off', 'followed'),
      falseOn: count('on', 'reverted'),
      falseOff: count('off', 'reverted'),
      medianOnLagSeconds: median(lags('on')),
      medianOffLagSeconds: median(lags('off')),
      openOn: count('on', 'open'),
      openOff: count('off', 'open'),
    };
  };

  const seconds = (ms: number) => Math.round(ms / 1000);
  return {
    from: sorted[0]?.t ?? null,
    to,
    bothKnownSeconds: seconds(bothKnownMs),
    agreementPercent:
      bothKnownMs > 0 ? Math.round((agreeMs / bothKnownMs) * 1000) / 10 : null,
    bothOccupiedSeconds: seconds(bothOccupiedMs),
    bothEmptySeconds: seconds(bothEmptyMs),
    onlyStl27OccupiedSeconds: seconds(onlyStl27Ms),
    onlyShellyOccupiedSeconds: seconds(onlyShellyMs),
    simultaneous: episodes.filter((e) => e.outcome === 'simultaneous').length,
    stl27: stats('stl27'),
    shelly: stats('shelly'),
    recentEpisodes: episodes.slice(-(options.recent ?? 30)),
  };
}
