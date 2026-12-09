import { afterEach } from 'vitest';
import {
  HomeAssistantMusicAdapter,
  type HomeAssistantMusicConfig,
} from '../../src/adapters/home-assistant-music.js';
import {
  SimulatedMusicAdapter,
  type MusicAdapter,
} from '../../src/adapters/simulated-music.js';
import {
  LugnEngine,
  type EngineOptions,
} from '../../src/application/lugn-engine.js';
import type { MusicOptions } from '../../src/application/music-controller.js';
import { FakeClock } from '../../src/core/clock.js';
import type {
  MusicObservationValues,
  Presence,
} from '../../src/core/schemas.js';

/** The player most music tests drive. */
export const ROOM = 'music.room';
export const NOON = Date.parse('2026-10-04T12:00:00+02:00');

const engines = new Set<LugnEngine>();
afterEach(() => {
  for (const engine of engines) engine.dispose();
  engines.clear();
});

export type MusicRoomOptions<A extends MusicAdapter> = Omit<
  EngineOptions,
  'music' | 'adapter'
> & {
  /** Clock start, as an ISO time or epoch milliseconds (default NOON). */
  start?: string | number;
  /** Players to configure, or players with their sources (default ROOM). */
  targets?: string[] | Record<string, string[]>;
  /** Further music options (feedbackTimeoutMs, observationTrusted). */
  music?: Omit<MusicOptions, 'targets' | 'adapter'>;
  /** Reported by every player right after the engine starts. */
  observe?: MusicObservationValues;
  /** Builds a different adapter on the room's clock (default simulated). */
  adapter?: (clock: FakeClock) => A;
};

/**
 * A LugnEngine with only music players, on a FakeClock. The engine is
 * disposed after the test.
 */
export function musicRoom<A extends MusicAdapter = SimulatedMusicAdapter>(
  options: MusicRoomOptions<A> = {},
) {
  const {
    start = NOON,
    targets = [ROOM],
    music,
    observe,
    adapter: makeAdapter,
    ...engineOptions
  } = options;
  const clock = new FakeClock(
    typeof start === 'string' ? Date.parse(start) : start,
  );
  const adapter = makeAdapter
    ? makeAdapter(clock)
    : (new SimulatedMusicAdapter(clock) as unknown as A);
  const sources = Array.isArray(targets)
    ? Object.fromEntries(targets.map((target) => [target, []]))
    : targets;
  const engine = new LugnEngine(clock, {
    deviceIds: [],
    scenes: [],
    ...engineOptions,
    music: {
      targets: sources,
      adapter,
      ...music,
    },
  });
  engines.add(engine);
  if (observe && adapter instanceof SimulatedMusicAdapter)
    for (const target of Object.keys(sources)) adapter.observe(target, observe);
  const presence = (presence: Presence, personCount: number | null = 1) =>
    engine.handlePresence({ type: 'presence.changed', presence, personCount });
  const policy = (target = ROOM) =>
    engine.getMusicVolumePolicySnapshots()[target]!;
  const playbackPolicy = (target = ROOM) =>
    engine.getMusicPlaybackPolicySnapshots()[target]!;
  const dispatched = () =>
    adapter instanceof SimulatedMusicAdapter ? adapter.dispatched : [];
  /** Volume commands sent to the player(s), oldest first. */
  const volumeCommands = (target?: string) =>
    dispatched().filter(
      (command) =>
        command.requested.property === 'volume' &&
        (target === undefined || command.target === target),
    );
  return {
    clock,
    adapter,
    engine,
    presence,
    policy,
    playbackPolicy,
    volumeCommands,
  };
}
export type MusicRoom = ReturnType<typeof musicRoom<SimulatedMusicAdapter>>;

/** A Home Assistant music adapter for one player, with a fake REST transport. */
export function haMusicAdapter(
  clock: FakeClock,
  {
    transport = async () => new Response(null, { status: 200 }),
    entity = { entityId: 'media_player.room' },
    baseUrl = 'http://home-assistant.test:8123',
    target = ROOM,
  }: {
    transport?: typeof fetch;
    entity?: HomeAssistantMusicConfig['entities'][string];
    baseUrl?: string;
    target?: string;
  } = {},
) {
  return new HomeAssistantMusicAdapter(
    { baseUrl, token: 'test-token', entities: { [target]: entity } },
    transport,
    clock,
  );
}
