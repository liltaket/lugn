import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../src/runtime/icloud-shared-album.js';
import { createPhotoFrame } from '../src/runtime/photo-frame.js';
import { PhotoLibrary } from '../src/runtime/photo-library.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function cacheDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'photo-frame-stop-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A server that accepts every request and never answers it. */
async function silentServer(): Promise<{
  url: string;
  connections: Socket[];
}> {
  const connections: Socket[] = [];
  const server: Server = createServer(() => undefined);
  server.on('connection', (socket) => connections.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/photo`, connections };
}

describe('stopping the photo frame', () => {
  it('aborts an album read that iCloud never answers', async () => {
    const warn = vi.fn();
    const signals: AbortSignal[] = [];
    const fetcher: FetchLike = (_input, init) => {
      signals.push(init!.signal!);
      return new Promise((_resolve, reject) =>
        init!.signal!.addEventListener('abort', () =>
          reject(init!.signal!.reason),
        ),
      );
    };
    const library = createPhotoFrame(
      {
        albumUrl: 'https://photos.icloud.com/shared/album/ABCDEFGH12345678',
        refreshMinutes: 30,
        maxPhotos: 10,
        cacheDir: await cacheDir(),
        intelligence: { enabled: false },
      },
      { fetch: fetcher, warn },
    );
    await library.start();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);

    await library.dispose();

    expect(signals[0]!.aborted).toBe(true);
    // Stopping is not a failed refresh.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('refresh failed'),
    );
  });

  it('closes the connection of a picture download that never answers', async () => {
    const server = await silentServer();
    const warn = vi.fn();
    const library = new PhotoLibrary({
      cacheDir: await cacheDir(),
      list: async () => ({
        title: 'T',
        truncated: false,
        photos: [
          {
            id: 'a',
            url: server.url,
            version: 'v1',
            width: 1536,
            height: 2048,
            takenAt: 0,
            utcOffsetSeconds: 0,
            latitude: null,
            longitude: null,
          },
        ],
      }),
      download: async (url, signal) =>
        new Uint8Array(await (await fetch(url, { signal })).arrayBuffer()),
      process: async () => {
        throw new Error('not reached');
      },
      place: () => null,
      warn,
    });
    await library.start();
    await vi.waitFor(() => expect(server.connections).toHaveLength(1));
    const connection = server.connections[0]!;
    const closed = new Promise<void>((resolve) =>
      connection.once('close', () => resolve()),
    );

    await library.dispose();

    await closed;
    expect(connection.destroyed).toBe(true);
    // Stopping is not a failed picture.
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('skipped one picture'),
    );
  });
});
