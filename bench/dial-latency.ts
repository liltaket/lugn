/**
 * Offline dial-to-Hub latency benchmark.
 *
 * Runs the production LugnEngine, CapabilityRegistry, LugnDisplayServer and
 * RoomDialService against 2 loopback SSE Hub clients (running in a separate
 * worker thread so Hub receive timestamps are independent of Lugn's event loop)
 * with 7 lit lights reporting back on every dial turn. Never contacts real
 * devices, Home Assistant or Hubs.
 *
 *   npx tsc -p tsconfig.bench.json && node dist-bench/bench/dial-latency.js
 *   node dist-bench/bench/dial-latency.js --mode dedicated|events|both
 */
import { pbkdf2 } from 'node:crypto';
import { createServer } from 'node:net';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { RoomDialService } from '../src/application/room-dial.js';
import { systemClock } from '../src/core/clock.js';
import type {
  LightingAdapter,
  LightingCommand,
  LightingObservation,
} from '../src/adapters/simulated-lighting.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';

const TOKEN_BED = 'b'.repeat(32);
const TOKEN_DESK = 'd'.repeat(32);

function absNow(): number {
  return performance.timeOrigin + performance.now();
}

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('No free port');
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return addr.port;
}

function percentile(values: readonly number[], share: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * share)]!;
}

function fmtStats(values: readonly number[]): string {
  if (values.length === 0) return 'n=0';
  const p50 = percentile(values, 0.5);
  const p95 = percentile(values, 0.95);
  const max = percentile(values, 1);
  return `p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms (n=${values.length})`;
}

/**
 * Staggered lighting adapter: 7 lights answer each brightness command at
 * realistic, staggered latencies (20..170 ms) like lamp15, LB100, WLED,
 * HA/Tuya and Govee.
 */
class StaggeredLightingAdapter implements LightingAdapter {
  private readonly listeners = new Set<(obs: LightingObservation) => void>();
  private readonly delays: ReadonlyMap<string, number>;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(lights: readonly string[]) {
    const profile = [20, 35, 55, 80, 110, 140, 170, 45];
    this.delays = new Map(
      lights.map((id, i) => [id, profile[i % profile.length]!]),
    );
  }

  dispatch(command: LightingCommand): Promise<void> {
    const delay = this.delays.get(command.target) ?? 50;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      for (const listener of this.listeners)
        listener({
          target: command.target,
          values: { ...command.values },
          observedAt: Date.now(),
          commandId: command.id,
        });
    }, delay);
    this.timers.add(timer);
    return Promise.resolve();
  }

  subscribe(listener: (obs: LightingObservation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}

type HubClientStats = {
  id: string;
  wireBytes: number;
  snapshots: number;
  dialEvents: Array<{
    seq: number | null;
    percent: number | null;
    receivedAtAbs: number;
  }>;
};

/**
 * Runs both simulated Hub SSE clients inside an independent worker thread so
 * TCP receive & gunzip timestamps are never delayed by Lugn's main thread.
 */
const WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const { request } = require('node:http');
const { performance } = require('node:perf_hooks');
const { createGunzip } = require('node:zlib');

const absNow = () => performance.timeOrigin + performance.now();

const { port, hubs, gzip, useDialStream, snapshotCpuPauseMs } = workerData;
const sockets = [];
const stats = new Map();
let readyRemaining = hubs.length * (useDialStream ? 2 : 1);

function markReady() {
  readyRemaining -= 1;
  if (readyRemaining === 0) parentPort.postMessage({ type: 'ready' });
}

for (const hub of hubs) {
  const st = { id: hub.id, wireBytes: 0, snapshots: 0, dialEvents: [] };
  stats.set(hub.id, st);

  // Main state SSE stream (/display-api/events)
  const req = request(
    'http://127.0.0.1:' + port + '/k/' + hub.token + '/display-api/events',
    { headers: gzip ? { 'accept-encoding': 'gzip, deflate' } : { 'accept-encoding': 'identity' } },
    (res) => {
      sockets.push(res);
      res.on('data', (chunk) => { st.wireBytes += chunk.byteLength; });
      const dec = res.headers['content-encoding'] === 'gzip' ? res.pipe(createGunzip()) : res;
      const td = new TextDecoder();
      let buf = '';
      let gotFirst = false;
      let paused = false;
      const drain = () => {
        while (buf.includes('\\n\\n')) {
          const end = buf.indexOf('\\n\\n');
          const frame = buf.slice(0, end);
          buf = buf.slice(end + 2);
          const lines = frame.split('\\n');
          const evLine = lines.find((l) => l.startsWith('event: '));
          const dataLine = lines.find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const evName = evLine ? evLine.slice(7).trim() : 'message';
          if (evName === 'dial') {
            const parsed = JSON.parse(dataLine.slice(6));
            st.dialEvents.push({
              seq: typeof parsed.seq === 'number' ? parsed.seq : null,
              percent: parsed.percent ?? null,
              receivedAtAbs: absNow(),
            });
          } else {
            st.snapshots += 1;
            if (!gotFirst) {
              gotFirst = true;
              markReady();
            } else if (snapshotCpuPauseMs > 0 && !paused) {
              paused = true;
              dec.pause();
              setTimeout(() => {
                paused = false;
                dec.resume();
                drain();
              }, snapshotCpuPauseMs);
              return;
            }
          }
        }
      };
      dec.on('data', (chunk) => {
        buf += td.decode(chunk, { stream: true });
        if (!paused) drain();
      });
    },
  );
  req.on('error', () => {});
  req.end();

  if (useDialStream) {
    const dreq = request(
      'http://127.0.0.1:' + port + '/k/' + hub.token + '/display-api/dial-events',
      { headers: { 'accept-encoding': 'gzip, deflate' } },
      (res) => {
        sockets.push(res);
        res.on('data', (chunk) => { st.wireBytes += chunk.byteLength; });
        const td = new TextDecoder();
        let buf = '';
        let opened = false;
        res.on('data', (chunk) => {
          buf += td.decode(chunk, { stream: true });
          while (buf.includes('\\n\\n')) {
            const end = buf.indexOf('\\n\\n');
            const frame = buf.slice(0, end);
            buf = buf.slice(end + 2);
            if (!opened) {
              opened = true;
              markReady();
            }
            const lines = frame.split('\\n');
            const evLine = lines.find((l) => l.startsWith('event: '));
            const dataLine = lines.find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            if ((evLine ? evLine.slice(7).trim() : '') === 'dial') {
              const parsed = JSON.parse(dataLine.slice(6));
              st.dialEvents.push({
                seq: typeof parsed.seq === 'number' ? parsed.seq : null,
                percent: parsed.percent ?? null,
                receivedAtAbs: absNow(),
              });
            }
          }
        });
      },
    );
    dreq.on('error', () => {});
    dreq.end();
  }
}

parentPort.on('message', (msg) => {
  if (msg === 'reset') {
    for (const st of stats.values()) {
      st.wireBytes = 0;
      st.snapshots = 0;
      st.dialEvents = [];
    }
    parentPort.postMessage({ type: 'reset-ok' });
  } else if (msg === 'collect') {
    parentPort.postMessage({ type: 'stats', stats: [...stats.values()] });
  } else if (msg === 'close') {
    for (const s of sockets) s.destroy();
    process.exit(0);
  }
});
`;

async function startHubWorker(options: {
  port: number;
  gzip: boolean;
  useDialStream: boolean;
  snapshotCpuPauseMs: number;
}) {
  const worker = new Worker(WORKER_SCRIPT, {
    eval: true,
    workerData: {
      port: options.port,
      hubs: [
        { id: 'bed', token: TOKEN_BED },
        { id: 'desk', token: TOKEN_DESK },
      ],
      gzip: options.gzip,
      useDialStream: options.useDialStream,
      snapshotCpuPauseMs: options.snapshotCpuPauseMs,
    },
  });
  await new Promise<void>((resolve, reject) => {
    worker.once('error', reject);
    worker.on('message', (msg: { type: string }) => {
      if (msg.type === 'ready') resolve();
    });
  });
  const reset = () =>
    new Promise<void>((resolve) => {
      const onMsg = (msg: { type: string }) => {
        if (msg.type === 'reset-ok') {
          worker.off('message', onMsg);
          resolve();
        }
      };
      worker.on('message', onMsg);
      worker.postMessage('reset');
    });
  const collect = () =>
    new Promise<HubClientStats[]>((resolve) => {
      const onMsg = (msg: { type: string; stats?: HubClientStats[] }) => {
        if (msg.type === 'stats' && msg.stats) {
          worker.off('message', onMsg);
          resolve(msg.stats);
        }
      };
      worker.on('message', onMsg);
      worker.postMessage('collect');
    });
  const close = async () => {
    worker.postMessage('close');
    await worker.terminate();
  };
  return { reset, collect, close };
}

type ScenarioOptions = {
  name: string;
  clicks: number;
  clickIntervalMs: number;
  litCount: number;
  gzip: boolean;
  useDialStream: boolean;
  sceneCount: number;
  libuvBusyWorkers: number;
  hubSnapshotPauseMs: number;
  piPublishBurnMs: number;
};

function burnCpu(ms: number): void {
  if (ms <= 0) return;
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // busy spin
  }
}

async function runScenario(opts: ScenarioOptions): Promise<void> {
  const lights = [
    'lighting.ceiling',
    'lighting.desk',
    'lighting.bed',
    'lighting.govee_strip_2',
    'lighting.govee_table',
    'lighting.wled_cct',
    'lighting.cleverio_bar',
    'lighting.yeelight_monitor_front',
  ];
  const adapter = new StaggeredLightingAdapter(lights);
  const scenes = [
    {
      id: 'scene.all_off',
      name: 'Helt släckt',
      lighting: Object.fromEntries(
        lights.map((id) => [id, { power: false, brightness: 0 }]),
      ),
    },
    {
      id: 'scene.dynamic',
      name: 'Dynamisk',
      lighting: Object.fromEntries(
        lights.map((id, index) => [
          id,
          index < opts.litCount
            ? { power: true, brightness: 30, colorTemperature: 2700 }
            : { power: false, brightness: 0 },
        ]),
      ),
    },
    ...Array.from({ length: opts.sceneCount }, (_, i) => ({
      id: `scene.custom_${i}`,
      name: `Scene ${i} warm living evening`,
      lighting: Object.fromEntries(
        lights.map((id, j) => [
          id,
          {
            power: true,
            brightness: ((i * 7 + j * 11) % 90) + 10,
            colorTemperature: 2700 + i * 100,
          },
        ]),
      ),
    })),
  ];

  const engine = new LugnEngine(systemClock, {
    adapter,
    deviceIds: lights,
    scenes,
  });
  await engine.activateScene('scene.dynamic', { type: 'user', id: 'bench' });
  await new Promise((r) => setTimeout(r, 220));

  const unsubBurn =
    opts.piPublishBurnMs > 0
      ? engine.stream.subscribe(() => burnCpu(opts.piPublishBurnMs))
      : undefined;

  const port = await freePort();
  const displayServer = new LugnDisplayServer({
    host: '127.0.0.1',
    port,
    hubs: [
      { id: 'bed', role: 'bed', token: TOKEN_BED, castHost: '127.0.0.1' },
      { id: 'desk', role: 'desk', token: TOKEN_DESK, castHost: '127.0.0.1' },
    ],
    capabilities: new CapabilityRegistry(engine),
    scenes: [...engine.scenes.values()],
    scenesProvider: () => [...engine.scenes.values()],
    stateProvider: () => engine.state,
    stateStream: engine.stream,
  });
  await displayServer.start();

  const stateResp = await fetch(
    `http://127.0.0.1:${port}/k/${TOKEN_BED}/display-api/state`,
  );
  const rawSnapshotBytes = (await stateResp.text()).length;

  const hubWorker = await startHubWorker({
    port,
    gzip: opts.gzip,
    useDialStream: opts.useDialStream,
    snapshotCpuPauseMs: opts.hubSnapshotPauseMs,
  });
  await hubWorker.reset();

  let stopLibuv = false;
  const startLibuvWorker = () => {
    if (stopLibuv) return;
    pbkdf2('bench', 'salt', 80_000, 32, 'sha256', () => {
      if (!stopLibuv) setImmediate(startLibuvWorker);
    });
  };
  for (let i = 0; i < opts.libuvBusyWorkers; i += 1) startLibuvWorker();

  const decidedMs: number[] = [];
  const writtenMs: number[] = [];
  const clickSentAbs: number[] = [];
  const clickExpectedPercent: Array<number | null> = [];
  let heldEvents = 0;
  let totalHeldStreams = 0;

  const dial = new RoomDialService({
    clock: systemClock,
    config: {
      // A plain turn sets the brightness of every lit light (the load case).
      layout: 'lights',
      volumeStep: 2,
      doublePressMs: 300,
      brightnessStep: 5,
      sceneDetentsPerStep: 2,
      pressScene: 'scene.dynamic',
      longPressScene: 'scene.dynamic',
    },
    capabilities: new CapabilityRegistry(engine),
    lighting: () => engine.state.lighting,
    scenes: () => [...engine.scenes.values()],
    show: (view, cause, shown) => {
      const arrivedAt = cause?.arrivedAt ?? performance.now();
      decidedMs.push(performance.now() - arrivedAt);
      if (view.kind === 'brightness') clickExpectedPercent.push(view.percent);
      displayServer.showDial(view, ({ held }) => {
        writtenMs.push(performance.now() - arrivedAt);
        if (held > 0) {
          heldEvents += 1;
          totalHeldStreams += held;
        }
        shown?.();
      });
    },
  });

  for (let i = 0; i < opts.clicks; i += 1) {
    const arrivedAt = performance.now();
    clickSentAbs.push(absNow());
    const gesture = Math.floor(i / 10) % 2 === 0 ? 'right' : 'left';
    dial.handle({ gesture, step: 1, arrivedAt });
    await new Promise((r) => setTimeout(r, opts.clickIntervalMs));
  }

  await new Promise((r) => setTimeout(r, 350));
  stopLibuv = true;

  const clients = await hubWorker.collect();
  const wireMs: number[] = [];
  let allFinalCorrect = true;
  let duplicates = 0;
  const expectedFinal = clickExpectedPercent.at(-1);
  for (const c of clients) {
    if (c.dialEvents.at(-1)?.percent !== expectedFinal) allFinalCorrect = false;
    const seen = new Set<number>();
    for (const ev of c.dialEvents) {
      if (ev.seq !== null) {
        if (seen.has(ev.seq)) duplicates += 1;
        seen.add(ev.seq);
      }
    }
    if (c.dialEvents.length === clickSentAbs.length) {
      for (let i = 0; i < clickSentAbs.length; i += 1) {
        wireMs.push(c.dialEvents[i]!.receivedAtAbs - clickSentAbs[i]!);
      }
    }
  }

  const totalSnapshots = clients.reduce((s, c) => s + c.snapshots, 0);
  const totalWireKB = clients.reduce((s, c) => s + c.wireBytes, 0) / 1024;

  console.log(`\n=== ${opts.name} ===`);
  console.log(
    `  snapshot=${rawSnapshotBytes} B | clicks=${opts.clicks} | hubEvents=[${clients.map((c) => c.dialEvents.length).join(',')}] | finalOk=${allFinalCorrect} | dupes=${duplicates}`,
  );
  console.log(
    `  snapshotsSent=${totalSnapshots} (${clients.map((c) => c.snapshots).join('+')}) | wire=${totalWireKB.toFixed(1)} KB | heldEvents=${heldEvents} (streams=${totalHeldStreams})`,
  );
  console.log(`  decided:  ${fmtStats(decidedMs)}`);
  console.log(`  written:  ${fmtStats(writtenMs)}`);
  console.log(
    `  hubWire:  ${wireMs.length > 0 ? fmtStats(wireMs) : `coalesced/held (delivered ${clients.map((c) => c.dialEvents.length).join('/')}/${opts.clicks})`}`,
  );

  dial.dispose();
  await hubWorker.close();
  unsubBurn?.();
  adapter.dispose();
  await displayServer.stop();
  engine.dispose();
}

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'dedicated' },
  },
});

const modes =
  values.mode === 'both'
    ? [false, true]
    : values.mode === 'events'
      ? [false]
      : [true];

for (const useDialStream of modes) {
  const tag = useDialStream ? 'dial-events' : 'events-fallback';
  const scenarios: ScenarioOptions[] = [
    {
      name: `[${tag}] 1. idle-turn (0 lit lights, gzip, 23 KB snapshot)`,
      clicks: 20,
      clickIntervalMs: 80,
      litCount: 0,
      gzip: true,
      useDialStream,
      sceneCount: 30,
      libuvBusyWorkers: 0,
      hubSnapshotPauseMs: 0,
      piPublishBurnMs: 0,
    },
    {
      name: `[${tag}] 2. 7-lights-turn (gzip, 23 KB snapshot, desktop CPU)`,
      clicks: 25,
      clickIntervalMs: 80,
      litCount: 7,
      gzip: true,
      useDialStream,
      sceneCount: 30,
      libuvBusyWorkers: 0,
      hubSnapshotPauseMs: 0,
      piPublishBurnMs: 0,
    },
    {
      name: `[${tag}] 3. 7-lights-turn + libuv contention (4 busy workers)`,
      clicks: 25,
      clickIntervalMs: 80,
      litCount: 7,
      gzip: true,
      useDialStream,
      sceneCount: 30,
      libuvBusyWorkers: 4,
      hubSnapshotPauseMs: 0,
      piPublishBurnMs: 0,
    },
    {
      name: `[${tag}] 4. 7-lights-turn + weak Hub (20 ms pause per snapshot)`,
      clicks: 25,
      clickIntervalMs: 80,
      litCount: 7,
      gzip: true,
      useDialStream,
      sceneCount: 30,
      libuvBusyWorkers: 0,
      hubSnapshotPauseMs: 20,
      piPublishBurnMs: 0,
    },
    {
      name: `[${tag}] 5. 7-lights-turn + Pi publish burn (12 ms/pub) + libuv (4 workers)`,
      clicks: 25,
      clickIntervalMs: 80,
      litCount: 7,
      gzip: true,
      useDialStream,
      sceneCount: 30,
      libuvBusyWorkers: 4,
      hubSnapshotPauseMs: 20,
      piPublishBurnMs: 12,
    },
  ];
  for (const scenario of scenarios) await runScenario(scenario);
}
