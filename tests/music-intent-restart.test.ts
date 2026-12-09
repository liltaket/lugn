import { expect, it, vi } from 'vitest';
import { LugnEngine } from '../src/application/lugn-engine.js';
import type { MusicIntentSnapshot } from '../src/core/schemas.js';
import { musicRoom, NOON as start, ROOM } from './support/music.js';

const continuity = 20 * 60_000;
const user = { actor: { type: 'user' as const }, source: 'dashboard' };
const playing = {
  playback: 'playing' as const,
  volume: 0.3,
  title: 'Track',
  source: 'Spotify',
};

function setup(now = start, restoredMusicIntent?: MusicIntentSnapshot) {
  const room = musicRoom({
    start: now,
    ...(restoredMusicIntent ? { restoredMusicIntent } : {}),
  });
  const request = (
    property: 'volume' | 'playback',
    value: number | 'paused' | 'playing',
  ) =>
    room.engine.requestMusic(
      ROOM,
      { property, value } as Parameters<LugnEngine['requestMusic']>[1],
      user,
    );
  /** Whether a Pause hold stands on the player. */
  const pauseHeld = () =>
    room.engine.state.intent.holds.some((h) => h.scope === 'music.playback');
  /** Player starts: a preset or Play. */
  const starts = () =>
    room.adapter.dispatched.filter(
      (c) =>
        c.requested.property === 'preset' ||
        (c.requested.property === 'playback' &&
          c.requested.value === 'playing'),
    );
  return { ...room, request, pauseHeld, starts };
}

it('restores manual intent before observations without replaying state, commands or positive Play', async () => {
  const s = setup();
  s.adapter.observe(ROOM, playing);
  await s.presence('occupied');
  await s.request('volume', 0.95);
  const snapshot = s.engine.getMusicIntentSnapshot();
  const r = setup(start + 1_000, snapshot);
  expect(r.policy()).toMatchObject({
    activeOwner: 'manual',
    effectiveTarget: 0.95,
    baseline: 0.3,
    manualReference: 0.95,
  });
  expect(r.engine.getMusicState(ROOM)).toMatchObject({
    observed: { playback: 'unknown', volume: null },
    requested: {},
    availability: 'unavailable',
  });
  expect(r.engine.state.music).toMatchObject({ commands: [], fades: {} });
  expect(r.adapter.dispatched).toEqual([]);
  r.adapter.observe(ROOM, { ...playing, volume: 0.3 });
  await r.presence('unknown');
  await r.presence('occupied');
  r.clock.advanceBy(60_000);
  expect(r.adapter.dispatched).toEqual([]);
  expect(r.policy().manualHold?.volume).toBe(0.95);
});

it.each([-1, 0, 1])(
  'expires manual authority at playback absence boundary %+d without startup commands',
  async (delta) => {
    const s = setup();
    s.adapter.observe(ROOM, playing);
    await s.presence('occupied');
    await s.request('volume', 0.4);
    await s.presence('confirmed_empty');
    const expiry = start + continuity;
    const r = setup(expiry + delta, s.engine.getMusicIntentSnapshot());
    expect(r.policy().mode).toBe(delta < 0 ? 'manual' : 'auto');
    expect(r.adapter.dispatched).toEqual([]);
    await r.presence('unknown');
    await r.presence('confirmed_empty');
    expect(r.policy().manualHold?.expiresAt ?? null).toBe(null);
    const again = setup(expiry + delta, r.engine.getMusicIntentSnapshot());
    await again.presence('confirmed_empty');
    expect(again.policy().manualHold?.expiresAt ?? null).toBe(null);
    if (delta < 0) {
      again.clock.advanceBy(1);
      expect(again.policy().mode).toBe('auto');
    }
  },
);

it('expires legacy manual volume after the saved room absence deadline', async () => {
  const s = setup();
  await s.request('volume', 0.4);
  await s.presence('confirmed_empty');
  const snapshot = s.engine.getMusicIntentSnapshot();
  snapshot.targets[ROOM]!.manualVolume!.expiresAt = start + continuity;
  delete snapshot.targets[ROOM]!.volumeMode;
  const restored = setup(start + continuity + 1, snapshot);
  expect(restored.policy()).toMatchObject({
    mode: 'auto',
    manualHold: null,
    baseline: 0.3,
  });
  expect(restored.clock.pendingTimers()).toBe(0);
  expect(restored.adapter.dispatched).toEqual([]);
});

it('preserves original Pause age and protects stale startup Playing while accepting genuinely newer physical Play', async () => {
  const s = setup();
  s.adapter.observe(ROOM, playing);
  await s.request('playback', 'paused');
  const r = setup(start + continuity + 1, s.engine.getMusicIntentSnapshot());
  expect(r.engine.state.intent.holds).toContainEqual(
    expect.objectContaining({
      scope: 'music.playback',
      createdAt: start,
      provenance: user,
    }),
  );
  r.adapter.observe(ROOM, playing, true, undefined, undefined, start - 1);
  r.adapter.observe(
    ROOM,
    { ...playing, title: 'Metadata' },
    true,
    undefined,
    undefined,
    start - 1,
  );
  await r.presence('occupied');
  await r.presence('confirmed_empty');
  await r.presence('occupied');
  expect(r.starts()).toEqual([]);
  r.clock.advanceBy(1);
  r.adapter.observe(ROOM, playing, true, undefined, undefined, r.clock.now());
  expect(
    r.engine.state.intent.holds.filter((h) => h.scope === 'music.playback'),
  ).toEqual([]);
});

it('saves failed human request intent independently from adapter confirmation', async () => {
  const s = setup();
  vi.spyOn(s.adapter, 'dispatch').mockRejectedValue(new Error('offline'));
  await expect(s.request('volume', 0.5)).rejects.toThrow();
  await expect(s.request('playback', 'paused')).rejects.toThrow();
  const r = setup(start + 100, s.engine.getMusicIntentSnapshot());
  expect(r.policy()).toMatchObject({
    activeOwner: 'manual',
    effectiveTarget: 0.5,
  });
  expect(r.pauseHeld()).toBe(true);
  expect(r.adapter.dispatched).toEqual([]);
});

it.each([-1, 0, 1])(
  'restart without pause proof suppresses short resume and expiry %s starts a fresh preset',
  async (delta) => {
    const s = setup();
    s.adapter.observe(ROOM, { ...playing, source: 'Optical' });
    await s.presence('occupied');
    await s.request('volume', 0.4);
    await s.presence('confirmed_empty');
    const snapshot = s.engine.getMusicIntentSnapshot();
    const r = setup(start + continuity + delta, snapshot);
    expect(r.adapter.dispatched).toEqual([]);
    r.adapter.observe(ROOM, {
      ...playing,
      playback: 'paused',
      volume: 0.4,
      source: 'Optical',
    });
    expect(r.adapter.dispatched).toEqual([]);
    await r.presence('unknown');
    await r.presence('confirmed_empty');
    expect(r.engine.getMusicIntentSnapshot().targets[ROOM]?.resumeUntil).toBe(
      start + continuity,
    );
    const before = r.adapter.dispatched.length;
    await r.presence('occupied');
    const requests = r.adapter.dispatched.slice(before).map((c) => c.requested);
    if (delta < 0) expect(requests).toEqual([]);
    else
      expect(requests).toContainEqual({
        property: 'preset',
        value: 'spotify_dj',
      });
    expect(
      requests.some((c) => c.property === (delta < 0 ? 'preset' : 'playback')),
    ).toBe(false);
  },
);

it('saved short resume eligibility cannot dispatch against unavailable startup feedback', async () => {
  const s = setup();
  s.adapter.observe(ROOM, playing);
  await s.presence('occupied');
  await s.presence('confirmed_empty');
  const r = setup(start + 1_000, s.engine.getMusicIntentSnapshot());
  await r.presence('occupied');
  expect(r.adapter.dispatched).toEqual([]);
  r.adapter.observe(ROOM, playing);
  expect(r.adapter.dispatched).toEqual([]);
});

it.each(['older', 'newer', 'missing'] as const)(
  'first Playing seed with %s transition time cannot surrender restored Pause',
  async (time) => {
    const s = setup();
    await s.request('playback', 'paused');
    const r = setup(start + 10_000, s.engine.getMusicIntentSnapshot());
    r.adapter.observe(
      ROOM,
      playing,
      true,
      undefined,
      undefined,
      time === 'missing'
        ? undefined
        : time === 'newer'
          ? start + 5_000
          : start - 1,
    );
    expect(r.pauseHeld()).toBe(true);
    r.adapter.observe(
      ROOM,
      { ...playing, volume: null, playback: 'unknown' },
      false,
    );
    r.adapter.observe(ROOM, playing, true, undefined, undefined, r.clock.now());
    expect(r.pauseHeld()).toBe(true);
    await r.request('playback', 'playing');
    expect(r.pauseHeld()).toBe(false);
  },
);

it('restart interrupts a human fade without replaying or claiming its destination was observed', async () => {
  const s = setup();
  s.adapter.observe(ROOM, playing);
  await s.presence('occupied');
  s.engine.startMusicFade(
    { target: ROOM, volume: 0.6, durationMs: 5_000 },
    user,
  );
  const r = setup(start + 1_000, s.engine.getMusicIntentSnapshot());
  expect(r.policy()).toMatchObject({
    activeOwner: 'manual',
    baseline: 0.3,
    effectiveTarget: 0.6,
  });
  expect(r.engine.state.music.fades).toEqual({});
  expect(r.engine.getMusicState(ROOM).observed.volume).toBeNull();
  r.clock.advanceBy(30_000);
  expect(r.adapter.dispatched).toEqual([]);
});

it.each([true, false])(
  'preserves temporary BILRESA restore=%s across restart without releasing manual hold',
  async (priorEnabled) => {
    const scenes = [
      { id: 'scene.everyday_light', name: 'Day', lighting: {} },
      { id: 'scene.all_off', name: 'Off', lighting: {} },
    ];
    const s = musicRoom({ scenes });
    if (!priorEnabled) await s.engine.handleBilresaPress('2', 'multi_press_1');
    await s.engine.requestMusic(ROOM, { property: 'volume', value: 0.4 }, user);
    await s.engine.handleBilresaPress('2', 'long_press');
    const snapshot = s.engine.getMusicIntentSnapshot();
    expect(snapshot).toMatchObject({
      volumeAutomationEnabled: false,
      temporaryVolumeAutomationRestore: priorEnabled,
    });
    // Restarted without a player adapter.
    const r = new LugnEngine(s.clock, {
      deviceIds: [],
      scenes,
      restoredMusicIntent: snapshot,
      restoredLightingIntent: s.engine.getLightingIntentSnapshot(),
      music: { targets: { [ROOM]: [] } },
    });
    try {
      await r.handleBilresaPress('2', 'long_press');
      expect(r.getMusicIntentSnapshot()).toMatchObject({
        volumeAutomationEnabled: priorEnabled,
        temporaryVolumeAutomationRestore: null,
        targets: { [ROOM]: { manualVolume: { volume: 0.4 } } },
      });
    } finally {
      r.dispose();
    }
  },
);

it.each(['paused', 'unknown'] as const)(
  'does not start DJ on a short return from %s playback',
  async (playback) => {
    const s = setup();
    s.adapter.observe(ROOM, { ...playing, playback });
    await s.presence('occupied');
    await s.presence('confirmed_empty');
    s.clock.advanceBy(60_000);
    await s.presence('unknown');
    await s.presence('occupied');
    expect(s.starts()).toEqual([]);
  },
);
