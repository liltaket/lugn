import type {
  CheckpointState,
  EventMeasurement,
  SimulationResult,
} from './simulation.js';

export type Percentiles = {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
};

/** Nearest-rank percentiles; NaN when there are no samples. */
export function percentiles(values: readonly number[]): Percentiles {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const rank = (p: number): number =>
    sorted.length === 0
      ? Number.NaN
      : sorted[
          Math.min(
            sorted.length - 1,
            Math.max(0, Math.ceil(p * sorted.length) - 1),
          )
        ]!;
  return {
    n: sorted.length,
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99),
    max: sorted.at(-1) ?? Number.NaN,
  };
}

export const segments = [
  'ingressQueueMs',
  'eventToDecisionMs',
  'decisionToFirstSentMs',
  'decisionToLastSentMs',
  'eventToLastSentMs',
  'eventToFirstPhysicalMs',
  'eventToLastPhysicalMs',
] as const satisfies ReadonlyArray<keyof EventMeasurement>;

export type Summary = {
  label: string;
  runs: Array<{
    workload: string;
    profile: string;
    seed: number;
    cpuScale: number;
  }>;
  /** kind -> segment -> percentiles. "all" pools every fast-path event. */
  segments: Record<string, Record<string, Percentiles>>;
  commandSent: Percentiles;
  commandPhysical: Percentiles;
  totals: SimulationResult['totals'] & { events: number; episodes: number };
};

export function summarize(
  label: string,
  results: readonly SimulationResult[],
): Summary {
  const events = results.flatMap((result) => result.events);
  const kinds = ['all', ...new Set(events.map((event) => event.kind))].sort();
  const bySegment: Summary['segments'] = {};
  for (const kind of kinds) {
    const selected =
      kind === 'all' ? events : events.filter((event) => event.kind === kind);
    bySegment[kind] = Object.fromEntries(
      segments.map((segment) => [
        segment,
        percentiles(
          selected
            .map((event) => event[segment])
            .filter((value): value is number => value !== undefined),
        ),
      ]),
    );
  }
  const totals = results.reduce(
    (sum, result) => {
      for (const key of Object.keys(result.totals) as Array<
        keyof SimulationResult['totals']
      >)
        sum[key] += result.totals[key];
      return sum;
    },
    {
      serviceCalls: 0,
      entityCommands: 0,
      noopEntityCommands: 0,
      restCalls: 0,
      websocketCalls: 0,
      wledRequests: 0,
      failedCalls: 0,
      unhandledRejections: 0,
    },
  );
  return {
    label,
    runs: results.map(({ workload, profile, seed, cpuScale }) => ({
      workload,
      profile,
      seed,
      cpuScale,
    })),
    segments: bySegment,
    commandSent: percentiles(results.flatMap((result) => result.commandSentMs)),
    commandPhysical: percentiles(
      results.flatMap((result) => result.commandPhysicalMs),
    ),
    totals: {
      ...totals,
      events: events.length,
      episodes: results.reduce(
        (sum, result) => sum + result.checkpoints.length,
        0,
      ),
    },
  };
}

/**
 * Parses a checkpoint light value. Older result files omit the color part, so
 * `color` is undefined for them.
 */
function parseLightValue(value: string): {
  state: string;
  brightness?: string | undefined;
  colorMode?: string | undefined;
  color?: string | undefined;
} {
  const parts = value.split(':');
  const state = parts[0] ?? '';
  if (state !== 'on') return { state };
  return { state, brightness: parts[1], colorMode: parts[2], color: parts[3] };
}

/**
 * Compares two checkpoints. The actual light color is only compared when both
 * sides have it; older result files predate that field and must not count as
 * differences.
 */
export function checkpointsEqual(
  a: CheckpointState,
  b: CheckpointState,
): boolean {
  if (a.episode !== b.episode || a.label !== b.label) return false;
  if (a.presence !== b.presence || a.scene !== b.scene) return false;
  if (JSON.stringify(a.overrides) !== JSON.stringify(b.overrides)) return false;
  const keys = new Set([...Object.keys(a.lights), ...Object.keys(b.lights)]);
  for (const key of keys) {
    const left = parseLightValue(a.lights[key] ?? '');
    const right = parseLightValue(b.lights[key] ?? '');
    if (left.state !== right.state) return false;
    if (left.brightness !== right.brightness) return false;
    if (left.colorMode !== right.colorMode) return false;
    if (
      left.color !== undefined &&
      right.color !== undefined &&
      left.color !== right.color
    )
      return false;
  }
  return true;
}

const runKey = (run: SimulationResult): string =>
  `${run.workload} (profile ${run.profile}, seed ${run.seed}, cpu-scale ${run.cpuScale})`;

/**
 * Why two result sets cannot be compared checkpoint by checkpoint: a run in one
 * set has no run with the same workload, profile, seed and CPU scale in the
 * other, or the matching runs cover different episodes. Empty when comparable.
 */
export function incompatibilities(
  baseline: readonly SimulationResult[],
  candidate: readonly SimulationResult[],
): string[] {
  const problems: string[] = [];
  const find = (
    runs: readonly SimulationResult[],
    run: SimulationResult,
  ): SimulationResult | undefined =>
    runs.find((entry) => runKey(entry) === runKey(run));
  for (const base of baseline)
    if (!find(candidate, base))
      problems.push(`run missing from candidate: ${runKey(base)}`);
  for (const other of candidate) {
    const base = find(baseline, other);
    if (!base) {
      problems.push(`run missing from baseline: ${runKey(other)}`);
      continue;
    }
    const baseEpisodes = new Set(base.checkpoints.map((c) => c.episode));
    const otherEpisodes = new Set(other.checkpoints.map((c) => c.episode));
    for (const episode of baseEpisodes)
      if (!otherEpisodes.has(episode))
        problems.push(
          `checkpoint missing from candidate: ${runKey(other)} episode ${episode}`,
        );
    for (const episode of otherEpisodes)
      if (!baseEpisodes.has(episode))
        problems.push(
          `checkpoint missing from baseline: ${runKey(other)} episode ${episode}`,
        );
  }
  return problems;
}

/**
 * Checkpoints whose settled light/presence state differs between runs. Throws
 * when the result sets are not comparable (see `incompatibilities`) instead of
 * silently comparing only the overlap.
 */
export function checkpointDifferences(
  baseline: readonly SimulationResult[],
  candidate: readonly SimulationResult[],
): Array<{
  workload: string;
  profile: string;
  episode: number;
  label: string;
  baseline: unknown;
  candidate: unknown;
}> {
  const problems = incompatibilities(baseline, candidate);
  if (problems.length > 0)
    throw new Error(
      `Result files are not comparable:\n- ${problems.join('\n- ')}`,
    );
  const differences = [];
  for (const base of baseline) {
    const other = candidate.find((result) => runKey(result) === runKey(base));
    if (!other) continue;
    for (const checkpoint of base.checkpoints) {
      const match = other.checkpoints.find(
        (entry) => entry.episode === checkpoint.episode,
      );
      if (match === undefined || !checkpointsEqual(checkpoint, match))
        differences.push({
          workload: base.workload,
          profile: base.profile,
          episode: checkpoint.episode,
          label: checkpoint.label,
          baseline: checkpoint,
          candidate: match,
        });
    }
  }
  return differences;
}

const format = (value: number): string =>
  Number.isNaN(value)
    ? '–'
    : value >= 100
      ? value.toFixed(0)
      : value.toFixed(1);

export function formatSummaryTable(
  summary: Summary,
  kinds = Object.keys(summary.segments),
): string {
  const lines = [
    `| kind | segment | n | P50 ms | P95 ms | P99 ms |`,
    `| --- | --- | ---: | ---: | ---: | ---: |`,
  ];
  for (const kind of kinds)
    for (const segment of segments) {
      const value = summary.segments[kind]?.[segment];
      if (!value || value.n === 0) continue;
      lines.push(
        `| ${kind} | ${segment} | ${value.n} | ${format(value.p50)} | ${format(value.p95)} | ${format(value.p99)} |`,
      );
    }
  return lines.join('\n');
}
