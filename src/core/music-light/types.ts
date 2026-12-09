/**
 * What the computer that plays the music tells Lugn (LGAU v2, decoded), and
 * the same events placed on Lugn's own clock. Wire format:
 * docs/lugn-2/MUSIC-LIGHT.md § LGAU v2 datagram.
 */

export const MUSIC_EVENT_TYPES = [
  'kick',
  'snare',
  'hat',
  'note',
  'drop',
  'beat',
  'downbeat',
] as const;
export type MusicEventType = (typeof MUSIC_EVENT_TYPES)[number];

/** One event as sent: `ageMs` before the datagram's sending time. */
export type SentMusicEvent = {
  type: MusicEventType;
  /** 0..1 */
  strength: number;
  ageMs: number;
  /** Counter per sender (u16, wraps); the same event is sent several times. */
  id: number;
};

/** One decoded LGAU v2 datagram. */
export type MusicDatagram = {
  seq: number;
  /** Sender's monotonic clock at sending, ms (u32, wraps). */
  senderMs: number;
  silent: boolean;
  /** The beat grid is trusted (flag bit 1). */
  gridTrusted: boolean;
  /** The bar position is trusted (flag bit 2). */
  barTrusted: boolean;
  /** BPM; 0 = no tempo. */
  tempoBpm: number;
  /** 0..1 */
  beatConfidence: number;
  barConfidence: number;
  /** The next beat is due this long after the sending time. */
  nextBeatMs: number;
  /** The next beat's index in the bar, 0..3 (0 = downbeat). */
  nextBeatIndex: number;
  /** The next beat's number (u16, wraps). */
  beatCounter: number;
  loudDb: number;
  /** Newest first. */
  events: SentMusicEvent[];
  /** Section loudness 0..1. */
  energy: number;
  /** 0..1 */
  build: number;
  /** Slow (300 ms) low, mid, high levels 0..1: for colour, never motion. */
  bands: [number, number, number];
  /** Spectral centroid, Hz. */
  centroidHz: number;
  key: { pitchClass: number; minor: boolean; tonal: number };
  /** 0..1 */
  percussiveness: number;
  /** Flux per band, 0..1, max since the last datagram (8 bands). */
  flux: number[];
  /**
   * Level per band, 0..1 over the 45 dB below the loudest band (same 8
   * bands, +3 dB per octave): the spectrum's shape, for a spectrum display.
   */
  levels: number[];
};

/** An event on Lugn's monotonic clock. */
export type MusicEvent = {
  type: MusicEventType;
  strength: number;
  /** Lugn monotonic ms when it happened at the computer's output. */
  at: number;
  /** Increments per accepted event (for consumers that pull). */
  serial: number;
};

/** The beat grid as one datagram saw it, on Lugn's clock. */
export type GridObservation = {
  /** Lugn ms of the datagram's sending time. */
  at: number;
  serial: number;
  /** ms per beat; 0 = no tempo. */
  periodMs: number;
  /** Lugn ms of the next beat. */
  nextBeatAt: number;
  /** The next beat's number (u16, wraps). */
  beatCounter: number;
  nextBeatIndex: number;
  gridTrusted: boolean;
  barTrusted: boolean;
  beatConfidence: number;
  barConfidence: number;
};

/** The spectrum and loudness one datagram measured, on Lugn's clock. */
export type MeterReading = {
  /** Lugn ms of the datagram's sending time. */
  at: number;
  /** 8 band levels 0..1 (see `MusicDatagram.levels`). */
  levels: readonly number[];
  loudDb: number;
};

/** Slow values of the music section, for scaling and colour only. */
export type MusicSection = {
  energy: number;
  build: number;
  bands: [number, number, number];
  centroidHz: number;
  percussiveness: number;
};
