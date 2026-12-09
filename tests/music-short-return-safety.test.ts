import { expect, it } from 'vitest';
import { musicRoom, ROOM, type MusicRoom } from './support/music.js';

const values = {
  playback: 'playing' as const,
  volume: 0.3,
  source: 'Spotify',
  title: null,
};

/** Lugn's empty-room Pause, and a way to confirm it later. */
async function pause(s: MusicRoom) {
  s.adapter.observe(ROOM, values);
  await s.presence('occupied');
  await s.presence('confirmed_empty');
  const command = s.adapter.dispatched.find(
    (c) =>
      c.requested.property === 'playback' && c.requested.value === 'paused',
  );
  expect(command).toBeDefined();
  return () => {
    s.clock.advanceBy(1);
    s.adapter.observe(
      ROOM,
      { ...values, playback: 'paused' },
      true,
      command!.id,
    );
  };
}
function starts(s: MusicRoom) {
  return s.adapter.dispatched.filter(
    (c) =>
      c.requested.property === 'preset' ||
      (c.requested.property === 'playback' && c.requested.value === 'playing'),
  );
}

it('resumes the confirmed pause on the same source', async () => {
  const s = musicRoom();
  const confirm = await pause(s);
  confirm();
  await s.presence('occupied');
  expect(starts(s).map((c) => c.requested)).toEqual([
    { property: 'playback', value: 'playing' },
  ]);
});

it('waits for a pending pause after a rapid return and resumes after its confirmation', async () => {
  const s = musicRoom();
  const confirm = await pause(s);
  await s.presence('occupied');
  expect(starts(s)).toHaveLength(0);
  confirm();
  expect(starts(s).map((c) => c.requested)).toEqual([
    { property: 'playback', value: 'playing' },
  ]);
});

it.each([
  [
    'after the source changes away and back during the absence',
    async (s: MusicRoom, confirm: () => void) => {
      confirm();
      s.clock.advanceBy(1);
      s.adapter.observe(ROOM, {
        ...values,
        playback: 'paused',
        source: 'Bluetooth',
      });
      s.clock.advanceBy(1);
      s.adapter.observe(ROOM, { ...values, playback: 'paused' });
      await s.presence('occupied');
    },
  ],
  [
    'a late pause after a newer manual pause',
    async (s: MusicRoom, confirm: () => void) => {
      await s.presence('occupied');
      await s.engine.requestMusic(
        ROOM,
        { property: 'playback', value: 'paused' },
        { actor: { type: 'user' }, source: 'test' },
      );
      confirm();
    },
  ],
  [
    'a late pause after the user returns while away',
    async (s: MusicRoom, confirm: () => void) => {
      await s.engine.handleHomePresence('away');
      await s.presence('occupied');
      confirm();
      await s.engine.handleHomePresence('home');
    },
  ],
  [
    'when home presence changes before confirmation',
    async (s: MusicRoom, confirm: () => void) => {
      await s.presence('occupied');
      await s.engine.handleHomePresence('away');
      await s.engine.handleHomePresence('home');
      confirm();
    },
  ],
])('does not resume %s', async (_name, scenario) => {
  const s = musicRoom();
  await scenario(s, await pause(s));
  expect(starts(s)).toHaveLength(0);
});
