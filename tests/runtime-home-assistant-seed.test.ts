import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HomeAssistantSocket,
  HomeAssistantSocketMessageEvent,
} from '../src/adapters/home-assistant-websocket.js';
import { startRuntime, type LugnRuntime } from '../src/runtime/main.js';

const PHONE = 'device_tracker.phone';
const earlier = new Date(Date.now() - 60_000).toISOString();
const later = new Date(Date.now() - 1_000).toISOString();

/** Answers Home Assistant's handshake on its own, like a reachable server. */
class AnsweringSocket implements HomeAssistantSocket {
  subscriptionId: number | undefined;
  private readonly messages: Array<
    (event: HomeAssistantSocketMessageEvent) => void
  > = [];
  private readonly closes: Array<() => void> = [];

  /** `delayMs`: how long the server takes to greet a new connection. */
  constructor(delayMs = 1) {
    setTimeout(() => this.receive({ type: 'auth_required' }), delayMs);
  }

  addEventListener(
    type: 'message' | 'close' | 'error',
    listener: ((event: HomeAssistantSocketMessageEvent) => void) | (() => void),
  ): void {
    if (type === 'message')
      this.messages.push(
        listener as (event: HomeAssistantSocketMessageEvent) => void,
      );
    else if (type === 'close') this.closes.push(listener as () => void);
  }

  send(data: string): void {
    const message = JSON.parse(data) as { id?: number; type: string };
    if (message.type === 'auth')
      setTimeout(() => this.receive({ type: 'auth_ok' }), 1);
    if (message.type === 'subscribe_events')
      setTimeout(() => {
        this.subscriptionId = message.id;
        this.receive({ type: 'result', id: message.id, success: true });
      }, 1);
  }

  close(): void {
    for (const listener of this.closes) listener();
  }

  emitState(state: Record<string, unknown>): void {
    this.receive({
      type: 'event',
      id: this.subscriptionId,
      event: {
        event_type: 'state_changed',
        data: { entity_id: state['entity_id'], new_state: state },
      },
    });
  }

  private receive(message: unknown): void {
    for (const listener of this.messages)
      listener({ data: JSON.stringify(message) });
  }
}

/** A connection Home Assistant refuses at once. */
class RefusedSocket implements HomeAssistantSocket {
  private readonly closes: Array<() => void> = [];

  constructor() {
    setTimeout(() => this.close(), 1);
  }

  addEventListener(
    type: 'message' | 'close' | 'error',
    listener: ((event: HomeAssistantSocketMessageEvent) => void) | (() => void),
  ): void {
    if (type === 'close') this.closes.push(listener as () => void);
  }

  send(): void {}

  close(): void {
    for (const listener of this.closes.splice(0)) listener();
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function start(
  dependencies: Parameters<typeof startRuntime>[1],
): Promise<LugnRuntime> {
  const directory = await mkdtemp(join(tmpdir(), 'lugn-ha-seed-'));
  vi.stubEnv('LUGN_TEST_HA_TOKEN', 'test-token');
  const configPath = join(directory, 'runtime.json');
  await writeFile(
    configPath,
    JSON.stringify({
      http: { host: '127.0.0.1', port: await freePort() },
      homeAssistant: {
        baseUrl: 'http://ha.invalid',
        tokenEnv: 'LUGN_TEST_HA_TOKEN',
        entities: { 'lighting.entry': 'light.entry' },
        homePresence: { entity: PHONE },
      },
      scenes: [],
    }),
  );
  const runtime = await startRuntime(configPath, {
    lightingIntentPath: join(directory, 'intent.json'),
    ...dependencies,
  });
  cleanups.push(async () => {
    await runtime.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return runtime;
}

const phone = (state: string, lastUpdated: string) => ({
  entity_id: PHONE,
  state,
  attributes: {},
  last_updated: lastUpdated,
  last_changed: lastUpdated,
});

describe('Home Assistant state query at startup', () => {
  it('queries once, after subscribing, and keeps what changes before the answer', async () => {
    const sockets: AnsweringSocket[] = [];
    const queries: Array<{ subscribed: boolean }> = [];
    const runtime = await start({
      createHomeAssistantSocket: () => {
        const socket = new AnsweringSocket();
        sockets.push(socket);
        return socket;
      },
      homeAssistantFetch: async (input) => {
        if (!String(input).endsWith('/api/states')) return Response.json([]);
        const socket = sockets.at(-1);
        queries.push({ subscribed: socket?.subscriptionId !== undefined });
        // The phone comes home while the query is under way.
        socket?.emitState(phone('home', later));
        return Response.json([phone('not_home', earlier)]);
      },
    });

    expect(queries).toEqual([{ subscribed: true }]);
    await vi.waitFor(() =>
      expect(runtime.engine.state.presence.home.state).toBe('home'),
    );
    // Nothing queries the same states again once Lugn is listening.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(queries).toHaveLength(1);

    // A real reconnect queries again, for what changed while it was away.
    sockets.at(-1)!.close();
    await vi.waitFor(() => expect(queries).toHaveLength(2), {
      timeout: 4_000,
    });
    expect(queries[1]).toEqual({ subscribed: true });
  });

  it('seeds over REST when the subscription does not come in time, and queries again once it does', async () => {
    const sockets: AnsweringSocket[] = [];
    const queries: Array<{ subscribed: boolean }> = [];
    const runtime = await start({
      homeAssistantSubscribeWaitMs: 20,
      createHomeAssistantSocket: () => {
        // Home Assistant is slow to greet.
        const socket = new AnsweringSocket(200);
        sockets.push(socket);
        return socket;
      },
      homeAssistantFetch: async (input) => {
        if (!String(input).endsWith('/api/states')) return Response.json([]);
        queries.push({
          subscribed: sockets.at(-1)?.subscriptionId !== undefined,
        });
        return Response.json([
          queries.length === 1
            ? phone('not_home', earlier)
            : phone('home', later),
        ]);
      },
    });

    expect(queries).toEqual([{ subscribed: false }]);
    await vi.waitFor(() =>
      expect(runtime.engine.state.presence.home.state).toBe('away'),
    );
    await vi.waitFor(() => expect(queries).toHaveLength(2));
    expect(queries[1]).toEqual({ subscribed: true });
    await vi.waitFor(() =>
      expect(runtime.engine.state.presence.home.state).toBe('home'),
    );
  });

  it('seeds over REST when the connection drops during its query', async () => {
    const sockets: AnsweringSocket[] = [];
    const queries: Array<{ subscribed: boolean }> = [];
    const runtime = await start({
      createHomeAssistantSocket: () => {
        const socket = new AnsweringSocket();
        sockets.push(socket);
        return socket;
      },
      homeAssistantFetch: async (input) => {
        if (!String(input).endsWith('/api/states')) return Response.json([]);
        const socket = sockets.at(-1);
        queries.push({ subscribed: socket?.subscriptionId !== undefined });
        // The first connection is lost while its query is under way.
        if (queries.length === 1) socket?.close();
        return Response.json([phone('not_home', earlier)]);
      },
    });

    // The connection's own answer is discarded; REST seeds startup instead,
    // well before the reconnect (one second later) could.
    expect(queries).toHaveLength(2);
    await vi.waitFor(
      () => expect(runtime.engine.state.presence.home.state).toBe('away'),
      { timeout: 500 },
    );
  });

  it('seeds over REST when the connection query fails and the connection stays up', async () => {
    let queries = 0;
    const runtime = await start({
      createHomeAssistantSocket: () => new AnsweringSocket(),
      homeAssistantFetch: async (input) => {
        if (!String(input).endsWith('/api/states')) return Response.json([]);
        queries += 1;
        return queries === 1
          ? new Response('busy', { status: 503 })
          : Response.json([phone('not_home', earlier)]);
      },
    });

    expect(queries).toBe(2);
    await vi.waitFor(
      () => expect(runtime.engine.state.presence.home.state).toBe('away'),
      { timeout: 500 },
    );
  });

  it('keeps a slow REST answer when the later connection query fails', async () => {
    let queries = 0;
    const runtime = await start({
      homeAssistantSubscribeWaitMs: 20,
      createHomeAssistantSocket: () => new AnsweringSocket(60),
      homeAssistantFetch: async (input) => {
        if (!String(input).endsWith('/api/states')) return Response.json([]);
        queries += 1;
        // The REST query goes out first and answers after the connection's
        // own query has already failed.
        if (queries > 1) return new Response('busy', { status: 503 });
        await new Promise((resolve) => setTimeout(resolve, 250));
        return Response.json([phone('not_home', earlier)]);
      },
    });

    expect(queries).toBe(2);
    await vi.waitFor(
      () => expect(runtime.engine.state.presence.home.state).toBe('away'),
      { timeout: 500 },
    );
  });

  it('does not wait for a subscription when the connection fails', async () => {
    let queries = 0;
    const started = performance.now();
    const runtime = await start({
      createHomeAssistantSocket: () => new RefusedSocket(),
      homeAssistantFetch: async (input) => {
        if (!String(input).endsWith('/api/states')) return Response.json([]);
        queries += 1;
        return Response.json([phone('not_home', earlier)]);
      },
    });

    expect(queries).toBe(1);
    expect(performance.now() - started).toBeLessThan(1_500);
    await vi.waitFor(() =>
      expect(runtime.engine.state.presence.home.state).toBe('away'),
    );
  });
});
