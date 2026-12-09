import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeAssistantSocket } from '../src/adapters/home-assistant-websocket.js';
import { startRuntime } from '../src/runtime/main.js';
import {
  FakeSockets,
  TOKEN,
  container,
  item,
  notification,
} from './plex-fixtures.js';

const silentSocket = (): HomeAssistantSocket => ({
  addEventListener: () => undefined,
  send: () => undefined,
  close: () => undefined,
});

let directory: string | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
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

async function writeConfig(
  plex: unknown,
  port?: number,
): Promise<{ path: string; port: number }> {
  directory = await mkdtemp(join(tmpdir(), 'lugn-plex-runtime-'));
  vi.stubEnv('LUGN_TEST_HA_TOKEN', 'test-ha-token');
  const path = join(directory, 'runtime.json');
  const actual = port ?? (await freePort());
  await writeFile(
    path,
    JSON.stringify({
      http: { host: '127.0.0.1', port: actual },
      homeAssistant: {
        baseUrl: 'http://home-assistant.invalid:8123',
        tokenEnv: 'LUGN_TEST_HA_TOKEN',
        entities: { 'lighting.entry': 'light.entry' },
      },
      scenes: [],
      plex,
    }),
  );
  return { path, port: actual };
}

const plexConfig = {
  baseUrl: 'http://plex.invalid:32400',
  tokenEnv: 'LUGN_TEST_PLEX_TOKEN',
  users: [{ id: '2', label: 'Own', own: true }],
  devices: [
    {
      id: 'tv',
      label: 'TV',
      match: { machineIdentifier: 'device-tv' },
      location: 'room',
    },
  ],
};

function plexDependencies() {
  const sockets = new FakeSockets();
  const requests: string[] = [];
  let sessions = container(item({ key: '9' }));
  return {
    sockets,
    requests,
    serve: (body: unknown) => {
      sessions = body;
    },
    dependencies: {
      lightingIntentPath: '',
      createHomeAssistantSocket: silentSocket,
      homeAssistantFetch: (async () => Response.json([])) as typeof fetch,
      plexFetch: (async (input: string | URL | Request) => {
        requests.push(String(input));
        return Response.json(sessions);
      }) as typeof fetch,
      createPlexSocket: sockets.factory,
      homeAssistantSubscribeWaitMs: 0,
    },
  };
}

describe('Plex in the runtime', () => {
  it('observes Plex, serves it in /state and the stream, and stops cleanly', async () => {
    vi.stubEnv('LUGN_TEST_PLEX_TOKEN', TOKEN);
    const { path, port } = await writeConfig(plexConfig);
    const plex = plexDependencies();
    const runtime = await startRuntime(path, {
      ...plex.dependencies,
      lightingIntentPath: join(directory!, 'state.json'),
    });
    try {
      expect(runtime.engine.state.plex.reason).toBe('awaiting_state');
      const updates: string[][] = [];
      runtime.engine.stream.subscribe((update) =>
        updates.push([...update.domains]),
      );
      plex.sockets.last.handlers.onOpen();
      await vi.waitFor(() =>
        expect(runtime.engine.state.plex.reason).toBe('live'),
      );
      expect(updates).toContainEqual(['plex']);
      expect(runtime.engine.state.plex.sessions[0]).toMatchObject({
        sessionKey: '9',
        attribution: 'own',
        placement: { deviceKey: 'tv', location: 'room' },
      });

      const response = await fetch(`http://127.0.0.1:${port}/state`);
      const body = (await response.json()) as {
        plex: { reason: string; sessions: Array<{ sessionKey: string }> };
      };
      expect(body.plex.reason).toBe('live');
      expect(body.plex.sessions.map((s) => s.sessionKey)).toEqual(['9']);
      expect(JSON.stringify(body)).not.toContain(TOKEN);

      // A change reaches the room state as a plex-only update.
      plex.serve(container(item({ key: '9', state: 'paused' })));
      plex.sockets.last.handlers.onMessage(
        JSON.stringify(notification('9', 'paused')),
      );
      await vi.waitFor(() =>
        expect(runtime.engine.state.plex.sessions[0]!.state).toBe('paused'),
      );
    } finally {
      await runtime.stop();
    }
    expect(plex.sockets.last.terminated).toBe(true);
    expect(runtime.engine.state.plex.reason).toBe('stopped');
  });

  it('leaves no timer running after stop', async () => {
    vi.stubEnv('LUGN_TEST_PLEX_TOKEN', TOKEN);
    const { path } = await writeConfig(plexConfig);
    const plex = plexDependencies();
    vi.useFakeTimers();
    const runtime = await startRuntime(path, {
      ...plex.dependencies,
      lightingIntentPath: join(directory!, 'state.json'),
    });
    plex.sockets.last.handlers.onOpen();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(runtime.engine.state.plex.reason).toBe('live');
    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(plex.sockets.last.terminated).toBe(true);
  });

  it('stops Plex when startup fails after it began', async () => {
    vi.stubEnv('LUGN_TEST_PLEX_TOKEN', TOKEN);
    const blocker = createServer();
    await new Promise<void>((resolve) =>
      blocker.listen(0, '127.0.0.1', () => resolve()),
    );
    try {
      const { path } = await writeConfig(
        plexConfig,
        (blocker.address() as AddressInfo).port,
      );
      const plex = plexDependencies();
      vi.useFakeTimers();
      await expect(
        startRuntime(path, {
          ...plex.dependencies,
          lightingIntentPath: join(directory!, 'state.json'),
        }),
      ).rejects.toThrow();
      expect(plex.sockets.sockets).toHaveLength(1);
      expect(plex.sockets.last.terminated).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('starts without the token, says so once, and reports unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { path } = await writeConfig(plexConfig);
    const plex = plexDependencies();
    const runtime = await startRuntime(path, {
      ...plex.dependencies,
      lightingIntentPath: join(directory!, 'state.json'),
    });
    try {
      expect(plex.sockets.sockets).toHaveLength(0);
      expect(plex.requests).toHaveLength(0);
      expect(runtime.engine.state.plex).toMatchObject({
        availability: 'unknown',
        freshness: 'unknown',
        reason: 'disabled',
        sessions: [],
      });
      const plexWarnings = warn.mock.calls.filter((call) =>
        String(call[0]).includes('Plex'),
      );
      expect(plexWarnings).toHaveLength(1);
      expect(String(plexWarnings[0]![0])).toContain('LUGN_TEST_PLEX_TOKEN');
    } finally {
      await runtime.stop();
    }
  });

  it.each([
    ['plain http to a public host', 'http://plex.example.com:32400', 1],
    ['plain http on the local network', 'http://192.168.1.20:32400', 0],
    ['https to a public host', 'https://plex.example.com:32400', 0],
  ])(
    'warns once about the token over %s only when it is exposed',
    async (_name, baseUrl, expected) => {
      vi.stubEnv('LUGN_TEST_PLEX_TOKEN', TOKEN);
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const { path } = await writeConfig({ ...plexConfig, baseUrl });
      const plex = plexDependencies();
      const runtime = await startRuntime(path, {
        ...plex.dependencies,
        lightingIntentPath: join(directory!, 'state.json'),
      });
      try {
        const warnings = warn.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.includes('Plex'));
        expect(warnings).toHaveLength(expected);
        for (const line of warnings) {
          expect(line).toContain('https');
          expect(line).not.toContain(TOKEN);
        }
      } finally {
        await runtime.stop();
      }
    },
  );

  it('changes nothing when Plex is not configured', async () => {
    const { path } = await writeConfig(undefined);
    const plex = plexDependencies();
    const runtime = await startRuntime(path, {
      ...plex.dependencies,
      lightingIntentPath: join(directory!, 'state.json'),
    });
    try {
      expect(plex.sockets.sockets).toHaveLength(0);
      expect(runtime.engine.state.plex).toMatchObject({
        reason: 'not_configured',
        sessions: [],
      });
    } finally {
      await runtime.stop();
    }
  });
});
