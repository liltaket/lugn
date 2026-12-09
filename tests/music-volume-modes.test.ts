import { expect, it } from 'vitest';
import {
  defaultMusicVolumeSettings,
  type MusicVolumeSettings,
} from '../src/core/music-volume-settings.js';
import type { MusicIntentSnapshot, Presence } from '../src/core/schemas.js';
import { flush } from './support/async.js';
import { musicRoom, ROOM } from './support/music.js';

const OTHER = 'music.other';
const human = { actor: { type: 'user' as const }, source: 'dashboard' };
const values = {
  playback: 'paused' as const,
  volume: 0.3,
  source: 'Optical',
  title: null,
};
function setup(
  settings: MusicVolumeSettings = structuredClone(defaultMusicVolumeSettings),
  restoredMusicIntent?: MusicIntentSnapshot,
  seedVolumes: Record<string, number> = {},
) {
  const s = musicRoom({
    start: '2026-10-18T12:00:00+02:00',
    targets: [ROOM, OTHER],
    scenes: [
      { id: 'scene.all_off', name: 'Off', lighting: {} },
      { id: 'scene.everyday_light', name: 'Day', lighting: {} },
    ],
    musicVolumeSettings: settings,
    ...(restoredMusicIntent ? { restoredMusicIntent } : {}),
  });
  const { engine, adapter } = s;
  const commands = (target = ROOM) => s.volumeCommands(target);
  /** Confirms every pending volume command, as the player would. */
  const settle = async () => {
    await flush();
    for (const command of adapter.dispatched) {
      if (command.requested.property !== 'volume') continue;
      const record = engine.state.music.commands.find(
        (item) => item.id === command.id,
      );
      if (record?.status !== 'pending') continue;
      adapter.observe(
        command.target,
        { ...values, volume: command.requested.value },
        true,
        command.id,
      );
    }
    await flush();
  };
  const presence = async (
    count: number | null,
    presence: Presence = 'occupied',
  ) => {
    await s.presence(presence, count);
    await flush();
  };
  const manual = async (volume: number, target = ROOM) => {
    await engine.requestMusic(
      target,
      { property: 'volume', value: volume },
      human,
    );
    await settle();
  };
  const authority = (mode: 'auto' | 'manual', target = ROOM) =>
    engine.setMusicVolumeAuthority({ target, mode }, human);
  const fade = (volume: number) =>
    engine.startMusicFade({ target: ROOM, volume, durationMs: 1_000 }, human);
  for (const target of [ROOM, OTHER])
    adapter.observe(target, { ...values, volume: seedVolumes[target] ?? 0.3 });
  return { ...s, commands, settle, presence, manual, authority, fade };
}
const passive = () => ({
  ...structuredClone(defaultMusicVolumeSettings),
  passiveMultiPersonReductionEnabled: true,
});

it.each(['selector', 'adjustment'] as const)(
  'retains manual %s through BILRESA disable/enable and another player selecting Auto',
  async (intent) => {
    const s = setup();
    await s.presence(1);
    if (intent === 'selector') s.authority('manual');
    else await s.manual(0.45);
    const reference = s.policy().manualReference;
    const before = s.commands().length;
    await s.engine.handleBilresaPress('2', 'multi_press_1');
    await s.engine.handleBilresaPress('2', 'multi_press_1');
    expect(s.policy()).toMatchObject({
      mode: 'manual',
      manualReference: reference,
    });
    expect(s.commands()).toHaveLength(before);
    await s.engine.handleBilresaPress('2', 'multi_press_1');
    s.authority('auto', OTHER);
    await s.settle();
    expect(s.policy()).toMatchObject({
      mode: 'manual',
      manualReference: reference,
    });
    expect(s.policy(OTHER)).toMatchObject({
      mode: 'auto',
      policyEnabled: true,
    });
    expect(s.commands()).toHaveLength(before);
  },
);

it.each([false, true])(
  'explicit Auto supersedes temporary BILRESA restore=%s across restart',
  async (priorEnabled) => {
    const s = setup();
    await s.presence(1);
    await s.manual(0.11);
    if (!priorEnabled) await s.engine.handleBilresaPress('2', 'multi_press_1');
    // Only simulated empty scenes are touched by long presses in this test.
    await s.engine.handleBilresaPress('2', 'long_press');
    s.authority('auto');
    await s.settle();
    const intent = s.engine.getMusicIntentSnapshot();
    expect(intent.temporaryVolumeAutomationRestore).toBe(true);
    const r = setup(s.engine.getMusicVolumeSettings(), intent);
    await r.engine.handleBilresaPress('2', 'long_press');
    expect(r.policy()).toMatchObject({
      mode: 'auto',
      policyEnabled: true,
      configuredBaseline: 0.3,
    });
  },
);

it('keeps independently configured automatic bases separate from human adjustments, fades and restart', async () => {
  const settings = {
    ...structuredClone(defaultMusicVolumeSettings),
    autoBaseVolumes: { [ROOM]: 0.42, [OTHER]: 0.63 },
  };
  const s = setup(settings);
  await s.presence(1);
  await s.settle();
  expect(s.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.42,
  });
  expect(s.commands(OTHER).at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.63,
  });
  await s.manual(0.77);
  s.adapter.observe(OTHER, { ...values, volume: 0.82 });
  expect(s.policy()).toMatchObject({
    mode: 'manual',
    configuredBaseline: 0.42,
    baseline: 0.42,
    manualReference: 0.77,
    target: 0.42,
    effectiveTarget: 0.77,
  });
  expect(s.policy(OTHER)).toMatchObject({
    mode: 'manual',
    configuredBaseline: 0.63,
    manualReference: 0.82,
  });
  const edited = {
    ...settings,
    autoBaseVolumes: { [ROOM]: 0.52, [OTHER]: 0.64 },
  };
  s.engine.applyMusicVolumeSettings(edited);
  expect(s.policy()).toMatchObject({
    configuredBaseline: 0.52,
    manualReference: 0.77,
    effectiveTarget: 0.77,
  });
  const r = setup(edited, s.engine.getMusicIntentSnapshot());
  await r.presence(2);
  expect(r.commands()).toHaveLength(0);
  expect(r.policy()).toMatchObject({
    mode: 'manual',
    configuredBaseline: 0.52,
    manualReference: 0.77,
  });
  s.authority('auto');
  await s.settle();
  expect(s.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.52,
  });
  expect(s.policy(OTHER).mode).toBe('manual');
});

it('resets explicit Manual after a long absence and restart', async () => {
  const s = setup();
  await s.presence(1);
  s.authority('manual');
  await s.presence(2);
  await s.engine.handleHomePresence('away');
  await s.presence(0, 'confirmed_empty');
  s.clock.advanceBy(24 * 60 * 60_000);
  await s.presence(null, 'unknown');
  const intent = s.engine.getMusicIntentSnapshot();
  expect(intent.targets[ROOM]).toMatchObject({
    volumeMode: 'auto',
    selectorIntent: null,
  });
  const r = setup(s.engine.getMusicVolumeSettings(), intent);
  await r.presence(2);
  expect(r.policy()).toMatchObject({
    mode: 'auto',
    manualReference: null,
    configuredBaseline: 0.3,
    passiveReductionActive: false,
  });
  expect(r.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: expect.closeTo(0.2),
  });
});

it('reduces manual reference once and restores it without applying the daily curve or changing mode', async () => {
  const s = setup(passive());
  await s.presence(1);
  await s.manual(0.5);
  await s.presence(2);
  await s.settle();
  expect(s.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.4,
  });
  expect(s.policy()).toMatchObject({
    mode: 'manual',
    manualReference: 0.5,
    effectiveTarget: 0.4,
    configuredBaseline: 0.3,
    passiveReductionActive: true,
  });
  const count = s.commands().length;
  await s.presence(3);
  s.clock.advanceBy(11 * 60 * 60_000);
  await s.settle();
  expect(s.commands()).toHaveLength(count);
  expect(s.policy().manualReference).toBe(0.5);
  expect(s.engine.state.music.volumeChanges?.[ROOM]).toMatchObject({
    provenance: { actor: { type: 'automation', id: 'lugn.music' } },
    volume: 0.4,
  });
  await s.presence(1);
  await s.settle();
  expect(s.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.5,
  });
  expect(s.policy()).toMatchObject({
    mode: 'manual',
    effectiveTarget: 0.5,
    passiveReductionActive: false,
  });
});

it('uses a new human adjustment while reduced as the reversible reference, including clamped restoration', async () => {
  const s = setup(passive());
  await s.presence(1);
  await s.manual(0.5);
  await s.presence(2);
  await s.settle();
  await s.manual(0.45);
  expect(s.policy().manualReference).toBeCloseTo(0.55);
  await s.presence(1);
  await s.settle();
  expect(s.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.55,
  });
  await s.presence(2);
  await s.settle();
  await s.manual(0.97);
  expect(s.policy().manualReference).toBeCloseTo(1.07);
  await s.presence(1);
  await s.settle();
  expect(s.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 1,
  });
  await s.presence(2);
  await s.settle();
  expect(
    (s.commands().at(-1)?.requested as { value: number }).value,
  ).toBeCloseTo(0.97);
  expect(s.policy().configuredBaseline).toBe(0.3);
});

it('preserves a reduced manual reference through restart and settings changes and restores when disabled', async () => {
  const s = setup(passive());
  await s.presence(1);
  await s.manual(0.6);
  await s.presence(2);
  await s.settle();
  const r = setup(passive(), s.engine.getMusicIntentSnapshot(), {
    [ROOM]: 0.5,
  });
  await r.presence(2);
  expect(r.policy()).toMatchObject({
    manualReference: 0.6,
    effectiveTarget: 0.5,
    mode: 'manual',
  });
  const edited = { ...passive(), personOffset: -0.2 };
  r.engine.applyMusicVolumeSettings(edited);
  await r.settle();
  expect(
    (r.commands().at(-1)?.requested as { value: number }).value,
  ).toBeCloseTo(0.4);
  r.engine.applyMusicVolumeSettings({
    ...edited,
    passiveMultiPersonReductionEnabled: false,
  });
  await r.settle();
  expect(r.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.6,
  });
  expect(r.policy()).toMatchObject({
    manualReference: 0.6,
    mode: 'manual',
    passiveReductionActive: false,
  });
});

it('suppresses passive dispatch during unknown count, absence, away or unavailable volume and resumes on a known occupied count', async () => {
  const s = setup(passive());
  await s.presence(1);
  await s.manual(0.5);
  const before = s.commands().length;
  await s.presence(null);
  s.clock.advanceBy(60_000);
  expect(s.commands()).toHaveLength(before);
  await s.presence(0, 'confirmed_empty');
  await s.presence(2, 'unknown');
  await s.engine.handleHomePresence('away');
  await s.presence(2);
  expect(s.commands()).toHaveLength(before);
  s.adapter.observe(ROOM, { ...values, volume: 0.5 }, false);
  await s.engine.handleHomePresence('home');
  await s.presence(2);
  expect(s.commands()).toHaveLength(before);
  s.adapter.observe(ROOM, { ...values, volume: 0.5 });
  await s.presence(2);
  await s.settle();
  expect(s.commands().at(-1)?.requested).toEqual({
    property: 'volume',
    value: 0.4,
  });
  expect(s.policy()).toMatchObject({ mode: 'manual', manualReference: 0.5 });
});

it('keeps the manual fade reference tied to its original person offset if count changes during the fade', async () => {
  const s = setup(passive());
  await s.presence(1);
  await s.manual(0.5);
  await s.presence(2);
  await s.settle();
  const before = s.commands().length;
  s.fade(0.42);
  await s.presence(1);
  expect(s.commands()).toHaveLength(before);
  s.clock.advanceBy(1_000);
  await s.settle();
  s.clock.advanceBy(2_000);
  expect(s.engine.state.music.fades[ROOM]?.status).toBe('completed');
  expect(s.policy().manualReference).toBeCloseTo(0.52);
  expect(s.policy()).toMatchObject({ mode: 'manual', baseline: 0.3 });
  s.clock.advanceBy(60_000);
  await s.settle();
  expect(
    (s.commands().at(-1)?.requested as { value: number }).value,
  ).toBeCloseTo(0.52);
});

it('authorizes only the exact passive direct target and cancels its recovery during unknown count', async () => {
  const s = setup(passive());
  Object.assign(s.adapter, {
    readStatus: async (target: string) => ({
      target,
      available: true,
      observedAt: s.clock.now(),
      values: { ...values, volume: 0.5 },
    }),
  });
  await s.presence(1);
  await s.manual(0.5);
  await s.presence(2);
  const provenance = {
    actor: { type: 'automation' as const, id: 'lugn.music' },
    source: 'presence_music_automation',
    reason: 'set passive room volume',
  };
  expect(() =>
    s.engine.requestMusic(ROOM, { property: 'volume', value: 0.9 }, provenance),
  ).toThrow('held');
  expect(() =>
    s.engine.startMusicFade(
      { target: ROOM, volume: 0.4, durationMs: 1_000 },
      provenance,
    ),
  ).toThrow('held');
  const before = s.commands().length;
  await s.presence(null);
  expect(s.policy().activityReason).toBe('person_count_unknown');
  s.clock.advanceBy(30_000);
  await flush();
  expect(s.commands()).toHaveLength(before);
  expect(s.policy()).toMatchObject({ mode: 'manual', manualReference: 0.5 });
});

it.each(['away', 'disabled', 'unknown', 'unavailable'] as const)(
  'does not remove a person offset from a human adjustment while %s',
  async (gate) => {
    const s = setup(passive());
    await s.presence(2);
    await s.settle();
    if (gate === 'away') await s.engine.handleHomePresence('away');
    if (gate === 'disabled')
      s.engine.applyMusicVolumeSettings({ ...passive(), enabled: false });
    if (gate === 'unknown') await s.presence(2, 'unknown');
    if (gate === 'unavailable')
      s.adapter.observe(ROOM, { ...values, volume: 0.2 }, false);
    await s.manual(0.45);
    expect(s.policy().manualReference).toBe(0.45);
    const before = s.commands().length;
    await s.presence(1);
    if (gate === 'away') await s.engine.handleHomePresence('home');
    if (gate === 'disabled') s.engine.applyMusicVolumeSettings(passive());
    await s.settle();
    s.clock.advanceBy(60_000);
    await s.settle();
    expect(s.policy()).toMatchObject({
      manualReference: 0.45,
      effectiveTarget: 0.45,
      mode: 'manual',
    });
    expect(s.commands()).toHaveLength(before);
  },
);

it('captures an unadjusted human fade reference while away and keeps it on return to one person', async () => {
  const s = setup(passive());
  await s.presence(2);
  await s.settle();
  await s.engine.handleHomePresence('away');
  s.fade(0.219);
  s.clock.advanceBy(1_000);
  await s.settle();
  s.clock.advanceBy(2_000);
  expect(s.policy().manualReference).toBe(0.219);
  const before = s.commands().length;
  await s.presence(1);
  await s.engine.handleHomePresence('home');
  await s.settle();
  expect(s.policy()).toMatchObject({
    manualReference: 0.219,
    effectiveTarget: 0.219,
    mode: 'manual',
  });
  expect(s.commands()).toHaveLength(before);
});

it.each([
  ['while reducing', false],
  ['after the reference is already restored', true],
])(
  'relinquishes passive correction when disabled %s and cannot reassert it over later stale volume',
  async (_, restoredFirst) => {
    const s = setup(passive());
    await s.presence(1);
    await s.manual(0.5);
    await s.presence(2);
    await s.settle();
    const reduction = s.commands().at(-1)!;
    if (restoredFirst) {
      await s.presence(1);
      await s.settle();
    }
    const restored = s.commands().length;
    s.engine.applyMusicVolumeSettings({
      ...passive(),
      passiveMultiPersonReductionEnabled: false,
    });
    if (!restoredFirst) await s.settle();
    else expect(s.commands()).toHaveLength(restored);
    expect(
      s.engine.getMusicIntentSnapshot().targets[ROOM]?.passiveManaged,
    ).toBe(false);
    const before = s.commands().length;
    s.adapter.observe(ROOM, { ...values, volume: 0.4 }, true, reduction.id);
    s.clock.advanceBy(60_000);
    await s.settle();
    expect(s.policy()).toMatchObject({ manualReference: 0.5, mode: 'manual' });
    expect(s.commands()).toHaveLength(before);
  },
);
