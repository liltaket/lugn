import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeAssistantSocket } from '../src/adapters/home-assistant-websocket.js';
import type { LugnRuntimeDependencies } from '../src/runtime/main.js';
import { startRuntime } from '../src/runtime/main.js';
import { observation } from './support/context-fusion.js';

type Subscriber = ReturnType<
  NonNullable<LugnRuntimeDependencies['createMqttSubscriber']>
>;

const silentSocket = (): HomeAssistantSocket => ({
  addEventListener: () => undefined,
  send: () => undefined,
  close: () => undefined,
});

const broker = (): Subscriber => ({
  status: 'connected',
  publish: async () => undefined,
  subscribe: () => () => undefined,
  onStatus: (listener) => {
    listener('connected');
    return () => undefined;
  },
  start: () => undefined,
  stop: async () => undefined,
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

let directory: string | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

async function start(
  contextFusion: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
) {
  directory = await mkdtemp(join(tmpdir(), 'lugn-context-fusion-runtime-'));
  vi.stubEnv('LUGN_TEST_HA_TOKEN', 'test-ha-token');
  const path = join(directory, 'runtime.json');
  await writeFile(
    path,
    JSON.stringify({
      http: { host: '127.0.0.1', port: await freePort() },
      homeAssistant: {
        baseUrl: 'http://home-assistant.invalid:8123',
        tokenEnv: 'LUGN_TEST_HA_TOKEN',
        entities: { 'lighting.entry': 'light.entry' },
      },
      mqtt: {
        url: 'mqtt://mqtt.invalid:1883',
        computers: [{ deviceId: 'desktop' }, { deviceId: 'laptop' }],
      },
      scenes: [],
      ...(contextFusion ? { contextFusion } : {}),
      ...extra,
    }),
  );
  return startRuntime(path, {
    lightingIntentPath: join(directory, 'state.json'),
    createHomeAssistantSocket: silentSocket,
    createMqttSubscriber: broker,
    homeAssistantFetch: async () => Response.json([]),
  });
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const profiles = {
  desktop: { kind: 'desktop', mobility: 'fixed', placement: 'room' },
  laptop: { kind: 'laptop', mobility: 'portable', placement: 'room' },
};

describe('context fusion in the composed runtime', () => {
  it('creates nothing without contextFusion or with mode off', async () => {
    for (const contextFusion of [
      undefined,
      { mode: 'off', devices: profiles },
    ]) {
      const runtime = await start(contextFusion);
      const revision = runtime.engine.state.revision;
      runtime.engine.acceptComputerObservation(
        observation('desktop', { inputAgeMs: 100 }, Date.now()),
      );
      await flush();
      // Only the computer domain moved: state.context is untouched.
      expect(runtime.engine.state.revision).toBe(revision + 1);
      expect(runtime.engine.state.context).toEqual({
        mode: 'off',
        estimate: null,
      });
      await runtime.stop();
      if (directory) await rm(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });

  it('publishes context in shadow mode and stops with the runtime', async () => {
    const runtime = await start({ mode: 'shadow', devices: profiles });
    expect(runtime.engine.state.context.mode).toBe('shadow');
    runtime.engine.acceptComputerObservation(
      observation('desktop', { inputAgeMs: 100 }, Date.now()),
    );
    await flush();
    const estimate = runtime.engine.state.context.estimate!;
    expect(estimate.devices['desktop']?.state).toBe('active');
    await runtime.stop();
    const revision = runtime.engine.state.revision;
    runtime.engine.acceptComputerObservation(
      observation('laptop', { inputAgeMs: 100 }, Date.now()),
    );
    await flush();
    // The service is gone: the laptop's new reading is not fused.
    expect(
      runtime.engine.state.context.estimate?.devices['laptop']?.state,
    ).toBe('unavailable');
    expect(runtime.engine.state.revision).toBe(revision + 1);
  });

  it('leaves no timer behind after stop', async () => {
    vi.useFakeTimers();
    const runtime = await start(
      { mode: 'active', devices: profiles },
      { dynamicLighting: { targets: { 'lighting.entry': 'main' } } },
    );
    runtime.engine.acceptComputerObservation(
      observation('desktop', { inputAgeMs: 100 }, Date.now()),
    );
    await vi.advanceTimersByTimeAsync(500);
    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
