import { describe, expect, it, vi } from 'vitest';
import {
  SimulatedMusicAdapter,
  type MusicObservation,
} from '../src/adapters/simulated-music.js';
import {
  CapabilityInputError,
  CapabilityRegistry,
} from '../src/application/capabilities.js';
import { flush } from './support/async.js';
import { musicRoom, ROOM as target } from './support/music.js';

const human = {
  actor: { type: 'user' as const },
  source: 'dashboard',
  requestId: 'skip-1',
};

/** A player with a status read, so recovery verifies as it does with HA. */
function setup({
  source = 'Spotify',
  computerAudioInputs = {},
}: {
  source?: string;
  computerAudioInputs?: Record<string, { source: string }>;
} = {}) {
  let title = 'First song';
  let playback: 'playing' | 'paused' = 'playing';
  const { clock, adapter, engine } = musicRoom({
    targets: { [target]: ['Spotify', 'Optical'] },
    music: { feedbackTimeoutMs: 1_000 },
    musicAutomaticFades: false,
    computerAudioInputs,
    adapter: (clock) => {
      class Adapter extends SimulatedMusicAdapter {
        readStatus = vi.fn(async (): Promise<MusicObservation> => ({
          target,
          observedAt: clock.now(),
          available: true,
          values: { volume: 0.3, playback, source, title },
        }));
      }
      return new Adapter(clock);
    },
  });
  const observe = () =>
    adapter.observe(target, { volume: 0.3, playback, source, title });
  observe();
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 250) {
      clock.advanceBy(250);
      await flush(30);
    }
  };
  const registry = new CapabilityRegistry(engine);
  return {
    clock,
    adapter,
    engine,
    registry,
    advance,
    skip: (requestId = 'skip-1') =>
      registry.invoke(
        'music.skipTrack',
        { target, step: 'next' },
        { ...human, requestId },
      ),
    /** A Spotify report whose playback changed at `changedAt`. */
    report(
      playback: 'playing' | 'paused',
      title: string,
      changedAt = clock.now(),
    ) {
      adapter.observe(
        target,
        { volume: 0.3, playback, source: 'Spotify', title },
        true,
        undefined,
        undefined,
        changedAt,
      );
    },
    pauseHeld: () =>
      engine.state.intent.holds.some((hold) => hold.scope === 'music.playback'),
    setTitle(next: string) {
      title = next;
      observe();
    },
    setPlayback(next: 'playing' | 'paused') {
      playback = next;
    },
    record: (id: string) =>
      engine.state.music.commands.find((command) => command.id === id)!,
    tracks: () =>
      adapter.dispatched.filter(
        (command) => command.requested.property === 'track',
      ),
  };
}

describe('music.skipTrack', () => {
  it('sends one step, verifies without confirming it, and never sends it again', async () => {
    const s = setup();
    const result = (await s.skip()) as { accepted: true; commandId: string };
    expect(s.tracks().map((command) => command.requested)).toEqual([
      { property: 'track', value: 'next' },
    ]);
    s.setTitle('Second song');
    await s.advance(30_000);
    const command = s.record(result.commandId);
    expect(command.status).not.toBe('confirmed');
    // The status read ran, and the step stopped as one that is not retried.
    expect(s.adapter.readStatus).toHaveBeenCalled();
    expect(command.recovery?.stopReason).toBe('non_retryable');
    expect(s.tracks()).toHaveLength(1);
    // Nothing is left requested, and playback intent is untouched.
    expect(s.engine.state.music.devices[target]?.requested).toEqual({});
  });

  it('leaves a pending Play and its recovery alone', async () => {
    const s = setup();
    s.setPlayback('paused');
    s.adapter.observe(target, {
      volume: 0.3,
      playback: 'paused',
      source: 'Spotify',
      title: 'First song',
    });
    const play = await s.engine.requestMusic(
      target,
      { property: 'playback', value: 'playing' },
      { ...human, requestId: 'play-1' },
    );
    await s.skip('skip-2');
    const record = s.record(play.id);
    expect(record.status).toBe('pending');
    expect(record.recovery?.stopReason ?? null).not.toBe('superseded');
    expect(s.engine.state.music.devices[target]?.requested.playback).toBe(
      'playing',
    );
  });

  it('does not take a brief pause during a track change for an external Pause', async () => {
    // Without a track step, the same report is someone pausing.
    const control = setup();
    await control.advance(1_000);
    control.report('paused', 'First song');
    expect(control.pauseHeld()).toBe(true);

    const s = setup();
    await s.advance(1_000);
    await s.skip();
    await s.advance(500);
    s.report('paused', 'First song');
    expect(s.pauseHeld()).toBe(false);
    // The next track starts: the pass-through never becomes a Pause.
    s.report('playing', 'Next');
    await s.advance(5_000);
    expect(s.pauseHeld()).toBe(false);
  });

  it('still takes a real Pause during a track step, when the window ends', async () => {
    const s = setup();
    await s.advance(1_000);
    await s.skip();
    await s.advance(2_000);
    s.report('paused', 'Next');
    expect(s.pauseHeld()).toBe(false);
    // Still paused when the window ends: someone paused it.
    await s.advance(2_500);
    expect(s.pauseHeld()).toBe(true);
  });

  it('takes a Pause that happened before the step at once', async () => {
    const s = setup();
    await s.advance(1_000);
    const pausedAt = s.clock.now() - 200;
    await s.skip();
    await s.advance(250);
    s.report('paused', 'First song', pausedAt);
    expect(s.pauseHeld()).toBe(true);
  });

  it('refuses a player on a computer input before sending or noting anything', async () => {
    const s = setup({
      source: 'Optical',
      computerAudioInputs: { [target]: { source: 'Optical' } },
    });
    const before = structuredClone(s.engine.state.music.devices[target]);
    const error = await s.skip().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CapabilityInputError);
    expect((error as CapabilityInputError).code).toBe(
      'music_track_unavailable',
    );
    expect(s.tracks()).toHaveLength(0);
    expect(s.engine.state.music.devices[target]).toEqual(before);
  });

  it('rejects an unknown step or target', async () => {
    const s = setup();
    await expect(
      s.registry.invoke('music.skipTrack', { target, step: 'random' }, human),
    ).rejects.toThrow();
    await expect(
      s.registry.invoke(
        'music.skipTrack',
        { target: 'music.other', step: 'next' },
        human,
      ),
    ).rejects.toThrow();
  });
});
