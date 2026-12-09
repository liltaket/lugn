import { readFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LugnRuntimeDependencies } from '../src/runtime/main.js';
import { startRuntime } from '../src/runtime/main.js';
import { exitWhenLingering } from '../src/runtime/exit-when-lingering.js';
import {
  cleanupRuntimes,
  FakeHomeAssistantSocket,
  runtimeDirectory,
  testHomeAssistant,
  writeRuntimeConfig,
} from './support/runtime.js';

type Subscriber = ReturnType<
  NonNullable<LugnRuntimeDependencies['createMqttSubscriber']>
>;

/** A connected broker; `publish` decides whether it acknowledges. */
function fakeBroker(publish: NonNullable<Subscriber['publish']>): Subscriber {
  return {
    status: 'connected',
    publish,
    subscribe: () => () => undefined,
    onStatus: (listener) => {
      listener('connected');
      return () => undefined;
    },
    start: () => undefined,
    stop: async () => undefined,
  };
}

/** Lets real I/O callbacks run while timers are fake. */
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));

afterEach(async () => {
  vi.useRealTimers();
  await cleanupRuntimes();
  vi.unstubAllEnvs();
});

async function start(
  config: Record<string, unknown>,
  dependencies: LugnRuntimeDependencies,
) {
  const directory = await runtimeDirectory('lugn-runtime-shutdown-');
  const configPath = await writeRuntimeConfig(directory, config);
  const state = join(directory, 'state.json');
  vi.useFakeTimers();
  const runtime = await startRuntime(configPath, {
    lightingIntentPath: state,
    homeAssistantSubscribeWaitMs: 0,
    createHomeAssistantSocket: () => new FakeHomeAssistantSocket(),
    ...dependencies,
  });
  return { runtime, state };
}

describe('runtime shutdown', () => {
  it('leaves no timer running with the Govee companion and a WLED CCT strip', async () => {
    let stripReads = 0;
    const { runtime } = await start(
      {
        homeAssistant: {
          ...testHomeAssistant,
          entities: { 'lighting.strip': 'light.strip' },
          wledCct: { 'lighting.strip': { baseUrl: 'http://wled.invalid' } },
        },
        govee: { socketPath: '/run/lugn-test/govee.sock' },
      },
      {
        goveeControlClient: {
          capabilities: async () => ({}),
          apply: async () => undefined,
          cancel: async () => undefined,
        },
        homeAssistantFetch: async (input) => {
          if (String(input).startsWith('http://wled.invalid')) stripReads += 1;
          return Response.json([]);
        },
      },
    );
    await vi.advanceTimersByTimeAsync(31_000);
    expect(stripReads).toBeGreaterThan(0);

    await runtime.stop();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('saves its state when the broker never acknowledges the offline message', async () => {
    vi.stubEnv('LUGN_TEST_MQTT_USERNAME', 'test-mqtt-user');
    vi.stubEnv('LUGN_TEST_MQTT_PASSWORD', 'test-mqtt-password');
    let offlineSent = false;
    const { runtime, state } = await start(
      {
        homeAssistant: {
          ...testHomeAssistant,
          entities: { 'lighting.entry': 'light.entry' },
        },
        mqtt: {
          url: 'mqtt://mqtt.invalid:1883',
          usernameEnv: 'LUGN_TEST_MQTT_USERNAME',
          passwordEnv: 'LUGN_TEST_MQTT_PASSWORD',
          assistantEntities: {
            lights: [{ id: 'entry', name: 'Entry', target: 'lighting.entry' }],
          },
        },
      },
      {
        createMqttSubscriber: () =>
          fakeBroker((_topic, payload) => {
            if (payload !== 'offline') return Promise.resolve();
            offlineSent = true;
            return new Promise<void>(() => undefined);
          }),
        homeAssistantFetch: async () => Response.json([]),
      },
    );
    let stopped = false;
    const stopping = runtime.stop().then(() => {
      stopped = true;
    });
    // Stopping closes real servers before it publishes; let that I/O finish
    // without moving the fake clock towards the two-second bound.
    for (let i = 0; i < 1_000 && !offlineSent; i++) {
      await vi.advanceTimersByTimeAsync(0);
      await turn();
    }
    expect(offlineSent).toBe(true);
    expect(stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    await stopping;

    expect(JSON.parse(await readFile(state, 'utf8'))).toHaveProperty('version');
  });
});

describe('exit after stopping', () => {
  it('ends a process that outlives the grace period and names what was left', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const exit = vi.fn<(code?: number | string | null) => never>();

    exitWhenLingering(5_000, {
      exit,
      getActiveResourcesInfo: () => ['TCPSocketWrap'],
    });
    vi.advanceTimersByTime(4_999);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(exit).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('TCPSocketWrap'));
  });

  it.each([
    ['127.0.0.1', '127.0.0.1'],
    ['::1', '[::1]'],
  ])(
    'names the peer %s of a connection that is still open',
    async (host, shown) => {
      const server = createServer();
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, host, resolve);
        });
      } catch {
        return; // No such interface here (an IPv4-only host).
      }
      const { port } = server.address() as AddressInfo;
      const socket = connect(port, host);
      await new Promise((resolve) => socket.once('connect', resolve));
      try {
        vi.useFakeTimers();
        const warn = vi
          .spyOn(console, 'warn')
          .mockImplementation(() => undefined);
        exitWhenLingering(5_000, {
          exit: vi.fn<(code?: number | string | null) => never>(),
          getActiveResourcesInfo: () => ['TCPSocketWrap'],
          _getActiveHandles: () => [socket, {}],
        });
        vi.advanceTimersByTime(5_000);

        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`open connections to ${shown}:${port}`),
        );
      } finally {
        vi.useRealTimers();
        socket.destroy();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );
});
