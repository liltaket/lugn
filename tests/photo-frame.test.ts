import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../src/core/clock.js';
import {
  AlbumError,
  parseAlbumToken,
  parseBinaryPlistReals,
  readCapped,
  readSharedAlbum,
  type AlbumListing,
  type AlbumPhoto,
  type FetchLike,
} from '../src/runtime/icloud-shared-album.js';
import {
  createPhotoFrame,
  loadPlaceLookup,
  measureCorners,
  processPhoto,
} from '../src/runtime/photo-frame.js';
import {
  DEFAULT_MAX_PHOTOS,
  PhotoLibrary,
  photoId,
  type PhotoInsightLike,
  type PhotoLibraryOptions,
} from '../src/runtime/photo-library.js';

// A binary plist with lat 55.52987 and lon 13.3773, as Apple stores a location.
const LOCATION =
  'YnBsaXN0MDDUAQIDBAUGBwhTYWx0U2xhdFNsb25Vc3BlZWQjQFLzMzMzMzMjQEvD0se4kNYjQCrBLXcxj8UjP+zMzMzMzM0IERUZHSMsNT4AAAAAAAABAQAAAAAAAAAJAAAAAAAAAAAAAAAAAAAARw==';
const LINK = 'https://photos.icloud.com/shared/album/ABCDEFGH12345678';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function tempDir(prefix = 'photo-frame-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('shared album link', () => {
  it('accepts the CloudKit link forms and rejects legacy and foreign links', () => {
    expect(parseAlbumToken(LINK)).toBe('ABCDEFGH12345678');
    expect(parseAlbumToken(`${LINK}/`)).toBe('ABCDEFGH12345678');
    expect(
      parseAlbumToken('https://share.icloud.com/photos/ABCDEFGH12345678'),
    ).toBe('ABCDEFGH12345678');
    for (const bad of [
      'https://www.icloud.com/sharedalbum/#B0aGZNnr3Gkl',
      'http://photos.icloud.com/shared/album/ABCDEFGH12345678',
      'https://evil.example/shared/album/ABCDEFGH12345678',
      'https://photos.icloud.com.evil.example/shared/album/ABCDEFGH12345678',
    ])
      expect(() => parseAlbumToken(bad)).toThrow(AlbumError);
  });
  it('reads the location blob and nothing else', () => {
    const parsed = parseBinaryPlistReals(Buffer.from(LOCATION, 'base64'));
    expect(parsed.get('lat')).toBeCloseTo(55.52987, 5);
    expect(parsed.get('lon')).toBeCloseTo(13.3773, 4);
    expect(parseBinaryPlistReals(Buffer.from('not a plist'))).toEqual(
      new Map(),
    );
    expect(parseBinaryPlistReals(Buffer.alloc(200, 1))).toEqual(new Map());
  });
});

function json(body: unknown, status = 200) {
  return {
    ok: status < 400,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
    arrayBuffer: async () =>
      new TextEncoder().encode(JSON.stringify(body)).buffer as ArrayBuffer,
  };
}
const fields = (record: unknown) =>
  (record as { fields: Record<string, unknown> }).fields;
const photoRecords = (name: string) => [
  {
    recordName: `asset-${name}`,
    recordType: 'CPLAsset',
    fields: {
      masterRef: { value: { recordName: `master-${name}` } },
      assetDate: { value: 1_793_770_126_083 },
      timeZoneOffset: { value: 3600 },
      locationEnc: { value: LOCATION },
    },
  },
  {
    recordName: `master-${name}`,
    recordType: 'CPLMaster',
    fields: {
      itemType: { value: 'public.heic' },
      resJPEGMedRes: {
        value: { downloadURL: 'https://cvws.icloud-content.com/B/x/${f}?e=1' },
      },
      resJPEGMedFileType: { value: 'public.jpeg' },
      resJPEGMedWidth: { value: 1536 },
      resJPEGMedHeight: { value: 2048 },
    },
  },
];
function albumFetch(
  records: unknown[],
  partition = 'https://p123-ckdatabasews.icloud.com:443',
  page: Record<string, unknown> = {},
) {
  const calls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    calls.push(url);
    if (url.endsWith('/records/resolve'))
      return json({
        results: [
          {
            databaseScope: 'SHARED',
            zoneID: { zoneName: 'SharedCollection-1' },
            anonymousPublicAccess: {
              token: 'tok',
              databasePartition: partition,
            },
            share: { fields: { 'cloudkit.title': { value: 'Test' } } },
          },
        ],
      });
    return json({ records, ...page });
  };
  return { fetcher, calls };
}

describe('readSharedAlbum', () => {
  it('lists photos with date, offset, size and location, skipping videos', async () => {
    const video = photoRecords('v');
    fields(video[1])['itemType'] = { value: 'com.apple.quicktime-movie' };
    const { fetcher, calls } = albumFetch([...photoRecords('a'), ...video]);
    const album = await readSharedAlbum(LINK, fetcher);
    expect(album.title).toBe('Test');
    expect(album.photos).toHaveLength(1);
    expect(album.photos[0]).toMatchObject({
      id: 'asset-a',
      width: 1536,
      height: 2048,
      takenAt: 1_793_770_126_083,
      utcOffsetSeconds: 3600,
    });
    expect(album.photos[0]!.latitude).toBeCloseTo(55.52987, 4);
    expect(album.photos[0]!.url).toContain('/photo.jpg?e=1');
    expect(calls[1]).toContain('p123-ckdatabasews.icloud.com');
  });
  it('offers the full-size original next to the browser rendition', async () => {
    const records = photoRecords('a');
    Object.assign(fields(records[1]), {
      resOriginalRes: {
        value: { downloadURL: 'https://cvws.icloud-content.com/B/o/${f}?e=2' },
      },
      resOriginalFileType: { value: 'public.heic' },
      resOriginalWidth: { value: 4032 },
      resOriginalHeight: { value: 3024 },
    });
    const album = await readSharedAlbum(LINK, albumFetch(records).fetcher);
    const renditions = album.photos[0]!.renditions!;
    expect(renditions.map((r) => r.kind)).toEqual(['jpeg', 'original']);
    expect(renditions[1]).toMatchObject({
      width: 4032,
      height: 3024,
      type: 'public.heic',
    });
    expect(renditions[1]!.url).toContain('/photo.jpg?e=2');
    // The asset's own upright full rendition wins over the master's original.
    Object.assign(fields(records[0]), {
      resJPEGFullRes: {
        value: { downloadURL: 'https://cvws.icloud-content.com/B/f/${f}' },
      },
      resJPEGFullFileType: { value: 'public.heic' },
      resJPEGFullWidth: { value: 3024 },
      resJPEGFullHeight: { value: 4032 },
    });
    const upright = await readSharedAlbum(LINK, albumFetch(records).fetcher);
    expect(upright.photos[0]!.renditions![1]).toMatchObject({
      width: 3024,
      height: 4032,
    });
    // A picture without an original still lists its browser rendition.
    const plain = await readSharedAlbum(
      LINK,
      albumFetch(photoRecords('b')).fetcher,
    );
    expect(plain.photos[0]!.renditions).toHaveLength(1);
  });
  it('refuses a partition or download host that is not Apple’s', async () => {
    await expect(
      readSharedAlbum(LINK, albumFetch([], 'https://evil.example').fetcher),
    ).rejects.toMatchObject({ code: 'unexpected_response' });
    const records = photoRecords('a');
    fields(records[1])['resJPEGMedRes'] = {
      value: { downloadURL: 'https://evil.example/x/${f}' },
    };
    const album = await readSharedAlbum(LINK, albumFetch(records).fetcher);
    expect(album.photos).toHaveLength(0);
  });
  it('explains an album without a public link', async () => {
    const fetcher: FetchLike = async () =>
      json({ results: [{ requireAppleLogin: true }] });
    await expect(readSharedAlbum(LINK, fetcher)).rejects.toMatchObject({
      code: 'not_public',
    });
  });
});

describe('hostile input', () => {
  it('survives a plist whose dictionary size lies', () => {
    const real = Buffer.from(LOCATION, 'base64');
    // The dictionary marker claims 0xFFFF entries.
    const hostile = Buffer.from(real);
    const dictAt = hostile.indexOf(0xd4, 8);
    hostile[dictAt] = 0xdf;
    const evil = Buffer.concat([
      hostile.subarray(0, dictAt + 1),
      Buffer.from([0x11, 0xff, 0xff]),
      hostile.subarray(dictAt + 1),
    ]);
    const started = Date.now();
    expect(parseBinaryPlistReals(evil).size).toBe(0);
    expect(Date.now() - started).toBeLessThan(200);
    expect(parseBinaryPlistReals(Buffer.alloc(5000, 7)).size).toBe(0);
  });
  it('never follows a redirect and rejects odd ports and hosts', async () => {
    const seen: Array<string | undefined> = [];
    const { fetcher } = albumFetch(photoRecords('a'));
    const wrapped: FetchLike = async (url, init) => {
      seen.push(init?.redirect);
      return fetcher(url, init);
    };
    await readSharedAlbum(LINK, wrapped);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((redirect) => redirect === 'error')).toBe(true);
    await expect(
      readSharedAlbum(
        LINK,
        albumFetch([], 'https://p123-ckdatabasews.icloud.com:8443').fetcher,
      ),
    ).rejects.toMatchObject({ code: 'unexpected_response' });
    const records = photoRecords('a');
    for (const bad of [
      'https://cvws.icloud.com/x/${f}',
      'https://cvws.icloud-content.com:8443/x/${f}',
      'https://user@cvws.icloud-content.com/x/${f}',
      'https://icloud-content.com.evil.example/x/${f}',
    ]) {
      fields(records[1])['resJPEGMedRes'] = { value: { downloadURL: bad } };
      expect(
        (await readSharedAlbum(LINK, albumFetch(records).fetcher)).photos,
      ).toHaveLength(0);
    }
  });
  it('stops reading a response at the byte cap', async () => {
    const chunk = new Uint8Array(1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    await expect(readCapped({ ...json(''), body }, 10_000)).rejects.toThrow(
      'too large',
    );
  });
  it('reports a listing cut short by the page limit', async () => {
    const { fetcher } = albumFetch([], undefined, {
      continuationMarker: 'more',
    });
    expect((await readSharedAlbum(LINK, fetcher)).truncated).toBe(true);
  });
});

const jpeg = new Uint8Array([255, 216, 255, 217]);
const photo = (
  id: string,
  takenAt: number,
  extra: Partial<AlbumPhoto> = {},
): AlbumPhoto => ({
  id,
  url: `https://cvws.icloud-content.com/${id}`,
  version: 'v1',
  width: 1536,
  height: 2048,
  takenAt,
  utcOffsetSeconds: 3600,
  latitude: 55.528_765,
  longitude: 13.377_321,
  ...extra,
});
const album = (...photos: AlbumPhoto[]): AlbumListing => ({
  title: 'T',
  truncated: false,
  photos,
});
/** Photo libraries on one cache directory and one album the test changes. */
async function libraries(over: Partial<PhotoLibraryOptions> = {}) {
  const dir = await tempDir();
  const state = { listing: album(), lists: 0 };
  const downloads: string[] = [];
  const make = (extra: Partial<PhotoLibraryOptions> = {}) => {
    const library = new PhotoLibrary({
      cacheDir: dir,
      list: async () => {
        state.lists += 1;
        return state.listing;
      },
      download: async (url) => {
        downloads.push(url);
        return jpeg;
      },
      process: async () => ({
        main: jpeg,
        backdrop: jpeg,
        width: 450,
        height: 600,
      }),
      place: () => 'Svedala',
      setTimer: () => ({}),
      ...over,
      ...extra,
    });
    cleanups.push(() => library.dispose());
    return library;
  };
  return { dir, state, downloads, make, library: make() };
}
/** An insight that has learned nothing. */
const quietInsight = (over: Partial<PhotoInsightLike> = {}) => ({
  start: async () => undefined,
  sync: () => undefined,
  decorate: () => ({
    extras: [{}],
    trips: [],
    people: [],
    scenes: {},
    ai: false,
  }),
  revision: () => '0',
  subscribe: () => () => undefined,
  dispose: () => undefined,
  ...over,
});
const ids = (library: PhotoLibrary) =>
  library.snapshot().photos.map((p) => p.id);

describe('PhotoLibrary', () => {
  it('downloads each new photo once, with the local date and place', async () => {
    const { library, downloads, state } = await libraries();
    await library.start();
    state.listing = album(photo('a', 1_793_770_126_083));
    await library.refresh();
    await library.refresh();
    expect(downloads).toHaveLength(1);
    const { photos, revision } = library.snapshot();
    expect(photos).toEqual([
      {
        id: photoId('a:v1'),
        w: 450,
        h: 600,
        date: '2026-11-04',
        place: 'Svedala',
        t: 1_793_770_126_083,
        lat: 55.53,
        lon: 13.38,
        cc: null,
      },
    ]);
    expect(revision).not.toBe('');
    expect(JSON.stringify(photos)).not.toContain('icloud');
    expect(Array.from((await library.read(photoId('a:v1'), 'main'))!)).toEqual(
      Array.from(jpeg),
    );
    expect((await library.read(photoId('a:v1'), 'backdrop'))?.byteLength).toBe(
      4,
    );
    expect(await library.read('x'.repeat(24), 'main')).toBeNull();
    expect(await library.read('../../etc/passwd', 'main')).toBeNull();
  });
  it('keeps the cache when the listing fails or comes back empty', async () => {
    const { library, state } = await libraries();
    await library.start();
    state.listing = album(photo('a', 1));
    await library.refresh();
    state.listing = album();
    await library.refresh();
    await library.refresh();
    expect(library.snapshot().photos).toHaveLength(1);
    await library.refresh(); // the third empty answer is believed
    expect(library.snapshot().photos).toHaveLength(0);
  });
  it('removes pictures that left the album and files nobody lists', async () => {
    const { library, state, dir } = await libraries();
    await library.start();
    state.listing = album(photo('a', 2), photo('b', 1));
    await library.refresh();
    state.listing = album(photo('b', 1));
    await library.refresh();
    expect(ids(library)).toEqual([photoId('b:v1')]);
    expect((await readdir(dir)).sort()).toEqual(
      [
        `${photoId('b:v1')}.bg.jpg`,
        `${photoId('b:v1')}.jpg`,
        'index.json',
      ].sort(),
    );
  });
  it('skips one failing picture and keeps the rest, newest first, capped', async () => {
    let n = 0;
    const { library, state } = await libraries({
      maxPhotos: 2,
      process: async () => {
        n += 1;
        if (n === 1) throw new Error('bad picture');
        return { main: jpeg, backdrop: jpeg, width: 1, height: 1 };
      },
    });
    await library.start();
    state.listing = album(photo('old', 1), photo('new', 3), photo('mid', 2));
    await library.refresh();
    expect(ids(library)).toEqual([photoId('mid:v1')]);
    await library.refresh(); // the failed one is tried again
    expect(ids(library)).toEqual([photoId('new:v1'), photoId('mid:v1')]);
  });
  it('keeps its cache when the listing throws, and warns about a cut-short album', async () => {
    const warnings: string[] = [];
    let fail = false;
    let truncated = false;
    const { library } = await libraries({
      warn: (message) => warnings.push(message),
      list: async () => {
        if (fail) throw new Error('offline');
        return { ...album(photo('a', 1)), truncated };
      },
    });
    await library.start();
    await library.refresh();
    fail = true;
    await library.refresh();
    expect(library.snapshot().photos).toHaveLength(1);
    expect(library.status().lastError).toBe('offline');
    fail = false;
    truncated = true;
    await library.refresh();
    expect(warnings.some((w) => w.includes('longer than what is read'))).toBe(
      true,
    );
    expect(library.status().lastError).toBeNull();
  });
  it('fetches an edited picture again under a new id', async () => {
    const { library, downloads, state } = await libraries();
    await library.start();
    state.listing = album(photo('a', 1));
    await library.refresh();
    const first = ids(library)[0];
    state.listing = album(photo('a', 1, { version: 'v2' }));
    await library.refresh();
    expect(downloads).toHaveLength(2);
    expect(ids(library)[0]).not.toBe(first);
  });
  it('does not fail to start when the cache directory is unusable', async () => {
    const warnings: string[] = [];
    const { library } = await libraries({
      cacheDir: '/proc/definitely/not/writable',
      warn: (message) => warnings.push(message),
    });
    await expect(library.start()).resolves.toBeUndefined();
    expect(library.snapshot().photos).toEqual([]);
    expect(warnings.some((w) => w.includes('cache unavailable'))).toBe(true);
  });
  it('survives a restart from its index', async () => {
    const { library, state, make } = await libraries();
    await library.start();
    state.listing = album(photo('a', 1));
    await library.refresh();
    const second = make({ list: async () => album(), place: () => null });
    await second.start();
    expect(second.snapshot().photos).toHaveLength(1);
  });
});

describe('processing and places', () => {
  const solid = (width: number, height: number, background: string) =>
    sharp({ create: { width, height, channels: 3, background } })
      .jpeg()
      .toBuffer();
  const placesFile = async (rows: string) => {
    const file = join(await tempDir('lugn-places-'), 'places.tsv');
    await writeFile(file, rows);
    return file;
  };
  const bundledPlaces = () =>
    loadPlaceLookup(new URL('../data/places.tsv', import.meta.url).pathname);

  it('scales a landscape to 1024 wide and a portrait to 640 high, with a small backdrop', async () => {
    const l = await processPhoto(await solid(2048, 1536, '#468'));
    expect([l.width, l.height]).toEqual([1024, 768]);
    expect((await sharp(l.backdrop).metadata()).width).toBe(192);
    const p = await processPhoto(await solid(1536, 2048, '#864'));
    expect([p.width, p.height]).toEqual([480, 640]);
    await expect(processPhoto(new Uint8Array([1, 2, 3]))).rejects.toThrow();
  });
  it('names the nearest place only when one is close', () => {
    const place = bundledPlaces();
    expect(place(55.52987, 13.3773)).toBe('Svedala');
    expect(place(0, -30)).toBeNull();
  });
  it('finds what reading the whole list would find, also at the edges', async () => {
    // A fixed spread: ordinary places, both sides of the date line, the poles,
    // cell borders and two places in the same spot.
    const rows: Array<[string, number, number]> = [
      ['first twin', 10, 10],
      ['second twin', 10, 10],
    ];
    let seed = 1;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2 ** 31;
    const centres = [
      [59.5, 18],
      [0, 0],
      [-0.5, -0.5],
      [10, 179.9],
      [10, -179.9],
      [89.9, 40],
      [-89.9, -40],
    ] as const;
    const near = (lat: number, lon: number, spread: number) =>
      [
        Math.max(-90, Math.min(90, lat + (random() - 0.5) * spread)),
        Math.max(-180, Math.min(180, lon + (random() - 0.5) * (spread + 1))),
      ] as const;
    for (const [lat, lon] of centres)
      for (let i = 0; i < 120; i += 1)
        rows.push([`p${rows.length}`, ...near(lat, lon, 2)]);
    const place = loadPlaceLookup(
      await placesFile(rows.map((row) => `${row.join('\t')}\tSE`).join('\n')),
    );
    const everyRow = (latitude: number, longitude: number) => {
      const scale = Math.cos((latitude * Math.PI) / 180);
      let best: string | null = null;
      let bestDistance = Infinity;
      for (const [name, lat, lon] of rows) {
        const distance = Math.hypot(
          (lon - longitude) * 111.32 * scale,
          (lat - latitude) * 111.32,
        );
        if (distance < bestDistance) [best, bestDistance] = [name, distance];
      }
      return bestDistance <= 30 ? best : null;
    };
    let found = 0;
    for (const [lat, lon] of centres)
      for (let i = 0; i < 300; i += 1) {
        const at = near(lat, lon, 3);
        const expected = everyRow(...at);
        if (expected) found += 1;
        expect(place(...at), at.join(', ')).toBe(expected);
      }
    expect(found).toBeGreaterThan(500);
    expect(place(10, 10)).toBe('first twin');
    expect(place(90, 0)).toBe(everyRow(90, 0));
  });
  it('keeps a place at exactly the limit, where rounding could miss it', async () => {
    // Near a pole, 30 km from the query and just across a cell border.
    const latitude = -89.95661000481999;
    const file = await placesFile(`edge\t${latitude}\t180\tSE`);
    expect(loadPlaceLookup(file)(latitude, -175.8616016608909)).toBe('edge');
  });
  it('looks up a whole album of places without holding Lugn up', () => {
    const place = bundledPlaces();
    const started = performance.now();
    for (let i = 0; i < 1000; i += 1) place(59.33 + i / 10_000, 18.06);
    // Reading the whole list takes seconds here, and tens of seconds on a Pi.
    expect(performance.now() - started).toBeLessThan(750);
  });
});

describe('PhotoLibrary with insight', () => {
  let lastPhotos: Array<{ id: string; cc: string | null; details?: unknown }> =
    [];
  function fakeInsight() {
    const seen: string[][] = [];
    const listeners = new Set<() => void>();
    let version = 0;
    return {
      seen,
      bump: () => {
        version += 1;
        for (const listener of listeners) listener();
      },
      insight: quietInsight({
        sync: (photos) => {
          seen.push(photos.map((p) => p.id));
          lastPhotos = photos;
        },
        decorate: () => ({
          extras: lastPhotos.map((_, i) => ({
            nb: [[(i + 1) % lastPhotos.length, 90]] as Array<[number, number]>,
          })),
          trips: [
            { title: 'Skåne', from: '2026-11-04', to: '2026-11-05', cc: 'SE' },
          ],
          people: [{ id: 'p1', name: 'Anna' }],
          scenes: { beach: 'Stranden' },
          ai: true,
        }),
        revision: () => String(version),
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
    };
  }
  async function started(
    listing: AlbumListing,
    insight?: PhotoInsightLike,
  ): Promise<PhotoLibrary> {
    const { state, library } = await libraries({
      country: () => 'SE',
      ...(insight ? { insight } : {}),
    });
    state.listing = listing;
    await library.start();
    await library.refresh();
    return library;
  }

  it('adds the neighbours, trips and people to the listing and the country to each picture', async () => {
    const fake = fakeInsight();
    const library = await started(
      album(photo('a', 2_000), photo('b', 1_000)),
      fake.insight,
    );
    const listing = library.snapshot();
    expect(listing.photos).toHaveLength(2);
    expect(listing.photos[0]).toMatchObject({ cc: 'SE', nb: [[1, 90]] });
    expect(listing.trips).toHaveLength(1);
    expect(listing.people).toEqual([{ id: 'p1', name: 'Anna' }]);
    expect(listing.scenes).toEqual({ beach: 'Stranden' });
    expect(listing.ai).toBe(true);
    // Nothing private leaves in the listing: no file names, captions as such, or Apple data.
    expect(JSON.stringify(listing)).not.toMatch(/icloud|filename|IMG_/);
    expect(fake.seen.at(-1)).toHaveLength(2);
  });

  it('changes its revision when the insight changes, so the Hubs read the list again', async () => {
    const fake = fakeInsight();
    const library = await started(album(photo('a', 1_000)), fake.insight);
    const before = library.snapshot().revision;
    let notified = 0;
    library.subscribe(() => {
      notified += 1;
    });
    fake.bump();
    expect(library.snapshot().revision).not.toBe(before);
    expect(notified).toBe(1);
  });

  it('fills in what it has learned about a picture it already has, without downloading it again', async () => {
    const { state, downloads, make, library } = await libraries({
      country: () => 'SE',
    });
    state.listing = album(photo('a', 1_000));
    await library.start();
    await library.refresh();
    await library.dispose();
    state.listing = album(
      photo('a', 1_000, {
        details: {
          favorite: true,
          caption: 'Midsommar',
        } as NonNullable<AlbumPhoto['details']>,
      }),
    );
    const fake = fakeInsight();
    const second = make({ insight: fake.insight });
    await second.start();
    // The first start already hands what is cached to the analysis.
    expect(fake.seen[0]).toHaveLength(1);
    await second.refresh();
    expect(downloads).toHaveLength(1);
    expect(
      (lastPhotos[0] as { details?: { caption?: string } }).details?.caption,
    ).toBe('Midsommar');
  });

  it('works exactly as before without an insight', async () => {
    const library = await started(album(photo('a', 1_000)));
    expect(Object.keys(library.snapshot()).sort()).toEqual([
      'photos',
      'revision',
    ]);
    expect(library.peopleApi()).toBeUndefined();
  });
});

describe('corner brightness', () => {
  /** A 200 × 120 picture, dark except for a bright block in one corner. */
  async function picture(bright: 'tr' | 'br' | 'bl' | 'none') {
    const width = 200;
    const height = 120;
    const raw = Buffer.alloc(width * height * 3, 10);
    const paint = (x0: number, y0: number) => {
      for (let y = y0; y < y0 + 40; y += 1)
        for (let x = x0; x < x0 + 70; x += 1)
          raw.fill(245, (y * width + x) * 3, (y * width + x) * 3 + 3);
    };
    if (bright === 'tr') paint(width - 70, 0);
    if (bright === 'br') paint(width - 70, height - 40);
    if (bright === 'bl') paint(0, height - 40);
    return sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg()
      .toBuffer();
  }

  it('measures the upper right, lower right and lower left corner on their own', async () => {
    expect(
      (await measureCorners(await picture('none'))).every((n) => n < 10),
    ).toBe(true);
    const [tr, br, bl] = await measureCorners(await picture('tr'));
    expect(tr).toBeGreaterThan(80);
    expect(br).toBeLessThan(15);
    expect(bl).toBeLessThan(15);
    expect((await measureCorners(await picture('br')))[1]).toBeGreaterThan(80);
    expect((await measureCorners(await picture('bl')))[2]).toBeGreaterThan(80);
  });

  it('is part of every processed picture', async () => {
    const processed = await processPhoto(await picture('br'));
    expect(processed.corners).toHaveLength(3);
    expect(processed.corners![1]).toBeGreaterThan(80);
  });

  it('is measured afterwards for pictures cached before it existed, without a download', async () => {
    const { state, downloads, make, library } = await libraries();
    // Taken without a position.
    state.listing = album(
      photo('a', 1_000, { latitude: null, longitude: null }),
    );
    await library.start();
    await library.refresh();
    expect(library.snapshot().photos[0]).not.toHaveProperty('lu');
    await library.dispose();
    const second = make({ measure: async () => [11, 22, 33] });
    await second.start();
    await second.refresh();
    expect(second.snapshot().photos[0]?.lu).toEqual([11, 22, 33]);
    expect(downloads).toHaveLength(1);
    // Kept in the index, so a restart does not measure again.
    const third = make({
      measure: async () => {
        throw new Error('must not measure twice');
      },
    });
    await third.start();
    expect(third.snapshot().photos[0]?.lu).toEqual([11, 22, 33]);
  });
});

describe('PhotoLibrary at album scale', () => {
  it('keeps up to 5000 pictures unless told otherwise', () => {
    expect(DEFAULT_MAX_PHOTOS).toBe(5000);
  });

  it('writes and shows its progress every few new pictures, and only a full pass clears files', async () => {
    let processed = 0;
    const control: { stop?: () => void } = {};
    const { dir, state, make, library } = await libraries({
      checkpointEvery: 2,
      process: async () => {
        processed += 1;
        // The fifth new picture of the second pass never finishes: Lugn is
        // stopped mid-way.
        if (processed === 6) control.stop?.();
        return { main: jpeg, backdrop: jpeg, width: 1, height: 1 };
      },
    });
    control.stop = () => library.dispose();
    // A picture cached before, which is no longer in the album.
    state.listing = album(photo('gone', 99));
    await library.start();
    await library.refresh();
    const gone = photoId('gone:v1');
    const six = [1, 2, 3, 4, 5, 6];
    state.listing = album(...six.map((n) => photo(`p${n}`, 10 - n)));
    const seen: number[] = [];
    library.subscribe(() => seen.push(library.snapshot().photos.length));
    // Checkpoints after the 2nd and 4th new picture.
    await library.refresh();
    expect(seen).toEqual([3, 5]);
    // The picture that left stays (with its files) until a pass completes.
    const goneFiles = async () =>
      (await readdir(dir)).some((name) => name.startsWith(gone));
    expect(await goneFiles()).toBe(true);
    // A restart keeps the four pictures done, and carries on from there.
    const fresh = make();
    await fresh.start();
    expect(ids(fresh)).toEqual([
      ...[1, 2, 3, 4].map((n) => photoId(`p${n}:v1`)),
      gone,
    ]);
    await fresh.refresh();
    expect(ids(fresh)).toEqual(six.map((n) => photoId(`p${n}:v1`)));
    expect(await goneFiles()).toBe(false);
  });

  it('keeps full precision for this machine and a coarse position for the Hubs', async () => {
    const synced: Array<Array<{ lat: number | null }>> = [];
    const { state, library } = await libraries({
      insight: quietInsight({ sync: (photos) => void synced.push(photos) }),
    });
    state.listing = album(photo('a', 1));
    await library.start();
    await library.refresh();
    expect(library.snapshot().photos[0]).toMatchObject({
      lat: 55.53,
      lon: 13.38,
    });
    expect(synced.at(-1)?.[0]?.lat).toBe(55.528_765);
  });

  it("hands the photo brain the whole album with Lugn's own ids and fresh links", async () => {
    const clock = new FakeClock(1_763_900_000_000);
    const { state, library } = await libraries({ clock, maxPhotos: 1 });
    const rendition = (kind: 'jpeg' | 'original', w: number, h: number) => ({
      kind,
      url: `https://cvws.icloud-content.com/${kind[0]}`,
      width: w,
      height: h,
    });
    state.listing = {
      ...album(
        photo('old', 1),
        photo('new', 3, {
          version: 'v7',
          renditions: [
            rendition('jpeg', 1536, 2048),
            { ...rendition('original', 3024, 4032), type: 'public.heic' },
          ],
        }),
      ),
      title: 'Familjen',
    };
    await library.start();
    await library.refresh();
    expect(library.snapshot().photos).toHaveLength(1);
    const lists = state.lists;
    const brain = await library.albumForBrain();
    // Listed less than five minutes ago: no new read.
    expect(state.lists).toBe(lists);
    expect(brain).toMatchObject({
      schema: 1,
      title: 'Familjen',
      listedAt: clock.now(),
    });
    expect(brain.photos.map((p) => p.id)).toEqual([
      photoId('new:v7'),
      photoId('old:v1'),
    ]);
    expect(brain.photos[0]).toMatchObject({
      version: 'v7',
      takenAt: 3,
      utcOffsetSeconds: 3600,
      latitude: 55.528_765,
      longitude: 13.377_321,
    });
    expect(brain.photos[0]!.renditions.map((r) => r.kind)).toEqual([
      'jpeg',
      'original',
    ]);
    expect(brain.photos[1]!.renditions).toEqual([
      {
        kind: 'jpeg',
        url: 'https://cvws.icloud-content.com/old',
        width: 1536,
        height: 2048,
      },
    ]);
    // Older than five minutes: listed again, once for callers that arrive together.
    clock.advanceBy(5 * 60_000 + 1);
    await Promise.all([library.albumForBrain(), library.albumForBrain()]);
    expect(state.lists).toBe(lists + 1);
  });

  it('serves a listing a few minutes old when Apple fails, never an expired one', async () => {
    const clock = new FakeClock(1_000_000);
    let fail = false;
    const { library } = await libraries({
      clock,
      list: async () => {
        if (fail) throw new Error('offline');
        return album(photo('a', 1));
      },
    });
    await library.start();
    await expect(library.albumForBrain()).resolves.toMatchObject({
      listedAt: 1_000_000,
    });
    fail = true;
    clock.advanceBy(10 * 60_000);
    await expect(library.albumForBrain()).resolves.toMatchObject({
      listedAt: 1_000_000,
    });
    clock.advanceBy(6 * 60_000);
    await expect(library.albumForBrain()).rejects.toThrow('offline');
  });

  it('does not believe a single empty answer for the brain either', async () => {
    const clock = new FakeClock(1_000_000);
    const { state, library } = await libraries({ clock });
    state.listing = album(photo('a', 1));
    await library.start();
    await library.albumForBrain();
    state.listing = album();
    for (const expected of [1, 1, 0]) {
      clock.advanceBy(5 * 60_000 + 1);
      expect((await library.albumForBrain()).photos).toHaveLength(expected);
    }
  });

  it('offers the brain API only with an insight that is switched on', async () => {
    const insight = quietInsight({
      putIntel: async () => ({ accepted: 0, unknown: 0 }),
      labels: () => ({
        schema: 1 as const,
        people: [],
        decided: {},
        previous: {},
        not: {},
      }),
      brainState: () => ({ intelAt: null, pictures: 0, analysed: 0 }),
    });
    expect((await libraries()).library.brainApi()).toBeUndefined();
    expect(
      (await libraries({ insight, brainEnabled: false })).library.brainApi(),
    ).toBeUndefined();
    const { library } = await libraries({ insight });
    await library.start();
    expect(library.brainApi()?.state()).toMatchObject({
      revision: library.snapshot().revision,
      intelAt: null,
    });
  });
});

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
        albumUrl: LINK,
        refreshMinutes: 30,
        maxPhotos: 10,
        cacheDir: await tempDir('photo-frame-stop-'),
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
    // A server that accepts every request and never answers it.
    const connections: Socket[] = [];
    const server: Server = createServer(() => undefined);
    server.on('connection', (socket) => connections.push(socket));
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const { port } = server.address() as AddressInfo;
    const warn = vi.fn();
    const library = new PhotoLibrary({
      cacheDir: await tempDir('photo-frame-stop-'),
      list: async () =>
        album(photo('a', 0, { url: `http://127.0.0.1:${port}/photo` })),
      download: async (url, signal) =>
        new Uint8Array(await (await fetch(url, { signal })).arrayBuffer()),
      process: async () => {
        throw new Error('not reached');
      },
      place: () => null,
      warn,
    });
    await library.start();
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    const connection = connections[0]!;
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
