import { expect, it } from 'vitest';
import { haMusicAdapter, musicRoom, ROOM as target } from './support/music.js';

// A Pause hold makes the Hub offer Spela even while the player reports
// playing, so a resume that goes unnoticed leaves the Hub showing "paused".
// A player resumes through `buffering`, which reports no playback of its own.

const user = { actor: { type: 'user' as const }, source: 'dashboard' };

type State = 'playing' | 'paused' | 'buffering' | 'on' | 'unavailable';
/** A player report, or a Pause asked for on the Hub. */
type Step = State | 'Hub Pause';

async function setup() {
  const { clock, adapter, engine, presence } = musicRoom({
    music: { feedbackTimeoutMs: 10_000 },
    adapter: (clock) =>
      haMusicAdapter(clock, { entity: { entityId: 'media_player.wiim_room' } }),
  });
  // As Home Assistant sends it: `last_changed` moves with the state alone.
  let state: State | undefined;
  let changedAt = 0;
  const report = (next: State) => {
    clock.advanceBy(1_000);
    if (next !== state) changedAt = clock.now();
    state = next;
    adapter.acceptState({
      entity_id: 'media_player.wiim_room',
      state: next,
      last_changed: new Date(changedAt).toISOString(),
      last_updated: new Date(clock.now()).toISOString(),
      attributes: { volume_level: 0.3, source: 'Spotify', media_title: 'Song' },
    });
  };
  const held = () =>
    engine.getMusicPlaybackPolicySnapshots()[target]!.manualPause !== null;
  report('playing');
  await presence('occupied', null);
  const run = async (steps: Step[]) => {
    for (const step of steps) {
      if (step !== 'Hub Pause') report(step);
      else {
        clock.advanceBy(1_000);
        await engine.requestMusic(
          target,
          { property: 'playback', value: 'paused' },
          user,
        );
      }
    }
  };
  return { engine, held, run };
}

it.each([
  [
    'a Pause made on the Hub',
    'buffering',
    ['Hub Pause', 'paused'],
    ['buffering', 'playing'],
  ],
  ['a Pause made on the Hub', 'on', ['Hub Pause', 'paused'], ['on', 'playing']],
  [
    'a Pause made at the player',
    'buffering',
    ['paused'],
    ['buffering', 'buffering', 'playing'],
  ],
] as [string, State, Step[], Step[]][])(
  'releases %s when the player resumes through %s',
  async (_who, _through, pause, resume) => {
    const { held, run } = await setup();
    await run(pause);
    expect(held()).toBe(true);
    await run(resume);
    expect(held()).toBe(false);
  },
);

it.each([
  [
    'a pending Pause through buffering between two Playing reports',
    ['Hub Pause', 'buffering', 'playing'],
    true,
  ],
  [
    'Pause when the player was unavailable before it buffered',
    ['Hub Pause', 'paused', 'unavailable', 'buffering', 'playing'],
    false,
  ],
  [
    'Pause when buffering ends paused again',
    ['Hub Pause', 'paused', 'buffering', 'paused'],
    false,
  ],
  [
    'a Pause made while the player was already buffering',
    ['paused', 'buffering', 'Hub Pause', 'playing'],
    false,
  ],
] as [string, Step[], boolean][])('keeps %s', async (_name, steps, pending) => {
  const { engine, held, run } = await setup();
  await run(steps);
  expect(held()).toBe(true);
  if (pending)
    expect(engine.getMusicState(target).requested.playback).toBe('paused');
});
