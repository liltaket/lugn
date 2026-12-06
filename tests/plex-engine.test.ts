import { describe, expect, it } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import { applyStateUpdate } from '../src/core/event-stream.js';
import {
  unknownPlexObservation,
  type PlexObservation,
  type PlexSession,
} from '../src/core/plex.js';
import {
  RoomStateSchema,
  StateUpdateSchema,
  type StateUpdate,
} from '../src/core/schemas.js';

const session: PlexSession = {
  sessionKey: '1',
  state: 'playing',
  mediaType: 'movie',
  title: 'Example Title',
  viewOffsetMs: 1_000,
  positionObservedAt: 1_000,
  durationMs: 3_600_000,
  startedAt: 1_000,
  stateChangedAt: 1_000,
  stopReason: null,
  player: {
    id: 'device-tv',
    name: 'Living room TV',
    product: 'Plex for Apple TV',
    platform: 'tvOS',
    local: true,
  },
  user: { id: '2', name: 'own-user' },
  attribution: 'own',
  placement: { deviceKey: 'tv', location: 'room', computerDeviceId: null },
};
const observation: PlexObservation = {
  availability: 'online',
  freshness: 'fresh',
  reason: 'live',
  observedAt: 1_000,
  sessions: [session],
};

describe('Plex room state', () => {
  it('starts as not configured, which is unknown and never idle', () => {
    const engine = new LugnEngine(new FakeClock(1_000), { scenes: [] });
    expect(engine.state.plex).toEqual(unknownPlexObservation());
    expect(engine.state.plex.freshness).toBe('unknown');
    engine.dispose();
  });

  it('publishes only a plex update and replays it through the stream', () => {
    const engine = new LugnEngine(new FakeClock(1_000), { scenes: [] });
    const initial = structuredClone(engine.state);
    const received: StateUpdate[] = [];
    engine.stream.subscribe((update) => received.push(update));

    engine.acceptPlexObservation(observation);

    expect(engine.state.plex).toEqual(observation);
    expect(received).toHaveLength(1);
    expect(received[0]!.domains).toEqual(['plex']);
    expect(received[0]!.patch).toEqual({ plex: observation });
    for (const domain of ['presence', 'lighting', 'music', 'computer'] as const)
      expect(engine.state[domain]).toEqual(initial[domain]);

    const delivery = engine.stream.resume(initial.revision, engine.state);
    if (delivery.kind !== 'updates') throw new Error('Expected replay');
    expect(delivery.updates.reduce(applyStateUpdate, initial)).toEqual(
      engine.state,
    );
    // A resumed client with an older revision gets a full snapshot with it.
    const snapshot = engine.stream.resume(null, engine.state);
    expect(snapshot.kind === 'snapshot' && snapshot.state.plex).toEqual(
      observation,
    );
    engine.dispose();
  });

  it('stores a validated copy and rejects nonsense', () => {
    const engine = new LugnEngine(new FakeClock(1_000), { scenes: [] });
    const input = structuredClone(observation);
    engine.acceptPlexObservation(input);
    input.sessions[0]!.title = 'mutated';
    expect(engine.state.plex.sessions[0]!.title).toBe('Example Title');
    engine.dispose();
  });

  it('publishes a malformed reading instead of keeping the old one', () => {
    const engine = new LugnEngine(new FakeClock(1_000), { scenes: [] });
    engine.acceptPlexObservation(observation);
    expect(engine.state.plex.reason).toBe('live');
    const received: StateUpdate[] = [];
    engine.stream.subscribe((update) => received.push(update));
    const bad = structuredClone(observation);
    bad.sessions[0]!.viewOffsetMs = 1e20;
    expect(() => engine.acceptPlexObservation(bad)).not.toThrow();
    expect(engine.state.plex).toEqual(unknownPlexObservation('malformed'));
    expect(received).toHaveLength(1);
    expect(received[0]!.patch).toEqual({
      plex: unknownPlexObservation('malformed'),
    });
    engine.acceptPlexObservation({
      ...observation,
      availability: 'maybe',
    } as unknown as PlexObservation);
    expect(engine.state.plex.reason).toBe('malformed');
    expect(engine.state.plex.sessions).toEqual([]);
    engine.dispose();
  });

  it('defaults older snapshots and updates that carry no plex domain', () => {
    const engine = new LugnEngine(new FakeClock(1_000), { scenes: [] });
    const legacy = { ...engine.state } as Record<string, unknown>;
    delete legacy['plex'];
    expect(RoomStateSchema.parse(legacy).plex).toEqual(
      unknownPlexObservation(),
    );
    const unrelated = StateUpdateSchema.parse({
      revision: engine.state.revision + 1,
      at: 1_200,
      domains: ['presence'],
      patch: { presence: structuredClone(engine.state.presence) },
    });
    expect(Object.hasOwn(unrelated.patch, 'plex')).toBe(false);
    engine.acceptPlexObservation(observation);
    expect(applyStateUpdate(engine.state, unrelated).plex).toEqual(observation);
    engine.dispose();
  });

  it('is not part of the saved lighting or music intent', () => {
    const engine = new LugnEngine(new FakeClock(1_000), { scenes: [] });
    engine.acceptPlexObservation(observation);
    expect(JSON.stringify(engine.getLightingIntentSnapshot())).not.toContain(
      'Example Title',
    );
    expect(JSON.stringify(engine.getMusicIntentSnapshot())).not.toContain(
      'Example Title',
    );
    engine.dispose();
  });
});
