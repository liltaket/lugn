import { expect, it } from 'vitest';
import { flush } from './support/async.js';
import { musicRoom, ROOM } from './support/music.js';

const user = { actor: { type: 'user' as const }, source: 'dashboard' };
const playing = {
  playback: 'playing' as const,
  volume: 0.3,
  source: 'Spotify',
  title: 'Track',
};
const start = '2026-10-03T12:00:00+02:00';

it.each([
  'confirmed-before-exit',
  'pending-before-exit',
  'after-exit',
] as const)('keeps the explicit Pause for %s', async (ordering) => {
  const { clock, adapter, engine, presence } = musicRoom({
    start,
    music: { feedbackTimeoutMs: 10_000 },
  });
  const leave = async () => {
    await presence('confirmed_empty', 0);
    await flush(12);
  };
  adapter.observe(ROOM, playing);
  await presence('occupied');

  if (ordering === 'after-exit') {
    await leave();
    clock.advanceBy(2_000);
  }

  const pause = await engine.requestMusic(
    ROOM,
    { property: 'playback', value: 'paused' },
    user,
  );
  expect(pause.acceptedAt).toBeDefined();
  if (ordering === 'pending-before-exit') {
    clock.advanceBy(500);
    await leave();
  }

  const latestPause = adapter.dispatched.at(-1);
  expect(latestPause?.requested).toEqual({
    property: 'playback',
    value: 'paused',
  });
  clock.advanceBy(1_000);
  adapter.observe(ROOM, { ...playing, playback: 'paused' });
  expect(
    engine.state.music.commands.find((c) => c.id === latestPause?.id)?.status,
  ).toBe('confirmed');

  if (ordering === 'confirmed-before-exit') {
    await leave();
    clock.advanceBy(2_000);
    adapter.observe(ROOM, { ...playing, playback: 'paused' });
  }

  const beforeReturn = adapter.dispatched.length;
  clock.advanceBy(5_000);
  await presence('occupied');
  await flush(12);
  expect(
    adapter.dispatched.slice(beforeReturn).map((c) => c.requested),
  ).toEqual([]);
});

it.each(['playing', 'spotify_dj'] as const)(
  'keeps a newer user pause through late automatic feedback, then permits explicit %s',
  async (restart) => {
    const { clock, adapter, engine, presence } = musicRoom({ start });
    const enter = async (state: 'occupied' | 'confirmed_empty') => {
      await presence(state, null);
      await flush(12);
    };
    adapter.observe(ROOM, playing);
    await presence('occupied', null);
    await enter('confirmed_empty');
    clock.advanceBy(11_000);
    expect(engine.state.music.commands.at(-1)?.status).toBe('unconfirmed');
    const pause = await engine.requestMusic(
      ROOM,
      { property: 'playback', value: 'paused' },
      user,
    );
    clock.advanceBy(500);
    // HA's delayed automatic-pause state arrives after the newer user intent.
    adapter.observe(ROOM, { ...playing, playback: 'paused' });
    expect(
      engine.state.music.commands.find((c) => c.id === pause.id)?.status,
    ).toBe('confirmed');
    const beforeReturn = adapter.dispatched.length;
    await enter('occupied');
    expect(adapter.dispatched).toHaveLength(beforeReturn);

    await engine.requestMusic(
      ROOM,
      restart === 'playing'
        ? { property: 'playback', value: restart }
        : { property: 'preset', value: restart },
      user,
    );
    clock.advanceBy(1);
    adapter.observe(ROOM, playing);
    await enter('confirmed_empty');
    clock.advanceBy(1);
    adapter.observe(ROOM, { ...playing, playback: 'paused' });
    const beforeNextReturn = adapter.dispatched.length;
    await enter('occupied');
    expect(
      adapter.dispatched.slice(beforeNextReturn).map((c) => c.requested),
    ).toEqual([{ property: 'playback', value: 'playing' }]);
  },
);
