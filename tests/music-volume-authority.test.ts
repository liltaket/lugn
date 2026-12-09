import { expect, it, vi } from 'vitest';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import type { MusicOptions } from '../src/application/music-controller.js';
import type { Provenance } from '../src/core/schemas.js';
import { flush } from './support/async.js';
import { musicRoom, ROOM } from './support/music.js';

const OTHER = 'music.other';
const human = {
  actor: { type: 'user', id: 'nest-dashboard:bed' },
  source: 'lugn.cast_dashboard.bed',
  requestId: 'authority-tap',
  reason: 'Volume authority selector',
} satisfies Provenance;
const automatic = { actor: { type: 'automation' as const } };
const values = {
  playback: 'paused' as const,
  volume: 0.3,
  source: 'Optical',
  title: null,
};

function setup(observationTrusted?: MusicOptions['observationTrusted']) {
  const s = musicRoom({
    targets: [ROOM, OTHER],
    observe: values,
    ...(observationTrusted ? { music: { observationTrusted } } : {}),
  });
  const registry = new CapabilityRegistry(s.engine);
  const select = (mode: 'auto' | 'manual', target = ROOM, provenance = human) =>
    registry.invoke('music.setVolumeAuthority', { target, mode }, provenance);
  const volume = (
    value: number,
    provenance: Parameters<typeof s.engine.requestMusic>[2],
  ) => s.engine.requestMusic(ROOM, { property: 'volume', value }, provenance);
  const report = (volume: number, commandId?: string) =>
    s.adapter.observe(ROOM, { ...values, volume }, true, commandId);
  return { ...s, registry, select, volume, report };
}

it('claims trusted current volume for Manual without a command or baseline rewrite, and records provenance for both modes', async () => {
  const s = setup();
  await s.presence('occupied');
  const baseline = s.policy().baseline;
  const change = structuredClone(s.engine.state.music.volumeChanges);
  const result = await s.select('manual');
  expect(result.policy).toMatchObject({
    activeOwner: 'manual',
    baseline,
    selectorIntent: { volume: 0.3, provenance: human },
    lastAuthorityIntent: { mode: 'manual', provenance: human },
  });
  expect(s.adapter.dispatched).toHaveLength(0);
  expect(
    s.engine.getMusicIntentSnapshot().targets[ROOM]?.manualVolume,
  ).toBeNull();
  expect(s.engine.state.music.volumeChanges).toEqual(change);
  expect(s.engine.state.music.decisions?.at(-1)).toMatchObject({
    reason: { kind: 'volume', value: 'manual_hold' },
  });
  await s.select('auto');
  expect(s.policy()).toMatchObject({
    policyEnabled: true,
    activeOwner: 'lugn',
    manualHold: null,
    selectorIntent: null,
    lastAuthorityIntent: { mode: 'auto', provenance: human },
  });
  expect(s.adapter.dispatched).toHaveLength(0);
});

it('keeps duplicate room/count/home samples and minute ticks from stealing selector intent', async () => {
  const s = setup();
  await s.engine.handleHomePresence('home');
  await s.presence('occupied');
  await s.select('manual');
  const intent = s.policy().selectorIntent;
  for (let i = 0; i < 3; i++) {
    await s.presence('occupied');
    await s.engine.handleHomePresence('home');
    s.clock.advanceBy(60_000);
  }
  expect(s.policy().selectorIntent).toEqual(intent);
  expect(s.adapter.dispatched).toHaveLength(0);
  expect(() => s.volume(0.5, automatic)).toThrow('held');
});

it('selects Manual at the start of a new visit without a volume command', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.presence('confirmed_empty', 0);
  await s.select('manual');
  expect(s.volumeCommands()).toHaveLength(0);
});

it('Auto re-evaluates a target while policy is already enabled without touching other holds or playback', async () => {
  const s = setup();
  s.clock.advanceBy(10 * 60 * 60_000); // 22:00
  await s.presence('occupied');
  await s.select('manual');
  await s.select('manual', OTHER);
  s.clock.advanceBy(30 * 60_000);
  await flush();
  expect(s.adapter.dispatched).toHaveLength(0);
  await s.select('auto');
  await flush();
  expect(s.adapter.dispatched).toEqual([
    expect.objectContaining({
      target: ROOM,
      requested: { property: 'volume', value: 0.2625 },
    }),
  ]);
  expect(s.policy(OTHER).activeOwner).toBe('manual');
  expect(s.policy().manualHold).toBeNull();
});

it.each(['empty', 'away', 'unknown'] as const)(
  'Auto releases ownership but respects %s and never plays',
  async (gate) => {
    const s = setup();
    await s.presence('occupied');
    if (gate === 'empty') await s.presence('confirmed_empty', 0);
    else if (gate === 'away') await s.engine.handleHomePresence('away');
    else await s.presence('unknown', null);
    await s.select('manual');
    const before = s.adapter.dispatched.length;
    await s.select('auto');
    expect(s.policy()).toMatchObject({
      manualHold: null,
      activeOwner: 'none',
      policyActive: false,
    });
    expect(s.adapter.dispatched).toHaveLength(before);
  },
);

it('real volume adjustments replace soft intent and retain manual continuity until explicit Auto handback', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.select('manual');
  const command = await s.volume(0.4, human);
  s.report(0.4, command.id);
  await s.select('manual');
  expect(s.policy()).toMatchObject({
    selectorIntent: null,
    manualHold: { volume: 0.4 },
  });
  await s.presence('occupied', 2);
  await s.presence('confirmed_empty', 0);
  s.clock.advanceBy(60_000);
  await s.presence('occupied');
  expect(s.policy().activeOwner).toBe('manual');
  await s.select('auto');
  expect(s.policy().manualHold).toBeNull();
});

it('physical volume adjustments replace selector intent and survive count changes', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.select('manual');
  s.report(0.5);
  await s.presence('occupied', 2);
  expect(s.policy()).toMatchObject({
    selectorIntent: null,
    manualHold: {
      volume: 0.5,
      provenance: { actor: { type: 'home_assistant' } },
    },
  });
});

it('keeps Pause independent through Manual and Auto', async () => {
  const s = setup();
  await s.presence('occupied');
  const pause = await s.engine.requestMusic(
    ROOM,
    { property: 'playback', value: 'paused' },
    human,
  );
  s.adapter.observe(ROOM, values, true, pause.id);
  const hold = s.playbackPolicy().manualPause;
  await s.select('manual');
  await s.select('auto');
  expect(s.playbackPolicy().manualPause).toEqual(hold);
  expect(s.adapter.dispatched).toHaveLength(1);
});

it('serializes rapid taps by synchronous intent updates and keeps targets isolated', async () => {
  const s = setup();
  await s.presence('occupied');
  await Promise.all([
    s.select('manual'),
    s.select('auto'),
    s.select('manual'),
    s.select('manual', OTHER),
  ]);
  expect(s.policy().activeOwner).toBe('manual');
  await s.select('auto');
  expect(s.policy(OTHER).activeOwner).toBe('manual');
  expect(s.adapter.dispatched).toHaveLength(0);
});

it.each(['auto', 'manual'] as const)(
  'rejects %s for offline/unknown volume and active fades without mutating intent',
  async (mode) => {
    const s = setup();
    s.adapter.observe(ROOM, { ...values, volume: null }, false);
    await expect(s.select(mode)).rejects.toMatchObject({
      code: 'volume_unavailable',
    });
    expect(s.policy().lastAuthorityIntent).toBeNull();
    s.adapter.observe(ROOM, values);
    s.engine.startMusicFade(
      { target: ROOM, volume: 0.4, durationMs: 10_000 },
      human,
    );
    await expect(s.select(mode)).rejects.toMatchObject({
      code: 'fade_active',
    });
    expect(s.policy().lastAuthorityIntent).toBeNull();
  },
);

it('rejects pending commands including feedback-before-service-response and permits settled selection', async () => {
  const s = setup();
  let release = () => {};
  await s.presence('occupied');
  const dispatch = s.adapter.dispatch.bind(s.adapter);
  vi.spyOn(s.adapter, 'dispatch').mockImplementationOnce(async (command) => {
    await dispatch(command);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  const request = s.volume(0.4, human);
  await flush();
  await expect(s.select('manual')).rejects.toMatchObject({
    code: 'volume_pending',
  });
  s.report(0.4, s.adapter.dispatched[0]!.id);
  await expect(s.select('auto')).rejects.toMatchObject({
    code: 'volume_pending',
  });
  release();
  await request;
  await s.select('auto');
  expect(s.policy().manualHold).toBeNull();
});

it('validates typed input, configured targets and human actor before changing authority', async () => {
  const s = setup();
  await expect(
    s.registry.invoke(
      'music.setVolumeAuthority',
      { target: ROOM, mode: 'off' },
      human,
    ),
  ).rejects.toThrow();
  await expect(s.select('manual', 'music.missing')).rejects.toMatchObject({
    code: 'target_not_configured',
  });
  await expect(
    s.registry.invoke(
      'music.setVolumeAuthority',
      { target: ROOM, mode: 'manual' },
      automatic,
    ),
  ).rejects.toMatchObject({ code: 'human_actor_required' });
  expect(s.policy().manualHold).toBeNull();
});

it('Auto releases a hold and enables a disabled global policy', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.select('manual');
  await s.engine.handleBilresaPress('2', 'multi_press_1');
  expect(s.policy().selectorIntent).not.toBeNull();
  await s.select('manual');
  await s.select('auto');
  expect(s.policy()).toMatchObject({
    manualHold: null,
    activeOwner: 'lugn',
    policyEnabled: true,
    activityReason: 'active',
  });
  expect(s.adapter.dispatched).toHaveLength(0);
});

it.each(['user', 'automation'] as const)(
  'protects a mode selection from delayed older %s feedback',
  async (type) => {
    const s = setup();
    await s.presence('occupied');
    const old = await s.volume(0.4, { actor: { type } });
    s.report(0.4, old.id);
    s.report(0.5);
    await s.select('auto');
    s.report(0.4);
    expect(s.policy()).toMatchObject({
      activeOwner: 'lugn',
      baseline: 0.3,
      manualReference: null,
      manualHold: null,
    });
    expect(s.policy().authorityControlBlocked).toBe('volume_unavailable');
    // Correlated repeats and metadata duplicates remain feedback, not new intent.
    s.report(0.4, old.id);
    s.adapter.observe(ROOM, { ...values, volume: 0.4, title: 'Next' });
    expect(s.policy().manualHold).toBeNull();
    s.report(0.55);
    expect(s.policy()).toMatchObject({
      activeOwner: 'manual',
      baseline: 0.3,
      manualReference: 0.55,
      selectorIntent: null,
    });
  },
);

it('a timed-out command cannot retry or rewrite a newer selector hold', async () => {
  const s = setup();
  await s.presence('occupied');
  const old = await s.volume(0.4, automatic);
  s.clock.advanceBy(10_001);
  await flush();
  await s.select('manual');
  expect(s.policy().effectiveTarget).toBe(0.3);
  s.report(0.4, old.id);
  s.clock.advanceBy(60_000);
  await flush();
  expect(s.policy()).toMatchObject({
    activeOwner: 'manual',
    effectiveTarget: 0.3,
    selectorIntent: { volume: 0.3 },
  });
  expect(s.adapter.dispatched).toHaveLength(1);
});

it('selecting one target does not invalidate another target automatic recovery', async () => {
  const s = setup();
  Object.assign(s.adapter, {
    readStatus: async (target: string) => ({
      target,
      available: true,
      observedAt: s.clock.now(),
      values,
    }),
  });
  await s.presence('occupied');
  await s.presence('occupied', 2);
  await flush();
  const room = s.adapter.dispatched.find((command) => command.target === ROOM)!;
  s.report(0.2, room.id);
  await s.select('manual');
  s.clock.advanceBy(10_001);
  await flush();
  s.clock.advanceBy(5_000);
  await flush();
  expect(
    s.adapter.dispatched.filter((command) => command.target === OTHER),
  ).toHaveLength(2);
  expect(s.policy().activeOwner).toBe('manual');
});

it('a repeated Manual tap refreshes trusted selector volume without creating adjustment semantics', async () => {
  const s = setup();
  await s.presence('occupied');
  await s.select('manual');
  s.report(0.304);
  const provenance = { ...human, requestId: 'second-tap' };
  await s.select('manual', ROOM, provenance);
  expect(s.policy()).toMatchObject({
    selectorIntent: { volume: 0.304, provenance },
    baseline: 0.3,
  });
  await s.presence('occupied', 2);
  expect(s.policy().manualHold).not.toBeNull();
});

it.each(['auto', 'manual'] as const)(
  'rechecks live upstream trust for %s even when cached available volume is old',
  async (mode) => {
    let trusted = true;
    const trust = vi.fn((target: string) => target !== ROOM || trusted);
    const s = setup(trust);
    await s.presence('occupied');
    await s.select('manual');
    const before = s.policy();
    const durableIntent = s.engine.getMusicIntentSnapshot();
    expect(before.authorityControlBlocked).toBeNull();
    s.clock.advanceBy(60 * 60_000);
    trusted = false; // No new adapter observation or engine publication.
    await expect(s.select(mode)).rejects.toMatchObject({
      code: 'volume_unavailable',
    });
    expect(s.engine.state.music.devices[ROOM]).toMatchObject({
      availability: 'available',
      observed: { volume: 0.3 },
    });
    expect(s.policy()).toMatchObject({
      authorityControlBlocked: 'volume_unavailable',
      selectorIntent: before.selectorIntent,
      lastAuthorityIntent: before.lastAuthorityIntent,
      baseline: before.baseline,
      manualHold: before.manualHold,
    });
    expect(s.engine.getMusicIntentSnapshot()).toEqual(durableIntent);
    expect(s.adapter.dispatched).toHaveLength(0);
    expect(s.policy(OTHER).authorityControlBlocked).toBeNull();
    expect(trust).toHaveBeenCalledWith(ROOM);
    trusted = true;
    await s.select(mode);
    expect(s.policy().authorityControlBlocked).toBeNull();
  },
);
