import type { RearMusicSource } from '../application/lamp15-rear-light.js';
import {
  artworkLightFromAsset,
  type ArtworkLight,
} from '../core/artwork-light.js';
import type { ArtworkProvider } from '../core/artwork.js';
import type { RoomState } from '../core/schemas.js';
import {
  admittedArtwork,
  ChangeListeners,
  rememberBounded,
} from './artwork-service.js';

const PREFIX = '/rear-light/';
const MAX_CACHED = 16;

/**
 * The artwork look of the track playing (or paused) in the room, for the
 * rear light's music mode. Like the lamp palette it only reads artwork the
 * artwork service already admits for the current track; it adds no fetches.
 */
export class ArtworkLightService implements RearMusicSource {
  private readonly cache = new Map<string, ArtworkLight | null>();
  private readonly loading = new Set<string>();
  private readonly changes = new ChangeListeners();
  readonly subscribe = this.changes.subscribe;
  private readonly unsubscribe: (() => void) | undefined;
  private disposed = false;

  constructor(
    private readonly artwork: ArtworkProvider | undefined,
    private readonly observationTrusted: (target: string) => boolean = () =>
      true,
    private readonly onLook?: (key: string, light: ArtworkLight | null) => void,
  ) {
    this.unsubscribe = artwork?.subscribe?.(() => this.changes.notify());
  }

  current(state: RoomState): ReturnType<RearMusicSource['current']> {
    const candidates = Object.keys(state.music.devices).filter((id) => {
      const device = state.music.devices[id]!;
      return device.availability === 'available' && this.observationTrusted(id);
    });
    const target =
      candidates.find(
        (id) => state.music.devices[id]!.observed.playback === 'playing',
      ) ??
      candidates.find(
        (id) => state.music.devices[id]!.observed.playback === 'paused',
      );
    if (!target)
      return { playback: 'none', key: null, light: null, resolved: false };
    const observed = state.music.devices[target]!.observed;
    const playback = observed.playback === 'playing' ? 'playing' : 'paused';
    const admitted = admittedArtwork(this.artwork, state, PREFIX, target);
    if (!admitted) return { playback, key: null, light: null, resolved: false };
    const { key, token } = admitted;
    if (this.cache.has(key))
      return {
        playback,
        key,
        light: this.cache.get(key) ?? null,
        resolved: true,
      };
    this.load(key, token, state);
    return { playback, key, light: null, resolved: false };
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.changes.clear();
  }

  private load(key: string, token: string, state: RoomState): void {
    if (!this.artwork || this.loading.has(key)) return;
    this.loading.add(key);
    void this.artwork
      .read(token, state)
      .then((asset) => {
        if (this.disposed || !asset) return;
        // An undecodable image is remembered as "no look"; a missing asset
        // may still arrive, so it is tried again.
        const light = artworkLightFromAsset(asset);
        rememberBounded(this.cache, key, light, MAX_CACHED);
        this.onLook?.(key, light);
        this.changes.notify();
      })
      .catch(() => undefined)
      .finally(() => this.loading.delete(key));
  }
}
