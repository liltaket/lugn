import { readFileSync, statSync } from 'node:fs';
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

export function loadPlaces(path: string): {
  place: PlaceLookup;
  country: CountryLookup;
} {
  const rows: PlaceRow[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [name, lat, lon, country] = line.split('\t');
    const latitude = Number(lat);
    const longitude = Number(lon);
    if (name && Number.isFinite(latitude) && Number.isFinite(longitude))
      rows.push({
        name,
        lat: latitude,
        lon: longitude,
        country: /^[A-Z]{2}$/.test(country?.trim() ?? '')
          ? country!.trim()
          : '',
      });
  }
  // Every picture with a position is looked up again on each album refresh,
  // on the thread that runs the room, so a lookup must not read the whole list.
  const cells = new Map<number, number[]>();
  rows.forEach((row, index) => {
    const key = cellKey(placeCell(row.lat), placeCell(row.lon));
    const cell = cells.get(key);
    if (cell) cell.push(index);
    else cells.set(key, [index]);
  });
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
    place: (latitude, longitude) => nearest(latitude, longitude)?.name ?? null,
    country: (latitude, longitude) => {
      const near = nearest(latitude, longitude);
      return near ? near.country || null : null;
    },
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
  // Reading the 2 MB list of places takes over a second on a Raspberry Pi 3B,
  // so it waits for the first picture with a position instead of startup.
  let loaded: { place: PlaceLookup; country: CountryLookup } | undefined;
  const places = (): { place: PlaceLookup; country: CountryLookup } => {
    if (loaded) return loaded;
    const placesFile = findPlacesFile();
    loaded = placesFile
      ? loadPlaces(placesFile)
      : {
          place: () => {
            options.warn?.(
              'photo frame: data/places.tsv not found; no place names',
            );
            return null;
          },
          country: () => null,
        };
    return loaded;
  };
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
    list: () => readSharedAlbum(config.albumUrl, fetcher),
    download: async (url) => {
      const response = await fetcher(url, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      return readCapped(response, MAX_DOWNLOAD_BYTES);
    },
    process: processPhoto,
    measure: measureCorners,
    pauseMs: 300,
    ...(options.log ? { log: options.log } : {}),
    place: (latitude, longitude) => places().place(latitude, longitude),
    country: (latitude, longitude) => places().country(latitude, longitude),
    ...(options.warn ? { warn: options.warn } : {}),
  });
  holder.library = library;
  return library;
}
