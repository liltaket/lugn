import { expect, it } from 'vitest';
import { defaultMusicVolumeSettings } from '../src/core/music-volume-settings.js';
import { flush } from './support/async.js';
import { musicRoom, ROOM } from './support/music.js';

const values = {
  playback: 'playing' as const,
  volume: 0.3,
  source: 'PC',
  title: null,
};

// The WiiM stores whole percent and truncates; HA REST carries no command id.
const wiim = (requested: number) => Math.floor(requested * 100 + 1e-9) / 100;

function setup() {
  const s = musicRoom({
    start: '2026-11-09T23:07:00+01:00',
    scenes: [{ id: 'scene.all_off', name: 'Off', lighting: {} }],
    musicVolumeSettings: structuredClone(defaultMusicVolumeSettings),
    // These cases pin whole-percent truncation of exact policy commands.
    musicAutomaticFades: false,
    observe: values,
  });
  const presence = async (count: number) => {
    await s.presence('occupied', count);
    await flush();
  };
  const lastRequested = () =>
    s.volumeCommands().at(-1)!.requested.value as number;
  const feedback = async (volume: number) => {
    s.clock.advanceBy(50);
    s.adapter.observe(ROOM, { ...values, volume });
    await flush();
  };
  return { ...s, presence, lastRequested, feedback };
}

it('keeps Auto when the receiver truncates an automatic volume to whole percent', async () => {
  const s = setup();
  await s.presence(1);
  await s.feedback(wiim(s.lastRequested()));
  expect(s.policy().mode).toBe('auto');

  // A second person lowers the target to ~0.111, then leaving raises it to ~0.2088.
  s.clock.advanceBy(4 * 60_000);
  await s.presence(2);
  await s.feedback(wiim(s.lastRequested()));
  expect(s.policy().mode).toBe('auto');

  s.clock.advanceBy(158_000);
  await s.presence(1);
  const requested = s.lastRequested();
  expect(requested).toBeGreaterThan(0.2);
  expect(wiim(requested)).toBeLessThan(requested - 0.005);
  await s.feedback(wiim(requested));

  expect(s.policy()).toMatchObject({ mode: 'auto', manualReference: null });
});

it('still treats a real adjustment after an automatic volume as manual', async () => {
  const s = setup();
  await s.presence(1);
  await s.feedback(wiim(s.lastRequested()));
  expect(s.policy().mode).toBe('auto');

  await s.feedback(wiim(s.lastRequested()) - 0.03);
  expect(s.policy().mode).toBe('manual');
});

it('does not resend an automatic volume the receiver already truncated to', async () => {
  const s = setup();
  await s.presence(1);
  const requested = s.lastRequested();
  await s.feedback(wiim(requested));
  const before = s.volumeCommands().length;

  await s.presence(1);
  s.clock.advanceBy(30_000);
  await flush();
  await s.presence(1);

  expect(s.volumeCommands()).toHaveLength(before);
  expect(s.policy().mode).toBe('auto');
});

it('does not treat a value below the truncated step as feedback', async () => {
  const s = setup();
  await s.presence(1);
  const requested = s.lastRequested();
  // 0.206 is within 0.005 of the truncated 0.21 but is not what a truncating
  // receiver reports for ~0.216, so a human did it.
  await s.feedback(wiim(requested) - 0.004);
  expect(s.policy().mode).toBe('manual');
});
