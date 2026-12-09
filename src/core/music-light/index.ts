/**
 * Music light v2: lamps that move with the rhythm of the music, not with its
 * level. See docs/lugn-2/MUSIC-LIGHT.md.
 *
 * Pure (no Node imports), so a browser workbench can bundle it:
 *
 * ```ts
 * const feed = new MusicFeed();                 // one per sender
 * feed.ingest(decodeLgau(bytes)!, receivedAtMs); // every datagram
 * const lamp = new MusicLamp({ delayMs: 80 });  // one per lamp
 * lamp.setMode('puls');
 * lamp.advance(feed, nowMs);                    // every frame
 * lamp.renderBar(calm, positions, palette, out); // an LED bar, or
 * applyZone(base, lamp.renderZone(palette), rgb); // one colour
 * ```
 */
export {
  BeatClock,
  GRID_FADE_MS,
  MAX_SLEW,
  MIN_BEAT_CONFIDENCE,
} from './beat-clock.js';
export { ClockMap } from './clock-map.js';
export { FEED_STALE_MS, MusicFeed } from './feed.js';
export {
  applyZone,
  DEFAULT_LAMP_TUNING,
  hash01,
  LIVENESS_MS,
  MusicLamp,
  type LampTuning,
  type ZoneLight,
} from './lamp.js';
export {
  BUILTIN_MODES,
  GRID_TRIGGERS,
  LAYER_CHOICE_KEYS,
  LAYER_EFFECTS,
  LAYER_NUMBER_KEYS,
  LAYER_TRIGGERS,
  MUSIC_MODE_LABELS,
  MUSIC_MODES,
  resolveMode,
  type LayerEffect,
  type LayerOverride,
  type LayerTrigger,
  type ModeOverride,
  type ModeOverrides,
  type MusicLayer,
  type MusicMode,
  type MusicModeName,
} from './modes.js';
export {
  fullStrengthLab,
  paletteAt,
  preparePalette,
  type Lab,
  type MusicPalette,
} from './palette.js';
export { resolveMusicProfile, type MusicProfileRules } from './profile.js';
export { SupplyStepGuard } from './supply-guard.js';
export {
  MUSIC_EVENT_TYPES,
  type GridObservation,
  type MeterReading,
  type MusicDatagram,
  type MusicEvent,
  type MusicEventType,
  type MusicSection,
  type SentMusicEvent,
} from './types.js';
