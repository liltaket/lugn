import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { CameraDashboardService } from '../../src/application/camera-dashboard.js';
import { CapabilityRegistry } from '../../src/application/capabilities.js';
import { LugnEngine } from '../../src/application/lugn-engine.js';
import {
  createCameraSettings,
  type CameraDashboardConfig,
} from '../../src/core/cameras.js';
import { FakeClock } from '../../src/core/clock.js';
import { CameraMediaProvider } from '../../src/runtime/camera-media.js';
import { CameraSettingsStore } from '../../src/runtime/camera-settings-store.js';
import {
  LugnHttpServer,
  type LugnHttpServerOptions,
} from '../../src/runtime/http-server.js';
import { freePort } from './net.js';

type Cleanups = Array<() => unknown>;

/** Lugn's operator HTTP server on a free loopback port, with a fresh engine. */
export async function startHttpServer(
  cleanups: Cleanups,
  options: Partial<LugnHttpServerOptions> = {},
  clock = new FakeClock(),
) {
  const port = await freePort();
  const engine = new LugnEngine(clock);
  const server = new LugnHttpServer({
    host: '127.0.0.1',
    port,
    engine,
    capabilities: new CapabilityRegistry(engine),
    integrations: () => ({}),
    ...options,
  });
  await server.start();
  cleanups.push(async () => {
    await server.stop();
    engine.dispose();
  });
  return { engine, server, port, base: `http://127.0.0.1:${port}` };
}

/** Signs in to the operator panel; returns the session cookie and CSRF token. */
export async function signIn(base: string, token: string) {
  const login = await fetch(`${base}/ui/api/session`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (login.status !== 200) throw new Error(`sign-in: ${login.status}`);
  const { csrfToken } = (await login.json()) as { csrfToken: string };
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  return { cookie, csrf: csrfToken };
}

export type CameraSettingsOverride = Partial<
  ReturnType<typeof createCameraSettings>
>;

export const cameraJpeg = new Uint8Array([255, 216, 255, 224, 0, 2, 255, 217]);
export const cameraImage = () =>
  new Response(cameraJpeg, { headers: { 'content-type': 'image/jpeg' } });

/**
 * A connected camera service with every camera idle and previews on, and a
 * media provider reading from `upstream` at http://ha.test.
 */
export async function cameraStack(
  cleanups: Cleanups,
  config: CameraDashboardConfig,
  options: {
    upstream?: typeof fetch;
    settings?: CameraSettingsOverride;
    clock?: FakeClock;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'camera-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const clock = options.clock ?? new FakeClock(100_000);
  const store = new CameraSettingsStore(join(directory, 'cameras.json'), {
    ...createCameraSettings(config),
    enabled: true,
    ...options.settings,
  });
  await store.load();
  const service = new CameraDashboardService(config, store, clock);
  cleanups.push(() => service.dispose());
  service.setConnected(true);
  service.seedStates(
    config.cameras.map((c) => ({ entity_id: c.entityId, state: 'idle' })),
  );
  const upstream = vi.fn<typeof fetch>(
    options.upstream ?? (async () => cameraImage()),
  );
  const media = new CameraMediaProvider(
    service,
    config,
    'http://ha.test',
    'private-ha-token',
    upstream,
    clock,
  );
  cleanups.push(() => media.dispose());
  return { clock, store, service, media, upstream };
}
