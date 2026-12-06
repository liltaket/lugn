import { readFileSync } from 'node:fs';
import { FakeClock } from '../src/core/clock.js';
import type {
  PlexAdapterOptions,
  PlexSocketFactory,
  PlexSocketHandlers,
} from '../src/adapters/plex.js';
import { PlexAdapter } from '../src/adapters/plex.js';

export const TOKEN = 'tok-0123456789abcdef-SECRET';

export function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/plex/${name}`, import.meta.url), 'utf8'),
  ) as unknown;
}

export type SessionInit = {
  key?: string;
  type?: string;
  state?: string;
  offset?: number;
  duration?: number;
  title?: string;
  player?: string;
  playerName?: string;
  product?: string;
  platform?: string;
  user?: string;
  userName?: string;
  local?: boolean;
};

export function item(init: SessionInit = {}): Record<string, unknown> {
  return {
    sessionKey: init.key ?? '1',
    type: init.type ?? 'movie',
    title: init.title ?? 'Example Title',
    viewOffset: init.offset ?? 0,
    duration: init.duration ?? 3_600_000,
    Player: {
      machineIdentifier: init.player ?? 'device-tv',
      title: init.playerName ?? 'Living room TV',
      product: init.product ?? 'Plex for Apple TV',
      platform: init.platform ?? 'tvOS',
      state: init.state ?? 'playing',
      local: init.local ?? true,
    },
    User: { id: init.user ?? '2', title: init.userName ?? 'own-user' },
  };
}

export const container = (...items: Record<string, unknown>[]): unknown => ({
  MediaContainer: { size: items.length, Metadata: items },
});

export const notification = (
  sessionKey: string,
  state: string,
  viewOffset?: number,
): unknown => ({
  NotificationContainer: {
    type: 'playing',
    size: 1,
    PlaySessionStateNotification: [
      {
        sessionKey,
        state,
        ...(viewOffset === undefined ? {} : { viewOffset }),
      },
    ],
  },
});

export const flush = async (): Promise<void> => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};

/** A fake Plex HTTP server: `reply` decides each answer. */
export class FakeServer {
  requests: Array<{ url: string; headers: Record<string, string> }> = [];
  /** Pending answers a test settles by hand. */
  gates: Array<(response: Response) => void> = [];
  reply: () => Response | Promise<Response> = () => Response.json(container());
  readonly transport = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    this.requests.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
    });
    const answer = this.reply();
    const signal = init?.signal;
    if (!signal || !(answer instanceof Promise)) return answer;
    return Promise.race([
      answer,
      new Promise<Response>((_, reject) =>
        signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        ),
      ),
    ]);
  }) as typeof fetch;
  /** Answers hang until `release`, or fail when the request is aborted. */
  hang(): void {
    this.reply = () =>
      new Promise<Response>((resolve) => this.gates.push(resolve));
  }
  release(body: unknown): void {
    this.gates.shift()?.(Response.json(body));
  }
  serve(body: unknown): void {
    this.reply = () => Response.json(body);
  }
  fail(error: unknown = new Error('connect failed')): void {
    this.reply = () => {
      throw error;
    };
  }
  status(code: number): void {
    this.reply = () => new Response(null, { status: code });
  }
}

export type FakeSocket = {
  url: string;
  headers: Record<string, string>;
  handlers: PlexSocketHandlers;
  pings: number;
  closed: boolean;
  terminated: boolean;
};

export class FakeSockets {
  sockets: FakeSocket[] = [];
  throwOnCreate = false;
  /** Answers every ping at once, like a live peer. */
  autoPong = true;
  readonly factory: PlexSocketFactory = (url, init, handlers) => {
    if (this.throwOnCreate) throw new Error('cannot create');
    const socket: FakeSocket = {
      url,
      headers: init.headers,
      handlers,
      pings: 0,
      closed: false,
      terminated: false,
    };
    this.sockets.push(socket);
    return {
      ping: () => {
        socket.pings++;
        if (this.autoPong) handlers.onPong();
      },
      close: () => {
        socket.closed = true;
      },
      terminate: () => {
        socket.terminated = true;
      },
    };
  };
  get last(): FakeSocket {
    return this.sockets.at(-1)!;
  }
}

export function setup(
  overrides: Partial<PlexAdapterOptions['config']> = {},
  extra: Partial<PlexAdapterOptions> = {},
) {
  const clock = new FakeClock(1_000_000);
  const server = new FakeServer();
  const sockets = new FakeSockets();
  const logs: string[] = [];
  const observations: ReturnType<PlexAdapter['current']>[] = [];
  const adapter = new PlexAdapter({
    config: {
      baseUrl: 'http://plex.test:32400',
      clientIdentifier: 'lugn-test-client',
      maxAgeMs: 180_000,
      users: [],
      devices: [],
      ignoreMediaTypes: [],
      ...overrides,
    },
    token: TOKEN,
    transport: server.transport,
    createSocket: sockets.factory,
    clock,
    log: (line) => logs.push(line),
    onObservation: (observation) => observations.push(observation),
    ...extra,
  });
  return { adapter, clock, server, sockets, logs, observations };
}

export type Harness = ReturnType<typeof setup>;

/** Moves time in steps, letting requests settle between them. */
export async function elapse(
  h: Harness,
  ms: number,
  step = 1_000,
): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    h.clock.advanceBy(Math.min(step, left));
    await flush();
  }
}

/** Starts the adapter, opens its socket and lets the first read finish. */
export async function connected(
  h: Harness,
  ...items: Record<string, unknown>[]
) {
  h.server.serve(container(...items));
  h.adapter.start();
  h.sockets.last.handlers.onOpen();
  await flush();
}
