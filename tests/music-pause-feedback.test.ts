import { expect, it } from 'vitest';
import { flush as microtasks } from './support/async.js';
import { haMusicAdapter, musicRoom, ROOM as target } from './support/music.js';

const user = { actor: { type: 'user' as const }, source: 'dashboard' };
const flush = () => microtasks(12);

async function setup() {
  const services: string[] = [];
  const {
    clock,
    adapter,
    engine,
    presence: sense,
  } = musicRoom({
    music: { feedbackTimeoutMs: 10_000 },
    adapter: (clock) =>
      haMusicAdapter(clock, {
        entity: { entityId: 'media_player.wiim_room' },
        transport: async (input) => {
          services.push(String(input).split('/').at(-1) ?? '');
          return new Response(null, { status: 200 });
        },
      }),
  });
  // Isolate playback policy from periodic volume adjustments.
  await engine.handleBilresaPress('2', 'multi_press_1');
  const report = (
    playback: 'playing' | 'paused' | 'unavailable',
    changedAt: number,
    volume = 0.3,
  ) => {
    expect(
      adapter.acceptStateChangedEvent({
        event_type: 'state_changed',
        data: {
          entity_id: 'media_player.wiim_room',
          new_state: {
            entity_id: 'media_player.wiim_room',
            state: playback,
            last_changed: new Date(changedAt).toISOString(),
            last_updated: new Date(clock.now()).toISOString(),
            attributes: {
              volume_level: volume,
              source: 'Spotify',
              media_title: `Metadata update at ${clock.now()}`,
            },
          },
        },
      }),
    ).toBe(true);
  };
  /** Presence changes, then the queued work settles. */
  const presence = async (state: 'occupied' | 'confirmed_empty') => {
    await sense(state, null);
    await flush();
  };
  const playingAt = clock.now() - 5_000;
  report('playing', playingAt);
  await sense('occupied', null);
  clock.advanceBy(1);
  const pause = await engine.requestMusic(
    target,
    { property: 'playback', value: 'paused' },
    user,
  );
  expect(services).toEqual(['media_pause']);
  return { clock, engine, services, report, presence, playingAt, pause };
}

it.each([
  'pending',
  'timed-out',
  'confirmed',
  'pruned-timeout',
  'pruned-confirmed',
] as const)(
  'keeps an explicit Pause through historical Playing feedback while %s',
  async (phase) => {
    const { clock, engine, services, report, presence, playingAt, pause } =
      await setup();
    const status = () =>
      engine.state.music.commands.find((c) => c.id === pause.id)?.status;
    let playback: 'playing' | 'paused' = 'playing';
    let changedAt = playingAt;
    if (phase === 'confirmed' || phase === 'pruned-confirmed') {
      clock.advanceBy(1);
      changedAt = clock.now();
      playback = 'paused';
      report(playback, changedAt);
      expect(status()).toBe('confirmed');
    } else if (phase === 'timed-out' || phase === 'pruned-timeout') {
      clock.advanceBy(10_001);
      expect(status()).toBe('unconfirmed');
    }

    if (phase.startsWith('pruned')) {
      for (let index = 0; index < 130; index += 1) {
        const volume = index % 2 === 0 ? 0.4 : 0.3;
        await engine.requestMusic(
          target,
          { property: 'volume', value: volume },
          user,
        );
        clock.advanceBy(1);
        report(playback, changedAt, volume);
      }
      expect(engine.state.music.commands.some((c) => c.id === pause.id)).toBe(
        false,
      );
    }

    // HA changes only metadata/last_updated; its Playing transition predates
    // the user Pause. Keep the reported playback truthful without treating
    // this snapshot as a new physical Play or cancelling manual pause policy.
    clock.advanceBy(1);
    report('playing', playingAt);
    expect(engine.getMusicState(target).observed.playback).toBe('playing');
    if (phase === 'pending') {
      expect(status()).toBe('pending');
      expect(engine.getMusicState(target).requested.playback).toBe('paused');
    }
    await presence('confirmed_empty');
    const beforeReturn = services.length;
    clock.advanceBy(1);
    report('playing', playingAt);
    await presence('occupied');
    expect(services.slice(beforeReturn)).toEqual([]);
    expect(services).not.toContain('media_play');
    expect(services).not.toContain('play_preset');
  },
);

it.each(['confirmed-pause', 'missed-pause-feedback'] as const)(
  'permits a genuinely newer physical Playing transition after %s',
  async (phase) => {
    const { clock, services, report, presence } = await setup();
    if (phase === 'confirmed-pause') {
      clock.advanceBy(1);
      report('paused', clock.now());
    } else {
      // The Pause command timed out while the HA cache still said Playing.
      clock.advanceBy(10_001);
    }
    clock.advanceBy(1);
    report('playing', clock.now());
    await presence('confirmed_empty');
    clock.advanceBy(1);
    report('paused', clock.now());
    const beforeReturn = services.length;
    await presence('occupied');
    expect(services.slice(beforeReturn)).toEqual(['media_play']);
  },
);

it('ignores Playing feedback that predates the confirmed Pause transition even when it follows the request', async () => {
  const { clock, engine, services, report, presence, pause } = await setup();
  clock.advanceBy(2);
  report('paused', clock.now());
  clock.advanceBy(1);
  report('playing', pause.issuedAt + 1);
  expect(engine.getMusicState(target).observed.playback).toBe('playing');
  await presence('confirmed_empty');
  const beforeReturn = services.length;
  await presence('occupied');
  expect(services.slice(beforeReturn)).toEqual([]);
});

it('keeps manual Pause through an availability recovery snapshot without a known physical playback transition', async () => {
  const { clock, engine, services, report, presence, pause } = await setup();
  const status = () =>
    engine.state.music.commands.find((c) => c.id === pause.id)?.status;
  clock.advanceBy(1);
  report('unavailable', clock.now());
  clock.advanceBy(1);
  // HA's last_changed advances on availability recovery as well. The
  // transition from an unavailable cache is not evidence of physical Play.
  report('playing', clock.now());
  expect(status()).toBe('pending');
  await presence('confirmed_empty');
  const beforeReturn = services.length;
  await presence('occupied');
  expect(services.slice(beforeReturn)).toEqual([]);
});

it.each(['play', 'preset'] as const)(
  'permits explicit %s after stale metadata without leaving manual pause latched',
  async (restart) => {
    const { clock, engine, services, report, presence, playingAt } =
      await setup();
    clock.advanceBy(1);
    report('playing', playingAt);
    await engine.requestMusic(
      target,
      restart === 'play'
        ? { property: 'playback', value: 'playing' }
        : { property: 'preset', value: 'spotify_dj' },
      user,
    );
    expect(services.at(-1)).toBe(
      restart === 'play' ? 'media_play' : 'play_preset',
    );
    clock.advanceBy(1);
    report('playing', clock.now());
    await presence('confirmed_empty');
    clock.advanceBy(1);
    report('paused', clock.now());
    const beforeReturn = services.length;
    await presence('occupied');
    expect(services.slice(beforeReturn)).toEqual(['media_play']);
  },
);
