#!/usr/bin/env node
// Measures what Lugn ships and how long it takes, for the budgets in
// perf/budgets.json (docs/PERFORMANCE-BUDGETS.md).
//
//   node scripts/perf-measure.mjs node [--out file] [--skip-tests] [--skip-latency]
//   node scripts/perf-measure.mjs rust <crate-dir> [--out file]
//
// Both write one results file: { groups: [...], metrics: { id: { value, unit } } }.
// `perf-check.mjs` compares results with the budgets.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const metrics = {};
const groups = [];

function record(id, value, unit) {
  metrics[id] = { value: Math.round(value * 1000) / 1000, unit };
}

function run(command, args, options = {}) {
  const started = performance.now();
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    ...options,
  });
  const ms = performance.now() - started;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status ?? result.signal})`,
    );
  return { ms, stdout: result.stdout?.toString() ?? '' };
}

function files(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...files(path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

const sum = (list) => list.reduce((total, value) => total + value, 0);
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const gzipSize = (buffer) => gzipSync(buffer, { level: 9 }).length;

/** Sizes of a directory of browser assets: totals per kind, core files, one raw size per text file. */
function measureAssets(prefix, dir, coreFiles) {
  const kinds = { js: [], css: [], html: [] };
  const rest = [];
  const core = [];
  for (const path of files(dir)) {
    const name = relative(dir, path).split('\\').join('/');
    const buffer = readFileSync(path);
    const kind = name.split('.').pop();
    if (kind in kinds) {
      kinds[kind].push(buffer);
      record(`${prefix}.file.${name}.bytes`, buffer.length, 'bytes');
    } else rest.push(buffer);
    if (coreFiles.includes(name)) core.push(buffer);
  }
  let total = 0;
  let totalGzip = 0;
  for (const [kind, buffers] of Object.entries(kinds)) {
    const bytes = sum(buffers.map((b) => b.length));
    const gzip = sum(buffers.map(gzipSize));
    record(`${prefix}.${kind}.bytes`, bytes, 'bytes');
    record(`${prefix}.${kind}.gzip.bytes`, gzip, 'bytes');
    total += bytes;
    totalGzip += gzip;
  }
  record(`${prefix}.other.bytes`, sum(rest.map((b) => b.length)), 'bytes');
  record(
    `${prefix}.total.bytes`,
    total + sum(rest.map((b) => b.length)),
    'bytes',
  );
  record(`${prefix}.total.gzip.bytes`, totalGzip, 'bytes');
  record(`${prefix}.core.gzip.bytes`, sum(core.map(gzipSize)), 'bytes');
  record(
    `${prefix}.files.count`,
    sum(Object.values(kinds).map((b) => b.length)) + rest.length,
    'count',
  );
}

function measureServer() {
  const dist = join(root, 'dist');
  rmSync(dist, { recursive: true, force: true });
  const build = run('npm', ['run', 'build', '--silent']);
  record('server.build.ms', build.ms, 'ms');

  // dist/web is a copy of web/ (measured as `web`), so it is left out here.
  const areas = new Map();
  let distBytes = 0;
  let jsFiles = 0;
  for (const path of files(dist)) {
    const rel = relative(dist, path).split('\\').join('/');
    if (rel.startsWith('web/')) continue;
    const size = statSync(path).size;
    distBytes += size;
    if (!rel.endsWith('.js')) continue;
    jsFiles += 1;
    const area = rel.includes('/') ? rel.split('/')[0] : 'root';
    areas.set(area, (areas.get(area) ?? 0) + size);
  }
  for (const [area, bytes] of [...areas].sort())
    record(`server.js.${area}.bytes`, bytes, 'bytes');
  record('server.js.total.bytes', sum([...areas.values()]), 'bytes');
  record('server.js.files.count', jsFiles, 'count');
  record('server.dist.bytes', distBytes, 'bytes');

  const lock = JSON.parse(
    readFileSync(join(root, 'package-lock.json'), 'utf8'),
  );
  const production = Object.entries(lock.packages).filter(
    ([path, entry]) => path !== '' && !entry.dev,
  );
  record('server.deps.production.count', production.length, 'count');

  // Loading every module of the composition root, without starting the service.
  const times = [];
  const rss = [];
  const probe =
    'const t=process.hrtime.bigint();await import(process.env.LUGN_PERF_ENTRY);' +
    'console.log(JSON.stringify({ms:Number(process.hrtime.bigint()-t)/1e6,rss:process.memoryUsage().rss}))';
  const entry = join(dist, 'runtime/main.js');
  for (let i = 0; i < 6; i++) {
    // The entry goes in the environment: main.js starts the service when it is argv[1].
    const out = run(process.execPath, ['--input-type=module', '-e', probe], {
      env: { ...process.env, LUGN_PERF_ENTRY: entry },
      stdio: ['ignore', 'pipe', 'inherit'],
    }).stdout;
    if (i === 0) continue; // the first run warms the file cache
    const sample = JSON.parse(out.trim().split('\n').pop());
    times.push(sample.ms);
    rss.push(sample.rss);
  }
  record('server.startup.import.ms', median(times), 'ms');
  record('server.startup.rss.bytes', median(rss), 'bytes');
}

function measureExtension() {
  const out = mkdtempSync(join(tmpdir(), 'lugn-extension-'));
  const buildDir = join(root, 'agents/browser-extension/build');
  const hadBuildDir = existsSync(buildDir);
  try {
    const build = run(
      process.execPath,
      ['agents/browser-extension/scripts/build.mjs', out],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    record('extension.build.ms', build.ms, 'ms');
    const xpi = readdirSync(out).find((name) => name.endsWith('.xpi'));
    record('extension.xpi.bytes', statSync(join(out, xpi)).size, 'bytes');
    const scripts = files(join(out, 'unpacked')).filter((p) =>
      p.endsWith('.js'),
    );
    record(
      'extension.js.bytes',
      sum(scripts.map((p) => statSync(p).size)),
      'bytes',
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
    if (!hadBuildDir) rmSync(buildDir, { recursive: true, force: true });
  }
}

/**
 * Wall time of the whole unit-test suite. This is not the test gate: when a test
 * fails the time means nothing, so it is left out with a warning.
 */
function measureTests() {
  try {
    record(
      'tests.vitest.ms',
      run('npx', ['vitest', 'run', '--reporter=dot']).ms,
      'ms',
    );
    return true;
  } catch (error) {
    console.log(
      `::warning title=Performance budgets::tests.vitest.ms not measured: ${error.message}`,
    );
    return false;
  }
}

/** Lighting simulator: Lugn's own decision and send time per event (docs/optimization). */
function measureLatency() {
  run('npx', ['tsc', '-p', 'tsconfig.bench.json']);
  const out = mkdtempSync(join(tmpdir(), 'lugn-bench-'));
  const file = join(out, 'lighting.json');
  try {
    run(
      process.execPath,
      [
        'dist-bench/bench/lighting-latency.js',
        '--label',
        'perf-budget',
        '--set',
        'all',
        '--episodes',
        '20',
        '--cpu-scale',
        '12',
        '--out',
        file,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    const all = JSON.parse(readFileSync(file, 'utf8')).summary.segments.all;
    for (const [segment, name] of [
      ['eventToDecisionMs', 'eventToDecision'],
      ['decisionToFirstSentMs', 'decisionToFirstSent'],
    ])
      for (const quantile of ['p50', 'p95'])
        record(
          `latency.lighting.${name}.${quantile}.ms`,
          all[segment][quantile],
          'ms',
        );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function measureNode(options) {
  measureServer();
  measureAssets('web', join(root, 'web'), [
    'index.html',
    'app.js',
    'styles.css',
  ]);
  measureAssets('hub', join(root, 'src/ui'), [
    'display.html',
    'display.css',
    'display.js',
  ]);
  measureExtension();
  groups.push('server', 'web', 'hub', 'extension');
  if (!options.skipTests && measureTests()) groups.push('tests');
  if (!options.skipLatency) {
    measureLatency();
    groups.push('latency');
  }
}

function measureRust(dir) {
  const cwd = resolve(root, dir);
  const meta = JSON.parse(
    run('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
      cwd,
      stdio: ['ignore', 'pipe', 'inherit'],
    }).stdout,
  );
  const crate = meta.packages[0];
  const prefix = `rust.${crate.name}`;
  const build = run('cargo', ['build', '--release', '--locked'], { cwd });
  record(`${prefix}.build.ms`, build.ms, 'ms');
  // A binary that needs a cargo feature is not part of the default build.
  const built = (t) =>
    t.kind.includes('bin') && (t['required-features'] ?? []).length === 0;
  for (const target of crate.targets.filter(built))
    record(
      `${prefix}.${target.name}.bytes`,
      statSync(join(meta.target_directory, 'release', target.name)).size,
      'bytes',
    );
  const lock = readFileSync(join(cwd, 'Cargo.lock'), 'utf8');
  record(
    `${prefix}.lock.packages.count`,
    lock.split('[[package]]').length - 1,
    'count',
  );
  groups.push(prefix);
}

const [mode, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const outIndex = rest.indexOf('--out');
const outFile = outIndex >= 0 ? rest[outIndex + 1] : undefined;
const positional = rest.filter(
  (a, i) => !a.startsWith('--') && (outIndex < 0 || i !== outIndex + 1),
);

if (mode === 'node')
  measureNode({
    skipTests: flags.has('--skip-tests'),
    skipLatency: flags.has('--skip-latency'),
  });
else if (mode === 'rust' && positional[0]) measureRust(positional[0]);
else {
  console.error(
    'Usage: perf-measure.mjs node [--out file] [--skip-tests] [--skip-latency]\n' +
      '       perf-measure.mjs rust <crate-dir> [--out file]',
  );
  process.exit(2);
}

const results = { groups, metrics };
if (outFile) {
  mkdirSync(dirname(resolve(outFile)), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`Measured ${Object.keys(metrics).length} metrics -> ${outFile}`);
} else console.log(JSON.stringify(results, null, 2));
