import type { PaletteSource } from '../application/dynamic-lighting.js';
import { paletteFromArtwork, type Rgb } from '../core/artwork-palette.js';
import type { ArtworkProvider } from '../core/artwork.js';
import type { RoomState } from '../core/schemas.js';
import {
  admittedArtwork,
  ChangeListeners,
  rememberBounded,
} from './artwork-service.js';

const PREFIX = '/palette/';
const MAX_CACHED = 32;

export type ArtworkPaletteOptions = {
  artwork: ArtworkProvider | undefined;
  observationTrusted?: (target: string) => boolean;
};

/**
 * Turns the artwork the room already fetches for its dashboards into lamp
 * colours. It adds no network access: it can only read what the artwork
 * service admits for the track that is playing right now.
 */
export class ArtworkPaletteService implements PaletteSource {
  private readonly cache = new Map<string, readonly Rgb[]>();
  private readonly loading = new Set<string>();
  private readonly changes = new ChangeListeners();
  readonly subscribe = this.changes.subscribe;
  private unsubscribe: (() => void) | undefined;
  private disposed = false;

  constructor(private readonly options: ArtworkPaletteOptions) {
    this.unsubscribe = options.artwork?.subscribe?.(() =>
      this.changes.notify(),
    );
  }

  current(state: RoomState): { playing: boolean; palette: readonly Rgb[] } {
    const target = Object.keys(state.music.devices).find((id) => {
      const device = state.music.devices[id]!;
      return (
        device.availability === 'available' &&
        device.observed.playback === 'playing' &&
        (this.options.observationTrusted?.(id) ?? true)
      );
    });
    if (!target) return { playing: false, palette: [] };
    const admitted = admittedArtwork(
      this.options.artwork,
      state,
      PREFIX,
      target,
    );
    // Not admitted (yet): the artwork service notifies us once it is.
    if (!admitted) return { playing: true, palette: [] };
    const { key, token } = admitted;
    const cached = this.cache.get(key);
    if (cached) return { playing: true, palette: cached };
    this.load(key, token, state);
    return { playing: true, palette: [] };
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.changes.clear();
  }

  private load(key: string, token: string, state: RoomState): void {
    const artwork = this.options.artwork;
    if (!artwork || this.loading.has(key)) return;
    this.loading.add(key);
    void artwork
      .read(token, state)
      .then((asset) => {
        if (this.disposed) return;
        // Only a real image is remembered (an undecodable one as "no colours");
        // a missing asset may still arrive, so it is tried again.
        if (asset) {
          rememberBounded(
            this.cache,
            key,
            paletteFromArtwork(asset),
            MAX_CACHED,
          );
          this.changes.notify();
        }
      })
      .catch(() => undefined)
      .finally(() => this.loading.delete(key));
  }
}
