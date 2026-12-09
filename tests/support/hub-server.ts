import { afterEach } from 'vitest';
import { CapabilityRegistry } from '../../src/application/capabilities.js';
import type { LugnEngine } from '../../src/application/lugn-engine.js';
import {
  LugnDisplayServer,
  type LugnDisplayServerOptions,
} from '../../src/runtime/display-server.js';
import { freePort } from './net.js';

/** The Bed Hub's secret path token, the default Hub of `startDisplayServer`. */
export const bedToken = 'a'.repeat(32);

/**
 * Work to undo after each test, newest first. Importing this module
 * registers the `afterEach` that runs it.
 */
export const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * A started display server on a free local port over this engine, with one
 * Bed Hub unless `options` say otherwise. The server stops and the engine
 * is disposed after the test.
 */
export async function startDisplayServer(
  engine: LugnEngine,
  options: Partial<LugnDisplayServerOptions> = {},
) {
  const port = await freePort();
  const server = new LugnDisplayServer({
    host: '127.0.0.1',
    port,
    hubs: [{ id: 'bed', role: 'bed', token: bedToken, castHost: '127.0.0.1' }],
    capabilities: new CapabilityRegistry(engine),
    scenes: [...engine.scenes.values()],
    stateProvider: () => engine.state,
    ...options,
  });
  await server.start();
  cleanups.push(async () => {
    await server.stop();
    engine.dispose();
  });
  const origin = `http://127.0.0.1:${port}`;
  return { server, port, origin, base: `${origin}/k/${bedToken}/display-api` };
}
