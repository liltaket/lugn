import type { GameCoverSource } from '../application/dynamic-lighting.js';
import { paletteFromArtwork, type Rgb } from '../core/artwork-palette.js';
import { systemClock, type Clock } from '../core/clock.js';
import {
  ChangeListeners,
  fetchImage,
  rememberBounded,
} from './artwork-service.js';

const CDN = 'https://cdn.cloudflare.steamstatic.com/steam/apps';
/** Portrait cover first; older or smaller titles only have the wide header. */
const IMAGES = ['library_600x900.jpg', 'header.jpg'] as const;
const MAX_CACHED = 32;

export type SteamCoverPaletteOptions = {
  transport?: typeof fetch;
  clock?: Clock;
  timeoutMs?: number;
  maxImageBytes?: number;
  /** How long a failed lookup is left alone before the next attempt. */
  retryAfterMs?: number;
};

/**
 * Turns a Steam game's public cover into lamp colours. The app id comes from
 * the focused window's class (`steam_app_<id>`); it is validated as digits and
 * only ever placed in a fixed Steam CDN URL. Each game is fetched once and
 * remembered, and `current` never waits for the network.
 */
export class SteamCoverPaletteService implements GameCoverSource {
  private readonly cache = new Map<string, readonly Rgb[]>();
  private readonly failedAt = new Map<string, number>();
  private readonly loading = new Set<string>();
  private readonly changes = new ChangeListeners();
  readonly subscribe = this.changes.subscribe;
  private readonly abort = new AbortController();
  private readonly transport: typeof fetch;
  private readonly clock: Clock;
  private readonly timeoutMs: number;
  private readonly maxImageBytes: number;
  private readonly retryAfterMs: number;

  constructor(options: SteamCoverPaletteOptions = {}) {
    this.transport = options.transport ?? fetch;
    this.clock = options.clock ?? systemClock;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.maxImageBytes = options.maxImageBytes ?? 2 * 1024 * 1024;
    this.retryAfterMs = options.retryAfterMs ?? 120_000;
  }

  current(appId: string): readonly Rgb[] {
    if (!/^[1-9]\d{0,9}$/.test(appId)) return [];
    const cached = this.cache.get(appId);
    if (cached) return cached;
    const failed = this.failedAt.get(appId);
    const retry =
      failed === undefined ||
      this.clock.monotonicNow() - failed >= this.retryAfterMs;
    if (retry && !this.loading.has(appId) && !this.abort.signal.aborted)
      void this.load(appId);
    return [];
  }

  dispose(): void {
    this.abort.abort();
    this.changes.clear();
  }

  private async load(appId: string): Promise<void> {
    this.loading.add(appId);
    try {
      let decoded = false;
      for (const image of IMAGES) {
        const asset = await fetchImage(
          this.transport,
          `${CDN}/${appId}/${image}`,
          {
            signal: AbortSignal.any([
              this.abort.signal,
              AbortSignal.timeout(this.timeoutMs),
            ]),
            types: ['image/jpeg'],
            maxBytes: this.maxImageBytes,
          },
        );
        if (!asset) continue;
        decoded = true;
        const palette = paletteFromArtwork(asset);
        // A grey or dark portrait cover may still sit next to a colourful header.
        if (palette.length === 0) continue;
        rememberBounded(this.cache, appId, palette, MAX_CACHED);
        this.failedAt.delete(appId);
        this.changes.notify();
        return;
      }
      if (decoded) {
        // Every image was real but without colour: remembered as "none".
        rememberBounded(this.cache, appId, [], MAX_CACHED);
        this.failedAt.delete(appId);
      } else {
        this.failedAt.set(appId, this.clock.monotonicNow());
      }
    } catch {
      this.failedAt.set(appId, this.clock.monotonicNow());
    } finally {
      this.loading.delete(appId);
    }
  }
}
