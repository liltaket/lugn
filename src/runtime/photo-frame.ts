import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  readCapped,
  readSharedAlbum,
  type FetchLike,
} from './icloud-shared-album.js';
import {
  PhotoLibrary,
  type CountryLookup,
  type PhotoProcessor,
  type PlaceLookup,
} from './photo-library.js';
import { PhotoInsight } from './photo-intel/insight.js';

// The sensor shares this machine: one libvips thread, no operation cache.
sharp.concurrency(1);
sharp.cache(false);

/** Largest picture Apple serves for a browser is a few MB; refuse more. */
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Landscape fills the 1024 px width; portrait keeps a little over the 600 px height. */
const LANDSCAPE_WIDTH = 1024;
const PORTRAIT_HEIGHT = 640;
const MAX_PLACE_DISTANCE_KM = 30;
const KM_PER_DEGREE = 111.32;
/** Places are bucketed in squares of this size; a lookup reads a handful. */
const PLACE_CELL_DEGREES = 0.5;

export type PhotoFrameConfig = {
  albumUrl: string;
  cacheDir: string;
  refreshMinutes: number;
  maxPhotos: number;
  /** The photo brain's results and smarter grouping; absent means the defaults. */
  intelligence?: {
    enabled: boolean;
    home?: { lat: number; lon: number };
  };
};

/** The share of a picture's width and height that counts as one of its corners. */
const CORNER_WIDTH = 0.3;
const CORNER_HEIGHT = 0.25;

/**
 * How bright the picture is in its upper right, lower right and lower left
 * corner, 0–99: where a Hub puts the clock, the name and the music widget, so
 * it can shade each corner as much as that picture needs. Measured once.
 */
export async function measureCorners(
  source: Uint8Array,
): Promise<[number, number, number]> {
  const size = 64;
  const { data } = await sharp(source, {
    failOn: 'error',
    limitInputPixels: 40_000_000,
  })
    .rotate()
    .resize(size, size, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const cols = Math.round(size * CORNER_WIDTH);
  const rows = Math.round(size * CORNER_HEIGHT);
  const mean = (left: number, top: number): number => {
    let sum = 0;
    for (let y = top; y < top + rows; y += 1)
      for (let x = left; x < left + cols; x += 1) sum += data[y * size + x]!;
    return Math.round((sum / (cols * rows) / 255) * 99);
  };
  return [
    mean(size - cols, 0),
    mean(size - cols, size - rows),
    mean(0, size - rows),
  ];
}

/** Each picture is scaled once, here, so a Hub never decodes more than it shows. */
export const processPhoto: PhotoProcessor = async (source) => {
  const image = sharp(source, {
    failOn: 'error',
    limitInputPixels: 40_000_000,
  }).rotate();
  const meta = await image.metadata();
  const upright = (meta.orientation ?? 1) >= 5;
  const width = (upright ? meta.height : meta.width) ?? 0;
  const height = (upright ? meta.width : meta.height) ?? 0;
  if (width <= 0 || height <= 0) throw new Error('unreadable image size');
  const landscape = width >= height;
  const main = await image
    .clone()
    .resize(
      landscape
        ? { width: LANDSCAPE_WIDTH, withoutEnlargement: true }
        : { height: PORTRAIT_HEIGHT, withoutEnlargement: true },
    )
    .jpeg({ quality: 80 })
    .toBuffer({ resolveWithObject: true });
  // A tiny, already blurred copy; the page scales it up behind a picture that
  // does not fill the screen, so no blur is ever computed on a Hub.
  const backdrop = await image
    .clone()
    .resize(192, 112, { fit: 'cover' })
    .blur(8)
    .jpeg({ quality: 60 })
    .toBuffer();
  return {
    main: main.data,
    backdrop,
    width: main.info.width,
    height: main.info.height,
    corners: await measureCorners(main.data),
  };
};

type PlaceRow = { name: string; lat: number; lon: number; country: string };

const placeCell = (degrees: number): number =>
  Math.floor(degrees / PLACE_CELL_DEGREES);
const cellKey = (y: number, x: number): number => y * 10_000 + x;

type PlaceLookups = { place: PlaceLookup; country: CountryLookup };

/**
 * Builds the lookups one line of the list at a time. Every picture with a
 * position is looked up again on each album refresh, on the thread that runs
 * the room, so a lookup must not read the whole list: places are bucketed.
 */
class PlaceIndex {
  private readonly rows: PlaceRow[] = [];
  private readonly cells = new Map<number, number[]>();

  addLine(line: string): void {
    if (!line || line.startsWith('#')) return;
    const [name, lat, lon, country] = line.split('\t');
    const latitude = Number(lat);
    const longitude = Number(lon);
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude))
      return;
    const index = this.rows.length;
    this.rows.push({
      name,
      lat: latitude,
      lon: longitude,
      country: /^[A-Z]{2}$/.test(country?.trim() ?? '') ? country!.trim() : '',
    });
    const key = cellKey(placeCell(latitude), placeCell(longitude));
    const cell = this.cells.get(key);
    if (cell) cell.push(index);
    else this.cells.set(key, [index]);
  }

  lookups(): PlaceLookups {
    const { rows, cells } = this;
    const nearest = (latitude: number, longitude: number): PlaceRow | null => {
      const scale = Math.cos((latitude * Math.PI) / 180);
      // With a margin, so rounding cannot leave out a place at exactly the limit.
      const reach = MAX_PLACE_DISTANCE_KM / KM_PER_DEGREE + 1e-9;
      // Near a pole the reach spans every longitude.
      const across = scale > 0 ? reach / scale : 360;
      const west = placeCell(Math.max(-180, longitude - across));
      const east = placeCell(Math.min(180, longitude + across));
      const north = placeCell(latitude + reach);
      let best = -1;
      let bestDistance = Infinity;
      for (let y = placeCell(latitude - reach); y <= north; y += 1)
        for (let x = west; x <= east; x += 1)
          for (const index of cells.get(cellKey(y, x)) ?? []) {
            const row = rows[index]!;
            const dy = (row.lat - latitude) * KM_PER_DEGREE;
            const dx = (row.lon - longitude) * KM_PER_DEGREE * scale;
            const distance = Math.hypot(dx, dy);
            // Of two equally near places the first listed wins.
            if (
              distance < bestDistance ||
              (distance === bestDistance && index < best)
            ) {
              best = index;
              bestDistance = distance;
            }
          }
      return bestDistance <= MAX_PLACE_DISTANCE_KM ? rows[best]! : null;
    };
    return {
      place: (latitude, longitude) =>
        nearest(latitude, longitude)?.name ?? null,
      country: (latitude, longitude) => {
        const near = nearest(latitude, longitude);
        return near ? near.country || null : null;
      },
    };
  }
}

export function loadPlaces(path: string): PlaceLookups {
  const index = new PlaceIndex();
  for (const line of readFileSync(path, 'utf8').split('\n'))
    index.addLine(line);
  return index.lookups();
}

/** Lines parsed between two turns of the event loop while loading places. */
const PLACE_LINES_PER_TURN = 2_000;

/**
 * `loadPlaces` without holding up the room: the file is read asynchronously
 * and parsed a slice at a time, with a turn of the event loop between slices
 * (the whole list takes over a second on a Raspberry Pi 3B).
 */
export async function loadPlacesInTurns(path: string): Promise<PlaceLookups> {
  const lines = (await readFile(path, 'utf8')).split('\n');
  const index = new PlaceIndex();
  for (let at = 0; at < lines.length; at += 1) {
    if (at > 0 && at % PLACE_LINES_PER_TURN === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));
    index.addLine(lines[at]!);
  }
  return index.lookups();
}

/**
 * The photo frame's place lookups. Nothing is read until `ready()`, which
 * loads the list once; a missing or unreadable list is reported once and
 * leaves pictures without place names.
 */
export function createPlaces(
  warn?: (message: string) => void,
  path: string | undefined = findPlacesFile(),
): PlaceLookups & { ready(): Promise<void> } {
  let lookups: PlaceLookups | undefined;
  let loading: Promise<void> | undefined;
  return {
    ready: () =>
      (loading ??= (async () => {
        if (!path) {
          warn?.('photo frame: data/places.tsv not found; no place names');
          return;
        }
        try {
          lookups = await loadPlacesInTurns(path);
        } catch (error) {
          warn?.(
            `photo frame: data/places.tsv could not be read (${error instanceof Error ? error.message : String(error)}); no place names`,
          );
        }
      })()),
    place: (latitude, longitude) => lookups?.place(latitude, longitude) ?? null,
    country: (latitude, longitude) =>
      lookups?.country(latitude, longitude) ?? null,
  };
}

export function loadPlaceLookup(path: string): PlaceLookup {
  return loadPlaces(path).place;
}

function findPlacesFile(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, '../../data/places.tsv'),
    resolve(process.cwd(), 'data/places.tsv'),
  ]) {
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile())
      return candidate;
  }
  return undefined;
}

export function createPhotoFrame(
  config: PhotoFrameConfig,
  options: {
    fetch?: FetchLike;
    warn?: (message: string) => void;
    log?: (message: string) => void;
  } = {},
): PhotoLibrary {
  const fetcher: FetchLike =
    options.fetch ?? ((input, init) => fetch(input, init));
  // The list of places is read once the first album listing has arrived,
  // not at startup, and before any picture of it needs a name.
  const places = createPlaces(options.warn);
  const intelligence = config.intelligence ?? { enabled: true };
  const holder: { library?: PhotoLibrary } = {};
  const insight = new PhotoInsight({
    cacheDir: config.cacheDir,
    enabled: intelligence.enabled,
    ...(intelligence.home ? { home: intelligence.home } : {}),
    readPhoto: async (id) => (await holder.library?.readMain(id)) ?? null,
    ...(options.log ? { log: options.log } : {}),
    ...(options.warn ? { warn: options.warn } : {}),
  });
  const library = new PhotoLibrary({
    insight,
    brainEnabled: intelligence.enabled,
    cacheDir: config.cacheDir,
    refreshMs: config.refreshMinutes * 60_000,
    maxPhotos: config.maxPhotos,
    list: async (signal) => {
      const listing = await readSharedAlbum(config.albumUrl, fetcher, signal);
      await places.ready();
      return listing;
    },
    download: async (url, signal) => {
      const response = await fetcher(url, {
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        ]),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      return readCapped(response, MAX_DOWNLOAD_BYTES);
    },
    process: processPhoto,
    measure: measureCorners,
    pauseMs: 300,
    ...(options.log ? { log: options.log } : {}),
    place: places.place,
    country: places.country,
    ...(options.warn ? { warn: options.warn } : {}),
  });
  holder.library = library;
  return library;
}
