import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GoveePresetLightingAdapter,
  GoveeSocketClient,
} from '../../src/adapters/govee-preset-lighting.js';
import {
  SimulatedLightingAdapter,
  type LightingCommand,
} from '../../src/adapters/simulated-lighting.js';
import {
  LugnEngine,
  type EngineOptions,
} from '../../src/application/lugn-engine.js';
import { FakeClock } from '../../src/core/clock.js';
import type {
  GoveeCapabilities,
  LightingScene,
} from '../../src/core/schemas.js';
import {
  startGoveeControlServer,
  type GoveeControlServerOptions,
} from '../../src/runtime/govee-control-server.js';
import { deferred } from './async.js';

const engines: LugnEngine[] = [];

/** Disposes every engine the helpers below built; use as `afterEach`. */
export function disposeGoveeEngines(): void {
  engines.splice(0).forEach((engine) => engine.dispose());
}

/** A Lugn engine over a simulated adapter that advertises Govee capabilities. */
export function simulatedGoveeEngine(
  capabilities: GoveeCapabilities,
  options: EngineOptions = {},
  clock = new FakeClock(1000),
) {
  const adapter = Object.assign(new SimulatedLightingAdapter(clock), {
    goveeCapabilities: structuredClone(capabilities),
  });
  const engine = new LugnEngine(clock, { adapter, ...options });
  engines.push(engine);
  return { clock, adapter, engine };
}

export async function presence(
  engine: LugnEngine,
  value: 'occupied' | 'confirmed_empty',
): Promise<void> {
  await engine.handlePresence({ type: 'presence.changed', presence: value });
}

/**
 * Holds the first dispatch that `match` selects until `blocked` resolves;
 * `entered` resolves once it is held.
 */
export function blockDispatch(
  adapter: SimulatedLightingAdapter,
  match: (command: LightingCommand) => boolean,
) {
  const blocked = deferred();
  const entered = deferred();
  let command: LightingCommand | undefined;
  const ordinary = adapter.dispatch.bind(adapter);
  adapter.dispatch = async (next) => {
    if (!command && match(next)) {
      command = next;
      entered.resolve();
      await blocked.promise;
    }
    await ordinary(next);
  };
  return {
    blocked,
    entered,
    get command() {
      return command;
    },
  };
}

/**
 * The engine -> real Unix socket client/server -> `apply` path, with the
 * runtime's ownership check. The adapter reads its capabilities through the
 * socket. Engines start occupied.
 */
export async function goveeSocketEngine(options: {
  capabilities: GoveeCapabilities;
  scenes: LightingScene[];
  apply: GoveeControlServerOptions['apply'];
  cleanups: Array<() => unknown>;
}) {
  const directory = await mkdtemp(join(tmpdir(), 'lugn-govee-socket-'));
  options.cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const clock = new FakeClock(1000);
  const ordinary = new SimulatedLightingAdapter(clock);
  const owner: { engine?: LugnEngine } = {};
  const server = await startGoveeControlServer({
    socketPath: join(directory, 'control.sock'),
    capabilities: () => options.capabilities,
    // As the runtime bridge: the current effect or static-reset generation of a lit, Lugn-owned target.
    owns: (id, controlId) => {
      const d = owner.engine?.state.lighting.devices[id];
      return (
        !!d &&
        !d.externalControl &&
        d.effectiveDesired.power === true &&
        (d.govee?.controlId === controlId ||
          (!d.govee && d.goveeStaticControlId === controlId))
      );
    },
    apply: options.apply,
  });
  options.cleanups.push(() => server.stop());
  const client = new GoveeSocketClient(server.socketPath);
  const adapter = new GoveePresetLightingAdapter(
    ordinary,
    client,
    await client.capabilities(),
  );
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: Object.keys(options.capabilities),
    scenes: options.scenes,
  });
  owner.engine = engine;
  options.cleanups.push(() => engine.dispose());
  await presence(engine, 'occupied');
  return { clock, ordinary, engine };
}
