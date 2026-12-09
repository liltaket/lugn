import { afterEach, expect, it, vi } from 'vitest';
import { SimulatedMusicAdapter } from '../src/adapters/simulated-music.js';
import { MusicController } from '../src/application/music-controller.js';
import { FakeClock } from '../src/core/clock.js';
import { flush as flushRounds } from './support/async.js';
import { ROOM } from './support/music.js';

const user = { actor: { type: 'user' as const }, source: 'dashboard' };
const playing = {
  playback: 'playing' as const,
  volume: 0.2,
  source: 'Spotify',
  title: 'Track',
};

const flush = () => flushRounds(12);
const controllers: MusicController[] = [];
afterEach(() => controllers.splice(0).forEach((c) => c.dispose()));

/** A bare controller (no engine) with the player reporting `playing`. */
function setup(feedbackTimeoutMs?: number) {
  const clock = new FakeClock(0);
  const adapter = new SimulatedMusicAdapter(clock);
  const controller = new MusicController(
    clock,
    {
      targets: { [ROOM]: [] },
      adapter,
      ...(feedbackTimeoutMs === undefined ? {} : { feedbackTimeoutMs }),
    },
    () => {},
  );
  controllers.push(controller);
  const fade = (volume: number, durationMs: number) =>
    controller.startFade({ target: ROOM, volume, durationMs }, user);
  const status = () => controller.state.fades[ROOM]?.status;
  return { clock, adapter, controller, fade, status };
}

it.each([0, 2_000])(
  'preserves the overall fade bound with feedbackDelayMs=%s',
  async (feedbackDelayMs) => {
    const { clock, adapter, controller, fade, status } = setup(10_000);
    const dispatchTimes: number[] = [];
    const originalDispatch = adapter.dispatch.bind(adapter);
    const feedbackTimers: ReturnType<FakeClock['setTimeout']>[] = [];
    vi.spyOn(adapter, 'dispatch').mockImplementation(async (command) => {
      dispatchTimes.push(clock.now());
      await originalDispatch(command);
      if (command.requested.property !== 'volume') return;
      const volume = command.requested.value;
      feedbackTimers.push(
        clock.setTimeout(() => {
          adapter.observe(ROOM, { ...playing, volume });
        }, feedbackDelayMs),
      );
    });
    try {
      adapter.observe(ROOM, playing);
      fade(0.6, 5_000);

      for (let elapsed = 0; elapsed < 40_000; elapsed += 250) {
        clock.advanceBy(250);
        await flush();
        if (feedbackDelayMs === 2_000 && elapsed + 250 === 35_000) {
          expect(status()).toBe('unconfirmed');
          expect(controller.state.fades[ROOM]?.diagnosticReason).toBe(
            'Fade exceeded its bounded completion window',
          );
        }
      }

      expect(dispatchTimes.length).toBeGreaterThan(1);
      expect(
        controller.state.commands.every(
          (command) =>
            command.status === 'confirmed' || command.status === 'pending',
        ),
      ).toBe(true);
      expect
        .soft(status())
        .toBe(feedbackDelayMs === 0 ? 'completed' : 'unconfirmed');
      expect.soft(dispatchTimes.filter((at) => at > 35_000)).toEqual([]);
    } finally {
      for (const timer of feedbackTimers) clock.clearTimeout(timer);
    }
  },
);

it('retains the overall deadline through the final settling window', async () => {
  const { clock, adapter, fade, status } = setup(60_000);
  adapter.observe(ROOM, playing);
  fade(0.219, 1_000);
  clock.advanceBy(1_000);
  await flush();
  clock.advanceBy(29_000);
  adapter.observe(ROOM, { ...playing, volume: 0.219 });
  expect(status()).toBe('settling');
  clock.advanceBy(1_000);
  expect(status()).toBe('unconfirmed');
  clock.advanceBy(2_000);
  expect(status()).toBe('unconfirmed');
  expect(clock.pendingTimers()).toBe(0);
});

it.each(['cancel', 'dispose'] as const)(
  'clears step and deadline timers on %s',
  async (operation) => {
    const { clock, adapter, controller, fade } = setup();
    adapter.observe(ROOM, playing);
    fade(0.6, 5_000);
    expect(clock.pendingTimers()).toBe(2);
    if (operation === 'cancel') controller.cancelFade(ROOM);
    else controller.dispose();
    expect(clock.pendingTimers()).toBe(0);
    clock.advanceBy(40_000);
    await flush();
    expect(adapter.dispatched).toEqual([]);
  },
);
