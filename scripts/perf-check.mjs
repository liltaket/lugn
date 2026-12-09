#!/usr/bin/env node
// Compares measurements from perf-measure.mjs with perf/budgets.json.
//
//   node scripts/perf-check.mjs check  <results.json>... [--budgets file] [--summary file]
//   node scripts/perf-check.mjs update <results.json>... [--budgets file] [--only-new] [--prune]
//                                     [--time-headroom 2] [--exclude <regex>]
//
// `check` exits 1 when a metric is over its limit, or when a budgeted metric of
// a measured group is missing. `update` writes new baselines and limits; the
// result is a reviewed change to perf/budgets.json (docs/PERFORMANCE-BUDGETS.md).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Sizes and counts are exact, so their limits sit close above the baseline.
// Times vary between machines and runs: a limit of 3x only catches real regressions.
const HEADROOM = { bytes: 0.1, count: 0.1, ms: 2 };
// Limits are 10 % above the baseline for sizes, so "near" must be close to the limit itself.
const WARN_AT = 0.97;

const [mode, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const option = (name) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const valueIndexes = new Set(
  ['--budgets', '--summary', '--time-headroom', '--exclude']
    .map((n) => rest.indexOf(n) + 1)
    .filter((i) => i > 0),
);
const timeHeadroom = Number(option('--time-headroom') ?? HEADROOM.ms);
const exclude = option('--exclude')
  ? new RegExp(option('--exclude'))
  : undefined;
const resultFiles = rest.filter(
  (a, i) => !a.startsWith('--') && !valueIndexes.has(i),
);
const budgetsPath = resolve(
  option('--budgets') ?? join(root, 'perf/budgets.json'),
);

if (!['check', 'update'].includes(mode) || resultFiles.length === 0) {
  console.error(
    'Usage: perf-check.mjs check|update <results.json>... [--budgets file] [--summary file] [--only-new] [--prune] [--time-headroom n] [--exclude regex]',
  );
  process.exit(2);
}

const budgets = JSON.parse(readFileSync(budgetsPath, 'utf8'));
const measured = {};
const groups = new Set();
for (const file of resultFiles) {
  const result = JSON.parse(readFileSync(file, 'utf8'));
  for (const group of result.groups) groups.add(group);
  Object.assign(measured, result.metrics);
}
const inMeasuredGroup = (id) => [...groups].some((g) => id.startsWith(`${g}.`));

function format(value, unit) {
  if (unit === 'bytes') {
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)} MiB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
    return `${Math.round(value)} B`;
  }
  if (unit === 'ms')
    return value >= 1000
      ? `${(value / 1000).toFixed(1)} s`
      : `${value.toFixed(value < 10 ? 2 : 0)} ms`;
  return String(Math.round(value));
}

function delta(value, baseline) {
  if (baseline === undefined || baseline === 0) return '';
  const change = ((value - baseline) / baseline) * 100;
  return `${change >= 0 ? '+' : ''}${change.toFixed(1)} %`;
}

if (mode === 'update') {
  const roundUp = (x) => {
    const digits = Math.pow(10, Math.max(0, Math.floor(Math.log10(x)) - 2));
    return Math.ceil(x / digits) * digits;
  };
  let changed = 0;
  for (const [id, { value, unit }] of Object.entries(measured)) {
    if (flags.has('--only-new') && budgets.metrics[id]) continue;
    if (exclude?.test(id)) continue;
    const limit = roundUp(
      Math.max(
        value * (1 + (unit === 'ms' ? timeHeadroom : HEADROOM[unit])),
        unit === 'count' ? value + 1 : 0,
      ),
    );
    budgets.metrics[id] = { unit, baseline: value, limit };
    changed += 1;
  }
  if (flags.has('--prune'))
    for (const id of Object.keys(budgets.metrics))
      if (inMeasuredGroup(id) && !measured[id]) {
        delete budgets.metrics[id];
        changed += 1;
      }
  budgets.metrics = Object.fromEntries(
    Object.entries(budgets.metrics).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(budgetsPath, `${JSON.stringify(budgets, null, 2)}\n`);
  console.log(`Updated ${changed} budget(s) in ${budgetsPath}`);
  process.exit(0);
}

const rows = [];
const failures = [];
for (const [id, budget] of Object.entries(budgets.metrics)) {
  const current = measured[id];
  if (!current) {
    if (inMeasuredGroup(id))
      failures.push(
        `${id}: budgeted but not measured (removed? run update --prune)`,
      );
    continue;
  }
  const used = current.value / budget.limit;
  const status = used > 1 ? 'over' : used >= WARN_AT ? 'near' : 'ok';
  rows.push({
    id,
    unit: budget.unit,
    value: current.value,
    baseline: budget.baseline,
    limit: budget.limit,
    used,
    status,
  });
  if (status === 'over')
    failures.push(
      `${id}: ${format(current.value, budget.unit)} is over its limit of ${format(budget.limit, budget.unit)}`,
    );
}
const unbudgeted = Object.keys(measured).filter((id) => !budgets.metrics[id]);

const line = (r) =>
  `| ${r.status === 'over' ? '❌' : r.status === 'near' ? '⚠️' : '✅'} | \`${r.id}\` | ${format(r.value, r.unit)} | ${r.baseline === undefined ? '' : format(r.baseline, r.unit)} | ${delta(r.value, r.baseline)} | ${format(r.limit, r.unit)} | ${(r.used * 100).toFixed(0)} % |`;
const header =
  '| | Metric | Now | Baseline | Change | Limit | Used |\n|---|---|---:|---:|---:|---:|---:|';
const attention = rows
  .filter((r) => r.status !== 'ok')
  .sort((a, b) => b.used - a.used);
// Sizes and counts are exact, so any change against the baseline is real. Times are noise.
const changed = rows
  .filter(
    (r) =>
      r.status === 'ok' &&
      r.unit !== 'ms' &&
      r.baseline !== undefined &&
      Math.abs(r.value - r.baseline) / Math.max(r.baseline, 1) >= 0.01,
  )
  .sort(
    (a, b) =>
      Math.abs(b.value / b.baseline - 1) - Math.abs(a.value / a.baseline - 1),
  );
const markdown = [
  `## Performance budgets: ${failures.length === 0 ? 'within limits' : `${failures.length} problem(s)`}`,
  '',
  `${rows.length} metrics checked, ${attention.length} at or over ${Math.round(WARN_AT * 100)} % of the limit, ${changed.length} sizes or counts changed by 1 % or more since the baseline.`,
  '',
  ...(failures.length
    ? ['**Problems**', '', ...failures.map((f) => `- ${f}`), '']
    : []),
  ...(attention.length
    ? ['**Close to or over the limit**', '', header, ...attention.map(line), '']
    : []),
  ...(changed.length
    ? ['**Changed since the baseline**', '', header, ...changed.map(line), '']
    : []),
  ...(unbudgeted.length
    ? [
        `**No budget yet** (${unbudgeted.length}): ${unbudgeted.map((id) => `\`${id}\``).join(', ')}. Add them with \`node scripts/perf-check.mjs update <results> --only-new\`.`,
        '',
      ]
    : []),
  '<details><summary>All metrics</summary>',
  '',
  header,
  ...rows.sort((a, b) => a.id.localeCompare(b.id)).map(line),
  '',
  '</details>',
  '',
].join('\n');

const summaryFile = option('--summary') ?? process.env.GITHUB_STEP_SUMMARY;
if (summaryFile) appendFileSync(summaryFile, `${markdown}\n`);
console.log(markdown);
for (const failure of failures)
  console.log(`::error title=Performance budget::${failure}`);
process.exit(failures.length ? 1 : 0);
