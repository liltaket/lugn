import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { getDefaultHighWaterMark } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MusicPlaybackPolicySnapshot } from '../src/application/music-automation.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';
import { FakeClock } from '../src/core/clock.js';
import {
  unknownComputerReadings,
  type ComputerObservation,
} from '../src/core/computer.js';

const token = 'a'.repeat(32);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  const portFinder = createServer();
  await new Promise<void>((resolve) =>
    portFinder.listen(0, '127.0.0.1', resolve),
  );
  const address = portFinder.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  await new Promise<void>((resolve) => portFinder.close(() => resolve()));
  return address.port;
}

async function setup(streaming = true, music = false, computerAudio = false) {
  const port = await freePort();
  const engine = new LugnEngine(
    new FakeClock(Date.parse('2026-10-04T12:00:00+02:00')),
    music ? { music: { targets: { 'music.room': [] } } } : {},
  );
  let musicObservationConnected = true;
  const server = new LugnDisplayServer({
    host: '127.0.0.1',
    port,
    hubs: [{ id: 'bed', role: 'bed', token, castHost: '127.0.0.1' }],
    capabilities: new CapabilityRegistry(engine),
    scenes: [...engine.scenes.values()],
    scenesProvider: () => [...engine.scenes.values()],
    ...(computerAudio
      ? {
          computerAudioMappings: {
            'music.room': { deviceId: 'kuffe', source: 'Optical In' },
          },
        }
      : {}),
    stateProvider: () => {
      if (snapshotFails) throw new Error('Snapshot temporarily unavailable');
      return engine.state;
    },
    musicObservationConnectedProvider: () => musicObservationConnected,
    ...(streaming ? { stateStream: engine.stream } : {}),
    ...(music
      ? {
          musicPlaybackPoliciesProvider: () =>
            engine.getMusicPlaybackPolicySnapshots(),
        }
      : {}),
  });
  let snapshotFails = false;
  await server.start();
  cleanups.push(async () => {
    await server.stop();
    engine.dispose();
  });
  const base = `http://127.0.0.1:${port}/k/${token}/display-api`;
  const open = async (headers: Record<string, string> = {}) => {
    const abort = new AbortController();
    const response = await fetch(`${base}/events`, {
      signal: abort.signal,
      headers,
    });
    cleanups.push(async () => {
      abort.abort();
    });
    if (!response.body) throw new Error('Missing stream');
    const reader = response.body.getReader();
    let buffer = '';
    return {
      response,
      abort,
      next: async () => {
        while (!buffer.includes('\n\n')) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('Stream ended');
          buffer += new TextDecoder().decode(chunk.value);
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split('\n')
          .find((line) => line.startsWith('data: '));
        return JSON.parse(data?.slice(6) ?? '{}') as {
          state: typeof engine.state;
          role: string;
          deliveryRevision: number;
          generatedAt: number;
          computerNowPlaying: Record<
            string,
            { status: string; title: string | null; reason: string }
          >;
          musicPlaybackPolicies: Record<string, MusicPlaybackPolicySnapshot>;
        };
      },
    };
  };
  return {
    engine,
    disconnectMusic: () => {
      musicObservationConnected = false;
    },
    server,
    base,
    open,
    breakSnapshot: () => {
      snapshotFails = true;
    },
  };
}

describe('secret-path Hub state stream', () => {
  /** A Hub that has stopped reading, with Lugn still having news for it. */
  async function slowHub(headers: Record<string, string> = {}) {
    const { base, engine, server } = await setup(true, true);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const get = request(`${base}/events`, { headers }, resolve);
      get.on('error', reject);
      get.end();
    });
    response.pause();
    cleanups.push(async () => {
      response.destroy();
    });
    const music = engine.state.music.devices['music.room']!;
    const publish = async (title: string) => {
      music.observed.title = title;
      engine.state.revision += 1;
      engine.stream.publish({
        revision: engine.state.revision,
        at: engine.state.updatedAt,
        domains: ['music'],
        patch: {},
      });
      await new Promise((resolve) => setImmediate(resolve));
    };
    // Far more than the socket buffers hold, in messages above Node's limit.
    const flood = async () => {
      for (let i = 0; i < 150; i += 1)
        await publish(`${i}-${'x'.repeat(100_000)}`);
    };
    /** The server's end of the stream. */
    const served = () =>
      [
        ...(
          server as unknown as { eventStreams: Map<ServerResponse, string> }
        ).eventStreams.keys(),
      ][0]!;
    return { response, publish, flood, served };
  }

  it('holds news back from a slow Hub and then sends the latest on the same stream', async () => {
    const { response, flood } = await slowHub();
    await flood();
    let received = '';
    await new Promise<void>((resolve, reject) => {
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        received += chunk;
        if (received.includes('"149-x') && received.endsWith('\n\n')) resolve();
      });
      response.on('close', () => reject(new Error('Stream was closed')));
      response.resume();
    });
    expect(response.destroyed).toBe(false);
    // The news in between was skipped, not queued.
    expect(received.match(/^data: /gm)!.length).toBeLessThan(150);
  });

  it('counts the stall from the write that blocked, with nothing newer to send', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.useFakeTimers({
      toFake: [
        'Date',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    try {
      const { publish } = await slowHub();
      // One message far larger than the socket buffers, and no other news.
      await publish('x'.repeat(30_000_000));
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining('by=stalled after=15s'),
        ),
      );
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it('closes a compressed stream that takes nothing for too long', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { response, publish } = await slowHub({
        'accept-encoding': 'gzip',
      });
      expect(response.headers['content-encoding']).toBe('gzip');
      // Random text does not compress, so it fills the socket buffers too.
      await publish(randomBytes(6_000_000).toString('base64'));
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining('display stream closed hub=bed by=stalled'),
        ),
      );
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  }, 20_000);

  it('keeps the stall limit from the blocking write when the compressor drains into a full response', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const { publish, served } = await slowHub({ 'accept-encoding': 'gzip' });
      const socket = served();
      // Leave the socket holding bytes, short of full: corked, so nothing
      // leaves it however fast the Hub's side would read.
      socket.cork();
      socket.write(Buffer.alloc(4096));
      expect(socket.writableNeedDrain).toBe(false);
      // Larger than the compressor takes at once but small enough to pass
      // through it: the compressor drains, the response is left full.
      await publish(
        randomBytes(getDefaultHighWaterMark(false)).toString('base64'),
      );
      // The compressor works off the main thread.
      for (let i = 0; !socket.writableNeedDrain && i < 10_000; i += 1)
        await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 20; i += 1)
        await new Promise((resolve) => setImmediate(resolve));
      expect(socket.writableNeedDrain).toBe(true);
      // News keeps coming while nothing drains.
      for (const step of [4_000, 4_000, 4_000]) {
        await vi.advanceTimersByTimeAsync(step);
        await publish(`news after ${step}`);
      }
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining('display stream closed'),
      );
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining(
            'display stream closed hub=bed by=stalled after=15s',
          ),
        ),
      );
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  }, 20_000);

  it('holds news back from a slow Hub on a compressed stream and then sends the latest', async () => {
    const { response, publish } = await slowHub({ 'accept-encoding': 'gzip' });
    // Repeats lie beyond the deflate window, so each message stays as large.
    const noise = randomBytes(150_000).toString('base64');
    for (let i = 0; i < 40; i += 1) await publish(`${i}-${noise}`);
    let received = '';
    await new Promise<void>((resolve, reject) => {
      const unpacked = response.pipe(createGunzip());
      unpacked.setEncoding('utf8');
      unpacked.on('data', (chunk: string) => {
        received += chunk;
        if (received.includes('"39-') && received.endsWith('\n\n')) resolve();
      });
      response.on('close', () => reject(new Error('Stream was closed')));
    });
    expect(response.destroyed).toBe(false);
    expect(received.match(/^data: /gm)!.length).toBeLessThan(40);
  }, 20_000);

  it('closes a stream that takes nothing for too long, and says why', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { response, flood } = await slowHub();
      await flood();
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining('display stream closed'),
      );
      await vi.advanceTimersByTimeAsync(15_000);
      vi.useRealTimers();
      const closed = new Promise<void>((resolve) =>
        response.on('close', () => resolve()),
      );
      response.on('error', () => {});
      response.resume();
      await closed;
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('display stream closed hub=bed by=stalled'),
      );
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });
  it('does not send a publish that only moves counters, but sends real changes and the heartbeat', async () => {
    const { open, engine } = await setup(true, false, false);
    const stream = await open();
    const first = await stream.next();
    const quiet = (ms: number) =>
      new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), ms));
    const publish = () => {
      engine.state.revision += 1;
      engine.state.updatedAt += 1;
      engine.stream.publish({
        revision: engine.state.revision,
        at: engine.state.updatedAt,
        domains: ['computer'],
        patch: {},
      });
    };
    publish();
    const pending = stream.next();
    expect(await Promise.race([pending, quiet(150)])).toBe('quiet');
    // A change the page shows goes out at once, with the newer revision.
    engine.state.presence.personCount = 4;
    publish();
    const changed = await pending;
    expect(changed.state.revision).toBeGreaterThan(first.state.revision);
    expect(
      (changed.state as { presence: { personCount: number } }).presence
        .personCount,
    ).toBe(4);
  });
  it('does not send a player re-observing the same values', async () => {
    const { open, engine } = await setup(true, true);
    const room = engine.state.music.devices['music.room']!;
    room.availability = 'available';
    room.observedAt = 1_000;
    const stream = await open();
    await stream.next();
    const quiet = (ms: number) =>
      new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), ms));
    const publish = () => {
      engine.state.revision += 1;
      engine.stream.publish({
        revision: engine.state.revision,
        at: engine.state.updatedAt,
        domains: ['music'],
        patch: {},
      });
    };
    room.observedAt = 3_000;
    publish();
    const pending = stream.next();
    expect(await Promise.race([pending, quiet(150)])).toBe('quiet');
    room.observed.title = 'Another song';
    publish();
    expect(
      (await pending).state.music.devices['music.room']!.observed.title,
    ).toBe('Another song');
  });
  it('sends the heartbeat with the latest revision after a suppressed publish', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { open, engine } = await setup(true, false, false);
      const stream = await open();
      const first = await stream.next();
      engine.state.revision += 5;
      engine.state.updatedAt += 5;
      engine.stream.publish({
        revision: engine.state.revision,
        at: engine.state.updatedAt,
        domains: ['computer'],
        patch: {},
      });
      const pending = stream.next();
      await new Promise((resolve) => setTimeout(resolve, 100));
      vi.advanceTimersByTime(5_000);
      const beat = await pending;
      expect(beat.state.revision).toBe(first.state.revision + 5);
      expect(beat.deliveryRevision).toBeGreaterThan(first.deliveryRevision);
      expect((beat as { heartbeat?: boolean }).heartbeat).toBe(true);
      expect('scenes' in beat).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it('serves computerStats on demand without embedding it in state snapshots', async () => {
    const engine = new LugnEngine(new FakeClock(1_000_000));
    let cpuPercent = 12;
    const port = await freePort();
    const server = new LugnDisplayServer({
      host: '127.0.0.1',
      port,
      hubs: [{ id: 'bed', role: 'bed', token, castHost: '127.0.0.1' }],
      capabilities: new CapabilityRegistry(engine),
      scenes: [...engine.scenes.values()],
      stateProvider: () => engine.state,
      stateStream: engine.stream,
      computerStatsProvider: () => ({
        workstation: {
          cpu: { percent: cpuPercent },
        } as never,
      }),
    });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      engine.dispose();
    });
    const base = `http://127.0.0.1:${port}/k/${token}/display-api`;
    const state = (await (await fetch(`${base}/state`)).json()) as Record<
      string,
      unknown
    >;
    expect('computerStats' in state).toBe(false);
    const first = (await (await fetch(`${base}/computer-stats`)).json()) as {
      computerStats: { workstation: { cpu: { percent: number } } };
    };
    expect(first.computerStats.workstation.cpu.percent).toBe(12);
    cpuPercent = 67;
    const second = (await (await fetch(`${base}/computer-stats`)).json()) as {
      computerStats: { workstation: { cpu: { percent: number } } };
    };
    expect(second.computerStats.workstation.cpu.percent).toBe(67);
    expect(
      (
        await fetch(`${base}/computer-stats`, {
          headers: { 'sec-fetch-site': 'cross-site' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/computer-stats`, {
          headers: { Origin: 'http://untrusted.test' },
        })
      ).status,
    ).toBe(403);
  });
  it('sends no diagnostics or timing logs to a Hub', async () => {
    const { open, engine } = await setup();
    engine.state.diagnostics.push({
      at: 1,
      source: 'test',
      level: 'info',
      message: 'x',
    } as never);
    const frame = await (await open()).next();
    expect('diagnostics' in frame.state).toBe(false);
    expect('timings' in frame.state).toBe(false);
  });
  it('keeps an idle snapshot identical except for its delivery counters and timestamp', async () => {
    const { base } = await setup(true, true, true);
    const read = async () =>
      (await (await fetch(`${base}/state`)).text()).replace(
        /"(?:deliveryRevision|generatedAt)":\d+/g,
        '',
      );
    const first = await read();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(await read()).toBe(first);
  });

  it('delivers current computer media through polling and SSE without rewriting music observations', async () => {
    const { base, open, engine } = await setup(true, true, true);
    engine.state.music.devices['music.room']!.observed.source = 'Optical In';
    engine.state.music.devices['music.room']!.observed.title = '4';
    const observation: ComputerObservation = {
      deviceId: 'kuffe',
      availability: 'online',
      freshness: 'fresh',
      reason: 'live',
      sessionId: 'session',
      sequence: 1,
      observedAt: 100,
      receivedAt: 100,
      observed: {
        ...unknownComputerReadings(),
        media: [
          {
            player: 'spotify',
            desktopEntry: 'spotify',
            identity: 'Spotify',
            playback: 'playing',
            title: 'A song',
            artists: ['Artist'],
            album: null,
            contentType: null,
          },
        ],
      },
      activity: {
        classification: 'music',
        basis: 'mpris_content_type',
        source: 'desktop-agent',
      },
      lastEvent: null,
    };
    engine.acceptComputerObservation(observation);
    const polled = (await (await fetch(`${base}/state`)).json()) as Awaited<
      ReturnType<Awaited<ReturnType<typeof open>>['next']>
    >;
    expect(polled.computerNowPlaying['music.room']).toMatchObject({
      status: 'playing',
      title: 'A song',
    });
    expect(polled.state.music.devices['music.room']!.observed.title).toBe('4');
    const stream = await open();
    expect((await stream.next()).computerNowPlaying['music.room']?.title).toBe(
      'A song',
    );
    engine.acceptComputerObservation({
      ...observation,
      availability: 'unknown',
      freshness: 'stale',
      reason: 'stale',
      observed: unknownComputerReadings(),
    });
    expect(
      (await stream.next()).computerNowPlaying['music.room'],
    ).toMatchObject({ status: 'unavailable', title: null });
    engine.state.music.devices['music.room']!.observed.source = 'Spotify';
    const changed = (await (await fetch(`${base}/state`)).json()) as {
      computerNowPlaying: unknown;
    };
    expect(changed.computerNowPlaying).toEqual({});
  });

  it('keeps Hub activation scenes current after dashboard preset edits', async () => {
    const { base, engine } = await setup();
    const scene = {
      id: 'scene.custom_test',
      name: 'Ny scen',
      lighting: {
        [Object.keys(engine.state.lighting.devices)[0]!]: {
          power: true,
          brightness: 26,
        },
      },
    };
    engine.saveSceneDefinition(scene);
    const snapshot = (await (await fetch(`${base}/state`)).json()) as {
      scenes: (typeof scene)[];
    };
    expect(snapshot.scenes).toContainEqual(scene);
    engine.deleteSceneDefinition(scene.id);
    const updated = (await (await fetch(`${base}/state`)).json()) as {
      scenes: (typeof scene)[];
    };
    expect(updated.scenes.some((entry) => entry.id === scene.id)).toBe(false);
  });
  it('carries authoritative playback policy and server time in polling and stream snapshots', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.parse('2026-10-04T12:00:00+02:00');
    vi.setSystemTime(now);
    try {
      const { base, open, engine } = await setup(true, true);
      const polled = (await (await fetch(`${base}/state`)).json()) as {
        generatedAt: number;
        musicPlaybackPolicies: Record<string, MusicPlaybackPolicySnapshot>;
      };
      expect(polled.generatedAt).toBe(now);
      expect(polled.musicPlaybackPolicies).toEqual(
        engine.getMusicPlaybackPolicySnapshots(),
      );
      const streamed = await (await open()).next();
      expect(streamed.generatedAt).toBe(now);
      expect(streamed.musicPlaybackPolicies).toEqual(
        polled.musicPlaybackPolicies,
      );
      const fallback = await setup(false);
      const fallbackPayload = (await (
        await fetch(`${fallback.base}/state`)
      ).json()) as {
        musicPlaybackPolicies: Record<string, MusicPlaybackPolicySnapshot>;
      };
      expect(fallbackPayload.musicPlaybackPolicies).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });
  it('closes an event stream when an asynchronous snapshot provider fails', async () => {
    const { engine, open, breakSnapshot } = await setup();
    const stream = await open();
    await stream.next();
    breakSnapshot();
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
    });
    await expect(stream.next()).rejects.toThrow();
  });
  it('sends current state immediately and pushes presence/scene changes without polling', async () => {
    const { engine, server, open } = await setup();
    const stream = await open();
    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get('content-type')).toContain(
      'text/event-stream',
    );
    const initial = await stream.next();
    expect(initial.state.revision).toBe(engine.state.revision);
    expect(initial.role).toBe('bed');
    expect(server.lastHubHeartbeatAt('bed')).toBeDefined();
    await engine.activateScene('scene.cozy', { type: 'user' });
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 2,
    });
    const update = await stream.next();
    expect(update.state.lighting.currentScene).toBe('scene.cozy');
    expect(update.state.presence.personCount).toBe(2);
    expect(update.state.revision).toBeGreaterThan(initial.state.revision);
    expect(update.deliveryRevision).toBeGreaterThan(initial.deliveryRevision);
  });

  it('reconnects from a stale Last-Event-ID using a fresh authoritative snapshot', async () => {
    const { engine, open } = await setup();
    await engine.activateScene('scene.movie', { type: 'user' });
    const stream = await open({ 'Last-Event-ID': '0' });
    const payload = await stream.next();
    expect(payload.state.revision).toBe(engine.state.revision);
    expect(payload.state.lighting.currentScene).toBe('scene.movie');
  });

  it('preserves path credentials, Host/Origin checks and rejects unexpected query parameters', async () => {
    const { base } = await setup();
    expect(
      (await fetch(`${base.replace(token, 'b'.repeat(32))}/events`)).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${base}/events`, {
          headers: { Origin: 'http://untrusted.test' },
        })
      ).status,
    ).toBe(403);
    const invalidHost = await new Promise<number | undefined>(
      (resolve, reject) => {
        const req = request(
          `${base}/events`,
          { headers: { Host: 'untrusted.test' } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        req.once('error', reject);
        req.end();
      },
    );
    expect(invalidHost).toBe(400);
    expect((await fetch(`${base}/events?token=bad`)).status).toBe(400);
  });

  it('bounds subscriptions per Hub and retains polling while streaming is unavailable', async () => {
    const { open, base } = await setup();
    const first = await open();
    await first.next();
    const second = await open();
    await second.next();
    expect((await fetch(`${base}/events`)).status).toBe(503);
    expect((await fetch(`${base}/state`)).status).toBe(200);
    const fallback = await setup(false);
    expect((await fetch(`${fallback.base}/events`)).status).toBe(503);
    expect((await fetch(`${fallback.base}/state`)).status).toBe(200);
  });
});

describe('compressed Hub state stream', () => {
  /** node:http leaves the body as it came over the wire. */
  async function raw(base: string, headers: Record<string, string>) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const get = request(`${base}/events`, { headers }, resolve);
      get.on('error', reject);
      get.end();
    });
    cleanups.push(async () => {
      response.destroy();
    });
    return response;
  }

  /** Reads whole events as the bytes arrive, decoding them on the way. */
  function events(response: IncomingMessage, packed: boolean) {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    const decoded = packed ? response.pipe(createGunzip()) : response;
    const text = new TextDecoder();
    let buffer = '';
    const waiting: Array<() => void> = [];
    decoded.on('data', (chunk: Buffer) => {
      buffer += text.decode(chunk, { stream: true });
      for (const wake of waiting.splice(0)) wake();
    });
    return {
      /** The raw bytes so far. */
      wire: () => Buffer.concat(chunks),
      next: async () => {
        while (!buffer.includes('\n\n'))
          await new Promise<void>((resolve) => waiting.push(resolve));
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return JSON.parse(
          frame
            .split('\n')
            .find((line) => line.startsWith('data: '))!
            .slice(6),
        ) as { heartbeat?: boolean; state: { revision: number } } & Record<
          string,
          unknown
        >;
      },
    };
  }

  it('flushes every event and heartbeat so each decodes before the next is written', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { base, engine } = await setup();
      const response = await raw(base, { 'accept-encoding': 'gzip, deflate' });
      expect(response.headers['content-encoding']).toBe('gzip');
      expect(response.headers['content-type']).toContain('text/event-stream');
      const stream = events(response, true);
      // Nothing else is published, so the first event decodes on its own.
      const first = await stream.next();
      expect(first.state.revision).toBe(engine.state.revision);
      // A sync flush ends every message on the wire.
      expect(stream.wire().subarray(-4)).toEqual(
        Buffer.from([0x00, 0x00, 0xff, 0xff]),
      );
      const firstBytes = stream.wire().byteLength;
      await engine.handlePresence({
        type: 'presence.changed',
        presence: 'occupied',
        personCount: 2,
      });
      const update = await stream.next();
      expect(
        (update.state as unknown as { presence: { personCount: number } })
          .presence.personCount,
      ).toBe(2);
      // The second snapshot reuses the first as its dictionary.
      expect(stream.wire().byteLength - firstBytes).toBeLessThan(
        firstBytes / 4,
      );
      vi.advanceTimersByTime(5_000);
      const beat = await stream.next();
      expect(beat.heartbeat).toBe(true);
      expect(stream.wire().subarray(-4)).toEqual(
        Buffer.from([0x00, 0x00, 0xff, 0xff]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays plain for a client that does not ask for gzip', async () => {
    const { base, engine } = await setup();
    for (const headers of [{}, { 'accept-encoding': 'gzip;q=0, br' }]) {
      const response = await raw(base, headers);
      expect(response.headers['content-encoding']).toBeUndefined();
      const stream = events(response, false);
      expect((await stream.next()).state.revision).toBe(engine.state.revision);
      expect(stream.wire().toString().startsWith('id: ')).toBe(true);
      response.destroy();
      // The server lets go of the stream once the client has gone.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
});

it('carries upstream observation trust independently of cached player availability', async () => {
  const s = await setup(true, true);
  const live = await fetch(`${s.base}/state`).then((r) => r.json());
  expect(live).toMatchObject({ musicObservationConnected: true });
  s.disconnectMusic();
  const cached = await fetch(`${s.base}/state`).then((r) => r.json());
  expect(cached).toMatchObject({ musicObservationConnected: false });
  const stream = await s.open();
  expect(await stream.next()).toMatchObject({
    musicObservationConnected: false,
  });
});

describe('the display server and state publications', () => {
  it('reads a publication patch only for computer observations', async () => {
    const engine = new LugnEngine(new FakeClock(1_000_000));
    let listener: ((update: never) => void) | undefined;
    const server = new LugnDisplayServer({
      host: '127.0.0.1',
      port: await freePort(),
      hubs: [{ id: 'bed', role: 'bed', token, castHost: '127.0.0.1' }],
      capabilities: new CapabilityRegistry(engine),
      scenes: [...engine.scenes.values()],
      stateProvider: () => engine.state,
      stateStream: {
        subscribe: (next: (update: never) => void) => {
          listener = next;
          return () => undefined;
        },
      } as never,
    });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      engine.dispose();
    });
    // Reading it copies the whole patch, logs and command ledger included.
    const read = vi.fn(() => ({ computer: engine.state.computer }));
    const publish = (domains: string[]) =>
      listener!({
        domains,
        get patch() {
          return read();
        },
      } as never);

    publish(['lighting', 'commands', 'diagnostics']);
    expect(read).not.toHaveBeenCalled();
    publish(['computer']);
    expect(read).toHaveBeenCalled();
  });

  it('answers Hub scene taps once dispatch has started and includes a fresh snapshot when requested', async () => {
    let releaseDispatch!: () => void;
    const dispatched: string[] = [];
    const adapter = {
      dispatch: (command: { target: string }) => {
        dispatched.push(command.target);
        return new Promise<void>((resolve) => {
          releaseDispatch = resolve;
        });
      },
      subscribe: () => () => undefined,
    };
    const engine = new LugnEngine(new FakeClock(1_000_000), { adapter });
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    const port = await freePort();
    const server = new LugnDisplayServer({
      host: '127.0.0.1',
      port,
      hubs: [{ id: 'bed', role: 'bed', token, castHost: '127.0.0.1' }],
      capabilities: new CapabilityRegistry(engine),
      scenes: [...engine.scenes.values()],
      stateProvider: () => engine.state,
      stateStream: engine.stream,
    });
    await server.start();
    cleanups.push(async () => {
      releaseDispatch?.();
      await server.stop();
      engine.dispose();
    });
    const origin = `http://127.0.0.1:${port}`;
    const sceneUrl = `${origin}/k/${token}/display-api/scene`;

    // Without the snapshot header, the response keeps its compact shape and
    // returns while the slow lamp adapter is still in flight.
    const plain = await fetch(sceneUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
      },
      body: JSON.stringify({ sceneId: 'scene.cozy' }),
    });
    expect(plain.status).toBe(200);
    const plainBody = (await plain.json()) as Record<string, unknown>;
    expect(plainBody).toEqual({
      sceneRevision: engine.state.lighting.sceneRevision,
    });
    expect(dispatched.length).toBeGreaterThan(0);
    expect(
      engine.state.commands.some((command) => command.status === 'pending'),
    ).toBe(true);

    // With x-lugn-snapshot: 1, the response carries the fresh snapshot so the
    // Hub can show awaiting-lamps truth without a second GET round-trip.
    const withSnapshot = await fetch(sceneUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        'x-lugn-snapshot': '1',
      },
      body: JSON.stringify({ sceneId: 'scene.movie' }),
    });
    expect(withSnapshot.status).toBe(200);
    const body = (await withSnapshot.json()) as {
      sceneRevision: number;
      snapshot?: {
        state: {
          lighting: { currentScene: string; sceneRevision: number };
          commands: Array<{ revision: number; status: string }>;
        };
      };
    };
    expect(body.snapshot?.state.lighting.currentScene).toBe('scene.movie');
    expect(body.snapshot?.state.lighting.sceneRevision).toBe(
      body.sceneRevision,
    );
    expect(
      body.snapshot?.state.commands.some(
        (command) =>
          command.revision === body.sceneRevision &&
          command.status === 'pending',
      ),
    ).toBe(true);
    releaseDispatch?.();
  });
});
