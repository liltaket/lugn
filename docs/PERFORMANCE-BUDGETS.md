# Performance budgets

CI measures what Lugn ships (bytes) and how long it takes (ms), and fails when a
number goes over its limit in [`perf/budgets.json`](../perf/budgets.json). The
point is to notice growth in the pull request that causes it, while it is cheap
to fix, and to have numbers to optimise against.

The workflow is
[`performance-budgets.yml`](../.github/workflows/performance-budgets.yml). It
runs on pull requests and on `main`, and writes a table to the job summary.
Everything is cold and uncached on purpose, so a time means the same thing each
run.

## What is measured

| Prefix               | Measures                                                                                                                       | Kind   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------ |
| `server.*`           | `tsc` build time, compiled JS bytes per area (`core`, `application`, `adapters`, `runtime`), `dist/` size, production packages | exact  |
| `server.startup.*`   | time and RSS to load every module of `runtime/main.js` (median of five runs, service not started)                              | timing |
| `web.*`              | operator panel (`web/`): raw and gzip bytes per kind, per-file raw bytes, `web.core.gzip` (index.html, app.js, styles.css)     | exact  |
| `hub.*`              | Nest Hub display (`src/ui/`): same split, `hub.core.gzip` is display.html, display.css and display.js                          | exact  |
| `extension.*`        | browser extension build time, `.xpi` and JavaScript bytes                                                                      | exact  |
| `tests.vitest.ms`    | wall time of the whole vitest suite (it must pass)                                                                             | timing |
| `latency.lighting.*` | lighting simulator ([`bench/`](../bench/README.md)): Lugn's own time from event to decision and to first send, p50 and p95     | timing |
| `rust.<crate>.*`     | release binary bytes per binary, cold release build time, number of packages in `Cargo.lock`                                   | mixed  |

Rust crates: `lugn-linux-agent` (with `lugn-browser-host`), `lugn-hub-pointer`,
`lugn-ambilight` and `lugn-photo-brain`. Locally, measure one with
`node scripts/perf-measure.mjs rust agents/linux/photo-brain`.

Sizes and counts are exact, so their limit is 10 % above the baseline. Times
vary between machines and runs, so a time limit has to be loose to catch real
regressions and not noise (`update --time-headroom`).

**The time budgets are provisional.** They were seeded from a loaded desktop at
8x, and `tests.vitest.ms` and the Rust `build.ms` metrics have no budget yet.
After the first run on `main`, download the `perf-*` artifacts and run
`update` on them (below) to replace them with numbers from a runner. A test
failure leaves `tests.vitest.ms` out with a warning: the job measures the suite,
it is not the test gate.

The latency numbers come from the simulator's
scaled CPU time (`--cpu-scale 12`, a Raspberry Pi 3) and exclude modelled
network and device delay; the end-to-end figures stay in the
[latency report](optimization/lighting-latency-report.md).

## When a budget fails

1. Open the job summary: it lists the metrics over or near their limit, with the
   change since the baseline.
2. Fix the regression if it is not intended. `server.js.<area>.bytes` and
   `web.file.<name>.bytes` point at the area or file.
3. If the growth is intended, raise the budget in the same pull request (below)
   and say why in the description. The diff of `perf/budgets.json` is the
   review.

## Working with budgets

```sh
npm run build && npm run perf:measure   # perf-results/node.json (use --skip-tests --skip-latency for a quick run)
npm run perf:check                      # compare with perf/budgets.json

# A deliberate change of limits:
node scripts/perf-check.mjs update perf-results/node.json            # re-baseline every measured metric (--time-headroom 2 = limit 3x)
node scripts/perf-check.mjs update perf-results/node.json --only-new # budgets for new files and metrics only
node scripts/perf-check.mjs update perf-results/node.json --prune    # drop metrics that no longer exist
```

`check` only requires metrics of the groups that were measured, so a run with
only the Rust results does not fail on the Node metrics. A metric without a
budget (a new file) is listed but does not fail; the totals still catch the
growth.

**Take baselines from CI, not from a laptop.** Sizes are the same everywhere,
but times on a fast desktop are far below those on a runner. After changing the
times or adding a crate, download the `perf-*` artifacts of a `main` run and
run `update` on them.
