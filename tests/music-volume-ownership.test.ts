import { describe, expect, it, vi } from 'vitest';
import type { Actor, MusicObservationValues } from '../src/core/schemas.js';
import { flush as flushRounds } from './support/async.js';
import {
  musicRoom,
  NOON,
  ROOM,
  type MusicRoomOptions,
} from './support/music.js';

const playing = {
  playback: 'playing' as const,
  volume: 0.3,
  source: 'Spotify',
  title: 'Track',
};
const auto = { actor: { type: 'automation' as const }, source: 'test' };
const user = { actor: { type: 'user' as const }, source: 'dashboard' };
const continuityMs = 20 * 60_000;
const flush = () => flushRounds(12);

function setup(
  start: string | number = '2026-10-04T21:59:00+02:00',
  options: Pick<
    MusicRoomOptions<never>,
    'roomSessionContinuityMs' | 'scenes'
  > = {},
) {
  const s = musicRoom({
    start,
    roomSessionContinuityMs: continuityMs,
    observe: playing,
    ...options,
  });
  type Provenance = Parameters<typeof s.engine.requestMusic>[2];
  const volume = (value: number, provenance: Provenance = user) =>
    s.engine.requestMusic(ROOM, { property: 'volume', value }, provenance);
  const fade = (volume: number, durationMs: number, provenance: Provenance) =>
    s.engine.startMusicFade({ target: ROOM, volume, durationMs }, provenance);
  const fadeStatus = () => s.engine.state.music.fades[ROOM]?.status;
  /** The player reports `values` over the playing state. */
  const report = (
    values: Partial<MusicObservationValues>,
    commandId?: string,
  ) => s.adapter.observe(ROOM, { ...playing, ...values }, true, commandId);
  const manual = async (type: Actor['type'] = 'user', value = 0.4) => {
    const command = await volume(value, { actor: { type }, source: 'test' });
    report({ volume: value }, command.id);
    return command;
  };
  const commandStatus = (id: string) =>
    s.engine.state.music.commands.find((command) => command.id === id)?.status;
  return { ...s, volume, fade, fadeStatus, report, manual, commandStatus };
}

it.each(['user', 'physical_remote', 'home_assistant'] as const)(
  'holds volume for %s through repeated occupancy, person changes and night offsets',
  async (type) => {
    const s = setup();
    await s.presence('occupied');
    await s.manual(type);
    const count = s.volumeCommands().length;
    await s.presence('occupied', 2);
    s.clock.advanceBy(3 * 60 * 60_000);
    await flush();
    expect(s.volumeCommands()).toHaveLength(count);
    expect(s.policy()).toMatchObject({
      activeOwner: 'manual',
      lastIntentActor: 'manual',
      policyEnabled: true,
      policyActive: false,
      activityReason: 'manual_hold',
      baselineSource: 'configured',
      manualHold: { expiresAt: null },
    });
    expect(s.engine.getMusicState(ROOM).observed.volume).toBe(0.4);
  },
);

it.each([0, 0.01, 0.95, 1])(
  'preserves exact manual volume %s outside the automatic caps',
  async (volume) => {
    const s = setup('2026-10-04T23:30:00+02:00');
    await s.presence('occupied');
    await s.manual('user', volume);
    const count = s.volumeCommands().length;
    await s.presence('occupied', 2);
    s.clock.advanceBy(7 * 60 * 60_000);
    await flush();
    expect(s.volumeCommands()).toHaveLength(count);
    expect(s.policy()).toMatchObject({
      manualHold: { volume },
      effectiveTarget: volume,
      policyActive: false,
    });
    expect(s.engine.getMusicState(ROOM).observed.volume).toBe(volume);
  },
);

it('keeps ownership across a short confirmed absence and home/unknown transitions', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.manual();
  await s.presence('confirmed_empty', 0);
  expect(s.policy().manualHold?.expiresAt).toBeNull();
  s.clock.advanceBy(5 * 60_000);
  await s.presence('unknown', null);
  await s.engine.handleHomePresence('away');
  await s.engine.handleHomePresence('home');
  await s.presence('confirmed_empty', 0);
  expect(s.policy().manualHold?.expiresAt).toBeNull();
  const count = s.volumeCommands().length;
  s.clock.advanceBy(continuityMs - 5 * 60_000 - 1);
  await s.presence('occupied', 2);
  expect(s.policy().manualHold?.expiresAt).toBeNull();
  s.clock.advanceBy(60_000);
  await flush();
  expect(s.volumeCommands()).toHaveLength(count);
  expect(s.policy().activeOwner).toBe('manual');
});

it('resets manual mode at the absence boundary without sending until eligible', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.manual();
  await s.presence('confirmed_empty', 0);
  await s.presence('unknown', null);
  const count = s.volumeCommands().length;
  s.clock.advanceBy(continuityMs - 1);
  expect(s.policy().activeOwner).toBe('manual');
  s.clock.advanceBy(1);
  expect(s.policy().manualHold).toBeNull();
  expect(s.policy().policyActive).toBe(false);
  expect(s.volumeCommands()).toHaveLength(count);
  await s.engine.handleHomePresence('away');
  await s.presence('occupied');
  expect(s.volumeCommands()).toHaveLength(count);
  await s.engine.handleHomePresence('unknown');
  await flush();
  expect(s.policy().activeOwner).toBe('lugn');
  expect(s.volumeCommands().length).toBeGreaterThan(count);
});

describe('the absence deadline of a manual volume on a paused player', () => {
  async function manualThenLeave() {
    const s = musicRoom();
    s.adapter.observe(ROOM, {
      playback: 'paused',
      volume: 0.4,
      source: 'Spotify',
      title: null,
    });
    await s.presence('occupied');
    await s.engine.requestMusic(
      ROOM,
      { property: 'volume', value: 0.45 },
      user,
    );
    await s.presence('confirmed_empty');
    return s;
  }

  it('moves with a newer manual adjustment made while the room is empty', async () => {
    const s = await manualThenLeave();
    s.clock.advanceBy(1_000);
    await s.engine.requestMusic(ROOM, { property: 'volume', value: 0.5 }, user);
    s.clock.advanceBy(continuityMs - 1_000);
    expect(s.policy().mode).toBe('manual');
    s.clock.advanceBy(1_000);
    expect(s.policy().mode).toBe('auto');
  });

  it('is cancelled by a short return and starts afresh on the next exit', async () => {
    const s = await manualThenLeave();
    s.clock.advanceBy(10 * 60_000);
    await s.presence('occupied');
    s.clock.advanceBy(15 * 60_000);
    expect(s.policy().mode).toBe('manual');
    await s.presence('confirmed_empty');
    s.clock.advanceBy(continuityMs - 1);
    expect(s.policy().mode).toBe('manual');
    s.clock.advanceBy(1);
    expect(s.policy().mode).toBe('auto');
  });
});

it('does not start an absence clock from unknown presence alone', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.manual();
  await s.presence('unknown', null);
  s.clock.advanceBy(2 * continuityMs);
  await s.presence('occupied');
  expect(s.policy().activeOwner).toBe('manual');
});

it.each(['confirmed_empty', 'unknown'] as const)(
  'new human intent while %s delays volume reset without renewing playback',
  async (presence) => {
    const s = setup(NOON);
    await s.presence('occupied');
    await s.manual();
    await s.presence('confirmed_empty', 0);
    s.clock.advanceBy(continuityMs);
    s.report({ volume: 0.4, playback: 'paused' });
    await s.presence(presence, null);
    await s.manual('user', 0.5);
    expect(s.policy().manualHold?.expiresAt).toBeNull();
    s.clock.advanceBy(60_000);
    await s.presence('confirmed_empty', 0);
    expect(s.policy().manualHold?.expiresAt).toBeNull();
    s.clock.advanceBy(continuityMs - 60_001);
    expect(s.policy().manualHold).not.toBeNull();
    s.clock.advanceBy(1);
    expect(s.policy().manualHold).toBeNull();
    const before = s.adapter.dispatched.length;
    // Manual helper reported playing; reset playback before the long return.
    s.report({ volume: 0.5, playback: 'idle' });
    await s.presence('occupied');
    const sent = s.adapter.dispatched.slice(before).map((c) => c.requested);
    expect(sent).toContainEqual({ property: 'preset', value: 'spotify_dj' });
    expect(sent).not.toContainEqual({ property: 'playback', value: 'playing' });
  },
);

it('human fade crossing an absence deadline retains durable manual mode', async () => {
  const s = setup(NOON);
  await s.presence('occupied');
  await s.manual();
  await s.presence('confirmed_empty', 0);
  s.clock.advanceBy(continuityMs - 1_000);
  s.report({ volume: 0.4 });
  s.fade(0.419, 2_000, user);
  s.clock.advanceBy(1_000);
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    manualHold: { expiresAt: null },
    policyActive: false,
  });
  s.clock.advanceBy(1_000);
  await flush();
  s.report({ volume: 0.419 }, s.volumeCommands().at(-1)?.id);
  s.clock.advanceBy(2_000);
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    manualHold: { expiresAt: null },
    baseline: 0.3,
    manualReference: 0.419,
  });
});

it('rejects competing nonhuman direct and fade commands without disturbing a manual fade', async () => {
  const s = setup();
  await s.presence('occupied');
  s.fade(0.4, 2_000, user);
  expect(() => s.volume(0.7, auto)).toThrow('held');
  expect(() => s.fade(0.7, 10_000, auto)).toThrow('held');
  expect(s.fadeStatus()).toBe('active');
  s.clock.advanceBy(400);
  await flush();
  expect(s.volumeCommands()).toHaveLength(1);
  expect(s.policy().activeOwner).toBe('manual');
});

it('reschedules actual policy work after occupied away → unknown', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.engine.handleHomePresence('away');
  await s.engine.handleHomePresence('unknown');
  expect(s.policy().policyActive).toBe(true);
  s.clock.advanceBy(10 * 60_000);
  await flush();
  expect(s.volumeCommands().length).toBeGreaterThan(0);
});

it.each(['automation', 'routine', 'agent'] as const)(
  'blocks every nonhuman %s command while preserving playback ownership',
  async (type) => {
    const s = setup();
    await s.presence('occupied');
    await s.manual();
    const before = s.volumeCommands().length;
    expect(() => s.volume(0.7, { actor: { type } })).toThrow('held');
    expect(s.volumeCommands()).toHaveLength(before);
    await s.engine.requestMusic(
      ROOM,
      { property: 'playback', value: 'paused' },
      user,
    );
    await s.engine.requestMusic(
      ROOM,
      { property: 'playback', value: 'playing' },
      user,
    );
    expect(s.policy().activeOwner).toBe('manual');
  },
);

it.each(['unknown', 'away', 'disabled', 'empty'] as const)(
  'stops future automatic fade steps when %s, but allows human fades',
  async (suppression) => {
    const s = setup(NOON);
    await s.presence('occupied');
    s.fade(0.4, 2_000, auto);
    s.clock.advanceBy(400);
    await flush();
    const first = s.volumeCommands().at(-1)!;
    expect(first.requested.property).toBe('volume');
    if (suppression === 'unknown') await s.presence('unknown', null);
    else if (suppression === 'empty') await s.presence('confirmed_empty', 0);
    else if (suppression === 'away') await s.engine.handleHomePresence('away');
    else await s.engine.handleBilresaPress('2', 'multi_press_1');
    expect(s.fadeStatus()).toBe('cancelled');
    const count = s.volumeCommands().length;
    s.report({ volume: 0.32 }, first.id);
    s.clock.advanceBy(5_000);
    await flush();
    expect(s.volumeCommands()).toHaveLength(count);
    s.report({ volume: 0.32 });
    s.fade(0.34, 1_000, user);
    s.clock.advanceBy(1_000);
    await flush();
    expect(s.volumeCommands()).toHaveLength(count + 1);
    expect(s.policy().activeOwner).toBe('manual');
  },
);

it('human direct volume supersedes an automatic fade and delayed terminal callback', async () => {
  const s = setup(NOON);
  let rejectDispatch: ((error: Error) => void) | undefined;
  await s.presence('occupied');
  const original = s.adapter.dispatch.bind(s.adapter);
  vi.spyOn(s.adapter, 'dispatch').mockImplementationOnce(async (command) => {
    await original(command);
    return new Promise<void>((_resolve, reject) => {
      rejectDispatch = reject;
    });
  });
  s.fade(0.4, 2_000, auto);
  s.clock.advanceBy(400);
  await flush();
  await s.manual('user', 0.5);
  expect(s.fadeStatus()).toBe('cancelled');
  rejectDispatch?.(new Error('late automatic failure'));
  await flush();
  s.clock.advanceBy(20_000);
  await flush();
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    baseline: 0.3,
    manualReference: 0.5,
  });
  expect(s.volumeCommands()).toHaveLength(2);
});

it('feedback arriving before an older automatic service response cannot replace newer manual intent', async () => {
  const s = setup(NOON);
  let resolveDispatch: (() => void) | undefined;
  await s.presence('occupied');
  const original = s.adapter.dispatch.bind(s.adapter);
  vi.spyOn(s.adapter, 'dispatch').mockImplementationOnce(async (command) => {
    await original(command);
    return new Promise<void>((resolve) => {
      resolveDispatch = resolve;
    });
  });
  const older = s.volume(0.6, auto);
  await flush();
  await s.manual('user', 0.5);
  s.report({ volume: 0.6 });
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    baseline: 0.3,
    manualReference: 0.5,
    effectiveTarget: 0.5,
  });
  resolveDispatch?.();
  await older;
  expect(s.policy().manualReference).toBe(0.5);
});

it('an external WiiM change interrupts a fade even within its segment tolerance', async () => {
  const s = setup(NOON);
  await s.presence('occupied');
  s.fade(0.4, 2_000, auto);
  s.clock.advanceBy(400);
  await flush();
  // 0.31 falls inside the 0.30 → 0.32 segment, but does not match its command.
  s.report({ volume: 0.31 });
  expect(s.fadeStatus()).toBe('interrupted');
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    baseline: 0.3,
    manualReference: 0.31,
  });
  const count = s.volumeCommands().length;
  s.clock.advanceBy(10_000);
  await flush();
  expect(s.volumeCommands()).toHaveLength(count);
});

it('older automatic feedback cannot interrupt a replacement human fade or commit its stale baseline', async () => {
  const s = setup(NOON);
  await s.presence('occupied');
  const older = await s.volume(0.6, auto);
  s.fade(0.319, 1_000, user);
  s.report({ volume: 0.6 });
  expect(s.fadeStatus()).toBe('active');
  expect(s.policy().baseline).toBe(0.3);
  s.clock.advanceBy(1_000);
  await flush();
  const latest = s.volumeCommands().at(-1)!;
  expect(latest.id).not.toBe(older.id);
  s.report({ volume: 0.319 }, latest.id);
  s.clock.advanceBy(2_000);
  expect(s.fadeStatus()).toBe('completed');
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    baseline: 0.3,
    manualReference: 0.319,
  });
});

it.each(['pending', 'unconfirmed', 'confirmed', 'correlated'] as const)(
  'protects newer manual baseline from older %s automatic volume feedback',
  async (status) => {
    const s = setup(NOON);
    await s.presence('occupied');
    const older = await s.volume(0.35, auto);
    if (status === 'confirmed') s.report({ volume: 0.35 }, older.id);
    if (status === 'unconfirmed') s.clock.advanceBy(10_000);
    await s.manual('user', 0.5);
    if (status === 'correlated') s.clock.advanceBy(60_000);
    s.report({ volume: 0.35 }, status === 'correlated' ? older.id : undefined);
    expect(s.engine.getMusicState(ROOM).observed.volume).toBe(0.35);
    expect(s.policy()).toMatchObject({
      activeOwner: 'manual',
      baseline: 0.3,
      manualReference: 0.5,
    });
    // A metadata-only repeat does not replace ownership or baseline either.
    s.report({ volume: 0.35, title: 'Next track' });
    expect(s.policy().manualReference).toBe(0.5);
    s.report({ volume: 0.55 });
    expect(s.policy().manualReference).toBe(0.55);
    // Consumed attribution must not swallow another genuine physical visit
    // to the older level, including when that old command was superseded.
    s.report({ volume: 0.35 });
    expect(s.policy().manualReference).toBe(0.35);
  },
);

it('keeps Pause through absence and explicit volume hand-back while the visit remains open', async () => {
  const s = setup(NOON, { roomSessionContinuityMs: 25 * 60_000 });
  await s.presence('occupied');
  await s.manual();
  const pause = await s.engine.requestMusic(
    ROOM,
    { property: 'playback', value: 'paused' },
    user,
  );
  s.report({ volume: 0.4, playback: 'paused' }, pause.id);
  await s.presence('confirmed_empty', 0);
  s.clock.advanceBy(continuityMs);
  await s.presence('occupied');
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  expect(s.policy().mode).toBe('auto');
  expect(s.policy().manualHold).toBeNull();
  expect(() =>
    s.engine.requestMusic(
      ROOM,
      { property: 'playback', value: 'playing' },
      auto,
    ),
  ).toThrow('pause');
  expect(
    s.adapter.dispatched.some((c) => c.requested.property === 'preset'),
  ).toBe(false);
});

it('BILRESA enable and temporary all-off restore preserve manual ownership', async () => {
  const s = setup(NOON, {
    scenes: [
      { id: 'scene.everyday_light', name: 'Day', lighting: {} },
      { id: 'scene.all_off', name: 'Off', lighting: {} },
    ],
  });
  await s.presence('occupied');
  await s.volume(0.4);
  await s.engine.handleBilresaPress('2', 'long_press');
  await s.engine.handleBilresaPress('2', 'long_press');
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    policyEnabled: true,
  });
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    manualHold: { volume: 0.4 },
    policyEnabled: true,
  });
  expect(() => s.volume(0.35, auto)).toThrow('held');
});

it('deliberate enable preserves an active human fade authority until its terminal state', async () => {
  const s = setup(NOON);
  await s.presence('occupied');
  s.fade(0.319, 1_000, user);
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  const held = {
    activeOwner: 'manual',
    manualHold: { volume: 0.319 },
    policyActive: false,
  };
  expect(s.policy()).toMatchObject(held);
  expect(() => s.volume(0.7, auto)).toThrow('held');
  expect(() => s.fade(0.7, 10_000, auto)).toThrow('held');
  s.clock.advanceBy(1_000);
  await flush();
  s.report({ volume: 0.319 }, s.volumeCommands().at(-1)?.id);
  s.clock.advanceBy(2_000);
  expect(s.policy()).toMatchObject(held);
  expect(() => s.volume(0.5, auto)).toThrow('held');
});

it('unavailable sensor/device feedback keeps human ownership and reports actual automatic inactivity', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.manual();
  s.adapter.observe(ROOM, { ...playing, volume: null }, false);
  await s.presence('unknown', null);
  s.clock.advanceBy(2 * continuityMs);
  s.report({ volume: 0.4 });
  await s.presence('occupied');
  expect(s.policy().activeOwner).toBe('manual');
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  s.adapter.observe(ROOM, { ...playing, volume: null }, false);
  expect(s.policy()).toMatchObject({
    policyActive: false,
    activityReason: 'volume_unavailable',
    activeOwner: 'manual',
  });
});

it.each(['deferred response', 'metadata repeat'] as const)(
  'keeps stale classification through %s during a replacement human fade',
  async (scenario) => {
    const s = setup(NOON);
    let release = () => {};
    await s.presence('occupied');
    const older = await s.volume(0.6, auto);
    if (scenario === 'deferred response') {
      const dispatch = s.adapter.dispatch.bind(s.adapter);
      const response = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(s.adapter, 'dispatch').mockImplementationOnce(
        async (command) => {
          await dispatch(command);
          await response;
        },
      );
    }
    s.fade(0.319, 1_000, user);
    s.clock.advanceBy(1_000);
    await flush();
    s.report({ volume: 0.6 }, older.id);
    expect(s.fadeStatus()).toBe('active');
    if (scenario === 'deferred response') {
      release();
      await flush();
    } else {
      s.report({ volume: 0.6, title: 'Next track' });
    }
    expect(s.fadeStatus()).toBe('active');
    expect(s.policy()).toMatchObject({ baseline: 0.3, effectiveTarget: 0.319 });
    s.report({ volume: 0.319 }, s.volumeCommands().at(-1)?.id);
    s.clock.advanceBy(2_000);
    expect(s.fadeStatus()).toBe('completed');
    expect(s.policy()).toMatchObject({
      baseline: 0.3,
      manualReference: 0.319,
      effectiveTarget: 0.319,
    });
  },
);

it.each(['cancelled', 'unconfirmed'] as const)(
  'does not commit old automatic feedback as the terminal volume of a %s human fade',
  async (status) => {
    const s = setup(NOON);
    await s.presence('occupied');
    const older = await s.volume(0.6, auto);
    s.fade(0.319, 1_000, user);
    s.clock.advanceBy(1_000);
    await flush();
    s.report({ volume: 0.6 }, older.id);
    if (status === 'cancelled') s.engine.cancelMusicFade(ROOM);
    else {
      s.clock.advanceBy(10_001);
      await flush();
    }
    expect(s.fadeStatus()).toBe(status);
    expect(s.engine.getMusicState(ROOM).observed.volume).toBe(0.6);
    expect(s.policy()).toMatchObject({
      activeOwner: 'manual',
      baseline: 0.3,
      effectiveTarget: 0.3,
    });
  },
);

it('accepts current correlated fade feedback after older same-destination feedback', async () => {
  const s = setup(NOON);
  await s.presence('occupied');
  await s.volume(0.319, auto);
  s.fade(0.319, 1_000, user);
  s.clock.advanceBy(1_000);
  await flush();
  const current = s.volumeCommands().at(-1)!;
  s.report({ volume: 0.319 });
  expect(s.commandStatus(current.id)).toBe('confirmed');
  s.report({ volume: 0.319 }, current.id);
  s.clock.advanceBy(2_000);
  expect(s.fadeStatus()).toBe('completed');
  expect(s.policy()).toMatchObject({
    baseline: 0.3,
    manualReference: 0.319,
    effectiveTarget: 0.319,
  });
});

it('keeps repeated current correlated feedback as feedback while a fade settles', async () => {
  const s = setup(NOON);
  await s.presence('occupied');
  const older = await s.volume(0.6, auto);
  s.fade(0.319, 1_000, user);
  s.clock.advanceBy(1_000);
  await flush();
  const current = s.volumeCommands().at(-1)!;
  s.report({ volume: 0.319 }, current.id);
  expect(s.fadeStatus()).toBe('settling');
  const hold = s.policy().manualHold;
  s.report({ volume: 0.6 }, older.id);
  s.report({ volume: 0.319 }, current.id);
  expect(s.fadeStatus()).toBe('settling');
  expect(s.policy().manualHold).toEqual(hold);
  s.clock.advanceBy(2_000);
  expect(s.fadeStatus()).toBe('completed');
  expect(s.policy()).toMatchObject({
    baseline: 0.3,
    manualReference: 0.319,
    effectiveTarget: 0.319,
  });
});
