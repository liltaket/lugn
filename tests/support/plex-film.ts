import type {
  ContextEstimate,
  InRoomLevel,
} from '../../src/core/context-fusion.js';
import type { PlexObservation, PlexSession } from '../../src/core/plex.js';

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

/** A Plex session as the adapter publishes it; the defaults are the owner's film on a player in the room. */
export function session(over: Partial<PlexSession> & { at?: number } = {}) {
  const { at = 0, ...rest } = over;
  return {
    sessionKey: '1',
    state: 'playing',
    mediaType: 'movie',
    title: null,
    grandparentTitle: null,
    viewOffsetMs: 10 * MINUTE,
    positionObservedAt: at,
    durationMs: 120 * MINUTE,
    startedAt: at,
    stateChangedAt: at,
    stopReason: null,
    player: {
      id: 'tv',
      name: 'TV',
      product: 'Plex',
      platform: 'tvOS',
      local: true,
    },
    user: { id: '2', name: 'own-user' },
    attribution: 'own',
    placement: {
      deviceKey: 'living-room-tv',
      location: 'room',
      computerDeviceId: null,
    },
    ...rest,
  } satisfies PlexSession;
}

export const live = (...sessions: PlexSession[]): PlexObservation => ({
  availability: 'online',
  freshness: 'fresh',
  reason: 'live',
  observedAt: 0,
  sessions,
});

export const unreachable = (): PlexObservation => ({
  availability: 'offline',
  freshness: 'unknown',
  reason: 'unreachable',
  observedAt: null,
  sessions: [],
});

export const stale = (): PlexObservation => ({
  availability: 'online',
  freshness: 'stale',
  reason: 'stale',
  observedAt: 0,
  sessions: [],
});

/** Only the part of a fused estimate that consumers of the film look read. */
export const estimate = (level: InRoomLevel): ContextEstimate =>
  ({
    at: 0,
    inRoom: { level, score: 0, evidence: [], conflicts: [] },
    activities: [],
    primaryDeviceId: null,
    devices: {},
    reasons: [],
  }) as ContextEstimate;
