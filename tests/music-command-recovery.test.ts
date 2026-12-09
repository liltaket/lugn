import { expect, it, vi } from 'vitest';
import {
  SimulatedMusicAdapter,
  type MusicObservation,
} from '../src/adapters/simulated-music.js';
import type { FakeClock } from '../src/core/clock.js';
import { deferred, flush as microtasks } from './support/async.js';
import { musicRoom, NOON as start, ROOM as target } from './support/music.js';

const human = { actor: { type: 'user' as const }, source: 'dashboard' };
const flush = () => microtasks(30);
type Playback = 'playing' | 'paused';

function setup(feedbackTimeoutMs = 1_000, clockStart = start) {
  let report!: (volume?: number, playback?: Playback) => MusicObservation;
  const reporting = (clock: FakeClock) => {
    report = (volume = 0.3, playback = 'playing') => ({
      target,
      observedAt: clock.now(),
      available: true,
      sourceUpdatedAt: start - 1,
      playbackChangedAt: start - 1,
      values: { volume, playback, source: 'Optical', title: null },
    });
    class Adapter extends SimulatedMusicAdapter {
      readStatus = vi.fn(async (): Promise<MusicObservation> => report());
    }
    return new Adapter(clock);
  };
  const s = musicRoom({
    start: clockStart,
    scenes: [
      { id: 'scene.everyday_light', name: 'Everyday', lighting: {} },
      { id: 'scene.all_off', name: 'Off', lighting: {} },
    ],
    targets: { [target]: ['Optical'] },
    music: { feedbackTimeoutMs },
    // These cases pin exact policy commands and their recovery.
    musicAutomaticFades: false,
    adapter: reporting,
  });
  const { clock, adapter, engine } = s;
  adapter.observe(
    target,
    report().values,
    true,
    undefined,
    start - 1,
    start - 1,
  );
  const issue = (
    property: 'volume' | 'playback',
    value: number | 'playing' | 'paused',
  ) =>
    engine.requestMusic(
      target,
      property === 'volume'
        ? { property, value: value as number }
        : { property, value: value as Playback },
      human,
    );
  const selectSource = () =>
    engine.requestMusic(
      target,
      { property: 'source', value: 'Optical' },
      human,
    );
  /** A player report stamped now, with the playback transition at changedAt. */
  const feed = (
    playback: Playback,
    changedAt = clock.now(),
    volume = 0.3,
    commandId?: string,
    updatedAt = clock.now(),
  ) =>
    adapter.observe(
      target,
      report(volume, playback).values,
      true,
      commandId,
      updatedAt,
      changedAt,
    );
  const occupy = (personCount = 1) => s.presence('occupied', personCount);
  const leave = async () => {
    await s.presence('confirmed_empty', null);
    await flush();
  };
  const advance = async (ms: number) => {
    clock.advanceBy(ms);
    await flush();
  };
  const record = (id: string) =>
    engine.state.music.commands.find((command) => command.id === id)!;
  const pauses = () =>
    adapter.dispatched.filter(
      (command) =>
        command.requested.property === 'playback' &&
        command.requested.value === 'paused',
    );
  const physicalHold = () => [
    {
      createdAt: clock.now(),
      provenance: {
        actor: { type: 'home_assistant' },
        source: 'external_observation',
      },
    },
  ];
  return {
    ...s,
    report,
    issue,
    selectSource,
    feed,
    occupy,
    leave,
    advance,
    record,
    pauses,
    physicalHold,
  };
}

async function acceptedPause(
  s: ReturnType<typeof setup>,
  actor: 'human' | 'automatic',
) {
  if (actor === 'human') return s.issue('playback', 'paused');
  await s.leave();
  return s.engine.state.music.commands[0]!;
}

/** The empty-room Pause Lugn sends after an occupied visit. */
async function automaticPause(s: ReturnType<typeof setup>) {
  await s.occupy();
  await s.leave();
  return s.adapter.dispatched[0]!;
}

it.each([60_000, 63_000])(
  'a retry publication consuming monotonic time until %i ms cannot cross the recovery deadline',
  async (elapsed) => {
    const s = setup();
    const monotonic = s.clock.monotonicNow.bind(s.clock);
    let offset = 0;
    vi.spyOn(s.clock, 'monotonicNow').mockImplementation(
      () => monotonic() + offset,
    );
    const command = await s.issue('volume', 0.4);
    const unsubscribe = s.engine.stream.subscribe((update) => {
      const record = update.patch.music?.commands.find(
        (item) => item.id === command.id,
      );
      if (record?.recovery?.stage === 'retrying')
        offset = elapsed - monotonic();
    });
    await s.advance(1_000);
    await s.advance(2_000);
    unsubscribe();
    expect(s.adapter.dispatched).toHaveLength(1);
    expect(s.record(command.id).recovery?.stopReason).toBe('deadline');
    expect(s.clock.pendingTimers()).toBe(0);
  },
);

it('source supersession stops recovery without inventing a manual Pause from accepted automatic feedback', async () => {
  const s = setup();
  const pause = await automaticPause(s);
  s.clock.advanceBy(1);
  await s.selectSource();
  s.clock.advanceBy(1);
  s.feed('paused');
  expect(s.engine.state.intent.holds).toEqual([]);
  expect(s.record(pause.id)).toMatchObject({
    status: 'confirmed',
    recovery: { stopReason: 'superseded' },
  });
  await s.occupy();
  await flush();
  expect(s.adapter.dispatched.at(-1)?.requested).toEqual({
    property: 'source',
    value: 'Optical',
  });
  expect(
    s.adapter.dispatched.filter((command) => command.id === pause.id),
  ).toHaveLength(1);
});

it('source supersession preserves the complete durable human Pause intent through late accepted feedback', async () => {
  const s = setup();
  const pause = await s.issue('playback', 'paused');
  const intent = s.engine.getMusicIntentSnapshot();
  s.clock.advanceBy(1);
  await s.selectSource();
  expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
  s.clock.advanceBy(1);
  s.feed('paused');
  expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
  expect(s.engine.state.intent.holds).toMatchObject([
    { createdAt: pause.issuedAt, provenance: human },
  ]);
  expect(s.record(pause.id)).toMatchObject({
    status: 'confirmed',
    recovery: { stopReason: 'superseded' },
  });
  // Attribution is consumed: genuinely newer physical Play/Pause remains
  // meaningful and the later Pause receives its own age and provenance.
  s.clock.advanceBy(1);
  s.feed('playing');
  expect(s.engine.state.intent.holds).toEqual([]);
  s.clock.advanceBy(1);
  s.feed('paused');
  expect(s.engine.state.intent.holds).toMatchObject(s.physicalHold());
});

it('source-superseded automatic Pause attribution preserves newer Play and a genuinely later physical Pause', async () => {
  const s = setup();
  const pause = await automaticPause(s);
  s.clock.advanceBy(1);
  await s.selectSource();
  s.clock.advanceBy(2);
  const play = await s.issue('playback', 'playing');
  s.clock.advanceBy(1);
  s.feed('paused', play.issuedAt - 1);
  expect(s.record(pause.id).status).toBe('confirmed');
  expect(s.engine.state.intent.holds).toEqual([]);
  s.clock.advanceBy(1);
  s.feed('playing', s.clock.now(), 0.3, play.id);
  expect(s.engine.state.intent.holds).toEqual([]);
  s.clock.advanceBy(1);
  s.feed('paused');
  expect(s.engine.state.intent.holds).toHaveLength(1);
});

it.each(['human', 'automatic'] as const)(
  '%s source-superseded Pause yields to physical Play before genuinely newer physical Pause',
  async (actor) => {
    const s = setup();
    const pause = await acceptedPause(s, actor);
    s.clock.advanceBy(1);
    await s.selectSource();
    s.clock.advanceBy(1);
    s.feed('playing');
    expect(s.engine.state.intent.holds).toEqual([]);
    s.clock.advanceBy(1);
    s.feed('paused');
    expect(s.engine.state.intent.holds).toMatchObject(s.physicalHold());
    expect(s.record(pause.id).status).toBe('superseded');
    await s.leave();
    const count = s.adapter.dispatched.length;
    await s.occupy();
    await flush();
    expect(
      s.adapter.dispatched
        .slice(count)
        .some(
          (command) =>
            command.requested.property === 'preset' ||
            (command.requested.property === 'playback' &&
              command.requested.value === 'playing'),
        ),
    ).toBe(false);
  },
);

it.each(['human', 'automatic'] as const)(
  '%s historical source-superseded Pause feedback cannot undo newer physical Play',
  async (actor) => {
    const s = setup();
    const pause = await acceptedPause(s, actor);
    s.clock.advanceBy(1);
    await s.selectSource();
    const historicalChangedAt = s.clock.now();
    s.clock.advanceBy(1);
    s.feed('playing');
    const intent = s.engine.getMusicIntentSnapshot();
    s.clock.advanceBy(1);
    s.feed('paused', historicalChangedAt);
    expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
    expect(s.engine.state.intent.holds).toEqual([]);
    expect(s.record(pause.id).status).toBe('superseded');
  },
);

it('physical playback intent ordering survives same-tick reports without transition timestamps', async () => {
  const s = setup();
  s.adapter.observe(target, s.report(0.3, 'paused').values);
  const pause = await s.issue('playback', 'paused');
  await s.selectSource();
  s.adapter.observe(target, s.report().values);
  expect(s.engine.state.intent.holds).toEqual([]);
  s.adapter.observe(target, s.report(0.3, 'paused').values);
  expect(s.engine.state.intent.holds).toMatchObject([
    {
      createdAt: start,
      provenance: {
        actor: { type: 'home_assistant' },
        source: 'external_observation',
      },
    },
  ]);
  expect(s.record(pause.id).status).toBe('superseded');
});

it('a receive timestamp cannot prove later Paused feedback predates timestamp-free physical Play', async () => {
  const s = setup();
  s.adapter.observe(target, s.report(0.3, 'paused').values);
  const pause = await s.issue('playback', 'paused');
  s.clock.advanceBy(1);
  await s.selectSource();
  const changedAt = s.clock.now();
  s.clock.advanceBy(1);
  s.adapter.observe(target, s.report().values);
  s.clock.advanceBy(1);
  s.feed('paused', changedAt);
  expect(s.engine.state.intent.holds).toMatchObject(s.physicalHold());
  expect(s.record(pause.id).status).toBe('superseded');
});

it.each(['human', 'automatic'] as const)(
  '%s equal-time physical Pause yields conservatively and repeats do not renew or release its hold',
  async (actor) => {
    const s = setup();
    await acceptedPause(s, actor);
    s.clock.advanceBy(1);
    await s.selectSource();
    s.clock.advanceBy(1);
    const changedAt = s.clock.now();
    s.feed('playing', changedAt);
    s.clock.advanceBy(1);
    s.feed('paused', changedAt);
    expect(s.engine.state.intent.holds).toMatchObject(s.physicalHold());
    const intent = s.engine.getMusicIntentSnapshot();
    s.clock.advanceBy(1);
    s.feed('paused', changedAt);
    expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
    s.clock.advanceBy(1);
    s.feed('playing', changedAt);
    expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
    s.clock.advanceBy(1);
    s.feed('playing');
    expect(s.engine.state.intent.holds).toEqual([]);
  },
);

it('retained physical playback ordering does not veto newer Pause intent after ledger pruning', async () => {
  const s = setup();
  const old = await s.issue('playback', 'paused');
  s.clock.advanceBy(1);
  await s.selectSource();
  s.clock.advanceBy(1);
  const physicalPlayAt = s.clock.now();
  s.feed('playing', physicalPlayAt);
  for (let index = 0; index < 130; index++) {
    await s.selectSource();
    s.feed('playing', physicalPlayAt, 0.3, undefined, physicalPlayAt);
  }
  expect(
    s.engine.state.music.commands.some((command) => command.id === old.id),
  ).toBe(false);
  const pause = await s.issue('playback', 'paused');
  const intent = s.engine.getMusicIntentSnapshot();
  await s.selectSource();
  s.clock.advanceBy(1);
  s.feed('paused');
  expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
  expect(s.record(pause.id).status).toBe('confirmed');
});

it('completed matching-read recoveries retain at most 128 terminal records and no timers', async () => {
  const s = setup();
  let latestId = '';
  for (let index = 0; index < 140; index++) {
    const volume = index % 2 === 0 ? 0.4 : 0.5;
    s.adapter.readStatus.mockImplementation(async () => s.report(volume));
    latestId = (await s.issue('volume', volume)).id;
    await s.advance(1_000);
  }
  expect(s.engine.state.music.commands).toHaveLength(128);
  expect(s.record(latestId).recovery?.stage).toBe('matched');
  expect(
    s.engine.state.music.commands.every(
      (command) =>
        command.status === 'unconfirmed' &&
        command.recovery?.stage === 'matched',
    ),
  ).toBe(true);
  expect(s.clock.pendingTimers()).toBe(0);
});

it('reads fresh status after accepted timeout without manufacturing feedback or ownership', async () => {
  const s = setup();
  s.adapter.readStatus.mockImplementation(async () => s.report(0.4));
  const command = await s.issue('volume', 0.4);
  const intent = s.engine.getMusicIntentSnapshot();
  await s.advance(999);
  expect(s.adapter.readStatus).not.toHaveBeenCalled();
  await s.advance(1);
  expect(s.adapter.readStatus).toHaveBeenCalledTimes(1);
  expect(s.record(command.id)).toMatchObject({
    status: 'unconfirmed',
    recovery: {
      stage: 'matched',
      attemptCount: 1,
      reported: { volume: 0.4 },
    },
  });
  expect(s.engine.getMusicState(target).observed.volume).toBe(0.3);
  expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
  expect(s.adapter.dispatched).toHaveLength(1);
});

it.each(['playing', 'preset', 'source'] as const)(
  'orders equal-issuedAt Pause and newer %s intent independently from clock timestamps',
  async (kind) => {
    const s = setup();
    const accepted = deferred<void>();
    const originalDispatch = s.adapter.dispatch.bind(s.adapter);
    s.adapter.dispatch = async (command) => {
      if (
        command.requested.property === 'playback' &&
        command.requested.value === 'paused'
      ) {
        s.adapter.dispatched.push(command);
        await accepted.promise;
      } else await originalDispatch(command);
    };
    const pausePromise = s.issue('playback', 'paused');
    const newer =
      kind === 'playing'
        ? await s.issue('playback', 'playing')
        : kind === 'preset'
          ? await s.engine.requestMusic(
              target,
              { property: 'preset', value: 'optical' },
              human,
            )
          : await s.selectSource();
    accepted.resolve();
    const pause = await pausePromise;
    expect(pause.issuedAt).toBe(newer.issuedAt);
    await s.advance(1_000);
    await s.advance(10_000);
    expect(s.pauses()).toHaveLength(1);
    expect(s.record(pause.id).recovery).toMatchObject({
      stage: 'stopped',
      stopReason: 'superseded',
    });
  },
);

it.each(['volume', 'playback'] as const)(
  'yields to genuine physical %s intent while a read is in flight',
  async (property) => {
    const s = setup();
    const read = deferred<MusicObservation>();
    s.adapter.readStatus.mockReturnValue(read.promise);
    const command = await s.issue(
      property,
      property === 'volume' ? 0.4 : 'paused',
    );
    await s.advance(1_000);
    s.feed('playing', s.clock.now(), 0.45);
    const intent = s.engine.getMusicIntentSnapshot();
    read.resolve(s.report());
    await flush();
    await s.advance(10_000);
    expect(s.adapter.dispatched).toHaveLength(1);
    expect(s.record(command.id).recovery).toMatchObject({
      stage: 'stopped',
      stopReason: 'superseded',
    });
    expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
    if (property === 'volume') expect(s.policy().effectiveTarget).toBe(0.45);
    else expect(s.engine.state.intent.holds).toEqual([]);
  },
);

it('a publication subscriber can replace intent immediately before retry dispatch', async () => {
  const s = setup();
  let replacement: ReturnType<typeof s.issue> | undefined;
  const command = await s.issue('volume', 0.4);
  const unsubscribe = s.engine.stream.subscribe((update) => {
    const record = update.patch.music?.commands.find(
      (item) => item.id === command.id,
    );
    if (
      !replacement &&
      record?.recovery?.stage === 'retrying' &&
      record.status === 'pending'
    ) {
      // Set the sentinel before re-entering publication.
      replacement = Promise.resolve(record);
      replacement = s.issue('volume', 0.6);
    }
  });
  await s.advance(1_000);
  await s.advance(2_000);
  await replacement;
  unsubscribe();
  expect(s.adapter.dispatched.map((item) => item.requested)).toEqual([
    { property: 'volume', value: 0.4 },
    { property: 'volume', value: 0.6 },
  ]);
  expect(s.policy().effectiveTarget).toBe(0.6);
});

it.each(['unknown', 'occupied', 'unknown_then_empty'] as const)(
  'does not recover obsolete empty-room Pause after %s',
  async (state) => {
    const s = setup();
    const read = deferred<MusicObservation>();
    s.adapter.readStatus.mockReturnValue(read.promise);
    await automaticPause(s);
    const pause = s.adapter.dispatched.find(
      (item) => item.requested.property === 'playback',
    )!;
    await s.advance(1_000);
    await s.presence(state === 'occupied' ? 'occupied' : 'unknown', null);
    if (state === 'unknown_then_empty')
      await s.presence('confirmed_empty', null);
    read.resolve(s.report());
    await flush();
    await s.advance(10_000);
    expect(s.pauses()).toHaveLength(1);
    expect(s.record(pause.id).recovery).toMatchObject({
      stage: 'stopped',
      stopReason: 'policy_changed',
    });
  },
);

it.each(['home', 'unknown'] as const)(
  'home %s cancels a stale away Pause even without a new command',
  async (home) => {
    const s = setup();
    await s.engine.handleHomePresence('away');
    await flush();
    await s.engine.handleHomePresence(home);
    await s.advance(1_000);
    await s.advance(10_000);
    expect(s.adapter.readStatus).not.toHaveBeenCalled();
    expect(s.adapter.dispatched).toHaveLength(1);
  },
);

it.each(['disable', 'person', 'night'] as const)(
  'revalidates automatic volume target and authority after %s',
  async (transition) => {
    const s = setup(
      1_000,
      transition === 'night' ? Date.parse('2026-10-04T22:59:59+02:00') : start,
    );
    await s.occupy();
    await s.occupy(2);
    await flush();
    const original = s.adapter.dispatched[0]!;
    if (transition === 'disable')
      await s.engine.handleBilresaPress('2', 'multi_press_1');
    else if (transition === 'person') await s.occupy();
    await s.advance(1_000);
    expect(s.record(original.id).recovery?.stopReason).toMatch(
      /policy_changed|superseded/,
    );
    expect(
      s.adapter.dispatched.filter((item) => item.id === original.id),
    ).toHaveLength(1);
  },
);

it.each([
  ['single-press', 'multi_press_1'],
  ['temporary', 'long_press'],
] as const)(
  'human volume recovery survives BILRESA %s suspension and restore',
  async (_kind, press) => {
    const s = setup();
    const command = await s.issue('volume', 0.4);
    await s.engine.handleBilresaPress('2', press);
    await s.engine.handleBilresaPress('2', press);
    await s.advance(1_000);
    await s.advance(2_000);
    expect(s.adapter.dispatched).toHaveLength(2);
    expect(s.record(command.id).recovery?.stage).toBe('awaiting_feedback');
  },
);

it.each(['read', 'dispatch'] as const)(
  'bounds pending %s at the original absolute60s deadline',
  async (io) => {
    const s = setup(55_000);
    const pendingRead = deferred<MusicObservation>();
    const pendingDispatch = deferred<void>();
    let signal: AbortSignal | undefined;
    const command = await s.issue('volume', 0.4);
    if (io === 'read')
      s.adapter.readStatus
        .mockImplementationOnce(async () => s.report())
        .mockImplementationOnce(() => pendingRead.promise);
    else
      s.adapter.dispatch = async (item, requestSignal?: AbortSignal) => {
        signal = requestSignal;
        s.adapter.dispatched.push(item);
        await pendingDispatch.promise;
      };
    await s.advance(55_000);
    await s.advance(2_000);
    await s.advance(2_999);
    expect(s.record(command.id).recovery?.stage).not.toBe('stopped');
    await s.advance(1);
    expect(s.record(command.id).recovery).toMatchObject({
      stage: 'stopped',
      stopReason: 'deadline',
      deadlineAt: start + 60_000,
    });
    if (io === 'dispatch') expect(signal?.aborted).toBe(true);
    const calls = s.adapter.dispatched.length;
    pendingRead.resolve(s.report());
    pendingDispatch.resolve();
    await flush();
    await s.advance(60_000);
    expect(s.adapter.dispatched).toHaveLength(calls);
    expect(s.clock.pendingTimers()).toBe(0);
  },
);

it.each(['failure', 'timeout', 'newer', 'stale'] as const)(
  'stops on %s verification rather than blindly resending',
  async (kind) => {
    const s = setup();
    if (kind === 'failure')
      s.adapter.readStatus.mockRejectedValue(new Error('network'));
    else if (kind === 'timeout')
      s.adapter.readStatus.mockReturnValue(new Promise(() => {}));
    else
      s.adapter.readStatus.mockImplementation(async () => ({
        ...s.report(),
        ...(kind === 'newer'
          ? { sourceUpdatedAt: s.clock.now() }
          : { observedAt: start - 1 }),
      }));
    const command = await s.issue('volume', 0.4);
    await s.advance(1_000);
    await s.advance(5_000);
    await s.advance(60_000);
    expect(s.adapter.dispatched).toHaveLength(1);
    expect(s.record(command.id).recovery).toMatchObject({
      stage: 'stopped',
      stopReason: {
        failure: 'read_failed',
        timeout: 'read_timeout',
        newer: 'newer_report',
        stale: 'invalid_readback',
      }[kind],
    });
  },
);

it.each(['source', 'preset'] as const)(
  'verifies %s without resending or inventing preset confirmation',
  async (property) => {
    const s = setup();
    const command =
      property === 'source'
        ? await s.selectSource()
        : await s.engine.requestMusic(
            target,
            { property, value: 'optical' },
            human,
          );
    await s.advance(1_000);
    await s.advance(60_000);
    expect(s.adapter.readStatus).toHaveBeenCalledTimes(1);
    expect(s.adapter.dispatched).toHaveLength(1);
    expect(s.record(command.id).status).toBe('unconfirmed');
    expect(s.record(command.id).recovery?.stage).toBe(
      property === 'source' ? 'matched' : 'stopped',
    );
  },
);

it('ordinary retry feedback confirms normally and preserves independent Pause safety', async () => {
  const s = setup();
  const command = await s.issue('playback', 'paused');
  const pause = structuredClone(s.engine.state.intent.holds);
  await s.advance(1_000);
  await s.advance(2_000);
  s.clock.advanceBy(1);
  s.feed('paused');
  expect(s.record(command.id).status).toBe('confirmed');
  expect(s.engine.state.intent.holds).toEqual(pause);
  await s.advance(60_000);
  expect(s.adapter.dispatched).toHaveLength(2);
});

it('rechecks before two non-overlapping retries at 2s and 5s and then stops', async () => {
  const s = setup();
  const command = await s.issue('volume', 0.4);
  await s.advance(1_000);
  await s.advance(1_999);
  expect(s.adapter.dispatched).toHaveLength(1);
  await s.advance(1);
  expect(s.adapter.dispatched).toHaveLength(2);
  await s.advance(1_000);
  await s.advance(4_999);
  expect(s.adapter.dispatched).toHaveLength(2);
  await s.advance(1);
  expect(s.adapter.dispatched).toHaveLength(3);
  await s.advance(1_000);
  expect(s.record(command.id)).toMatchObject({
    status: 'unconfirmed',
    recovery: {
      stage: 'stopped',
      attemptCount: 3,
      stopReason: 'attempt_limit',
    },
  });
  expect(s.adapter.readStatus).toHaveBeenCalledTimes(5);
  await s.advance(60_000);
  expect(s.adapter.dispatched).toHaveLength(3);
});

it('a newer Play vetoes an in-flight old Pause read', async () => {
  const s = setup();
  const read = deferred<MusicObservation>();
  s.adapter.readStatus.mockReturnValue(read.promise);
  const pause = await s.issue('playback', 'paused');
  await s.advance(1_000);
  await s.issue('playback', 'playing');
  read.resolve(s.report(0.3, 'playing'));
  await flush();
  await s.advance(2_000);
  expect(s.pauses()).toHaveLength(1);
  expect(s.record(pause.id)).toMatchObject({
    recovery: { stage: 'stopped', stopReason: 'superseded' },
  });
});

it('does not start recovery when original dispatch acceptance arrives after feedback timeout', async () => {
  const s = setup();
  const accepted = deferred<void>();
  s.adapter.dispatch = async (command) => {
    s.adapter.dispatched.push(command);
    await accepted.promise;
  };
  const request = s.issue('volume', 0.4);
  await s.advance(1_000);
  accepted.resolve();
  await request;
  await s.advance(60_000);
  expect(s.adapter.readStatus).not.toHaveBeenCalled();
  expect(s.adapter.dispatched).toHaveLength(1);
});

it('disposal invalidates deferred verification and releases every recovery timer', async () => {
  const s = setup();
  const read = deferred<MusicObservation>();
  s.adapter.readStatus.mockReturnValue(read.promise);
  await s.issue('volume', 0.4);
  await s.advance(1_000);
  s.engine.dispose();
  read.resolve(s.report());
  await flush();
  await s.advance(60_000);
  expect(s.adapter.dispatched).toHaveLength(1);
  expect(s.clock.pendingTimers()).toBe(0);
});

it('a dispatch accepted after disposal is not marked accepted and starts no recovery', async () => {
  const s = setup();
  const accepted = deferred<void>();
  s.adapter.dispatch = async (command) => {
    s.adapter.dispatched.push(command);
    await accepted.promise;
  };
  const request = s.issue('volume', 0.4);
  await flush();
  s.engine.dispose();
  accepted.resolve();
  expect((await request).acceptedAt).toBeUndefined();
  await s.advance(60_000);
  expect(s.adapter.readStatus).not.toHaveBeenCalled();
  expect(s.clock.pendingTimers()).toBe(0);
});

it('fade steps retain their own feedback lifecycle and never enter generic recovery', async () => {
  const s = setup();
  s.engine.startMusicFade({ target, volume: 0.32, durationMs: 1_000 }, human);
  await s.advance(1_000);
  await s.advance(1_000);
  await s.advance(60_000);
  expect(s.adapter.dispatched).toHaveLength(1);
  expect(s.adapter.readStatus).not.toHaveBeenCalled();
});

it('supersession ordering survives ledger pruning and an old deferred read completion', async () => {
  const s = setup();
  const read = deferred<MusicObservation>();
  s.adapter.readStatus.mockReturnValue(read.promise);
  const pause = await s.issue('playback', 'paused');
  await s.advance(1_000);
  await s.issue('playback', 'playing');
  // Same timestamp, no retained Pause/Play record left to consult afterward.
  for (let index = 0; index < 130; index++) {
    const volume = index % 2 === 0 ? 0.4 : 0.3;
    await s.issue('volume', volume);
    s.feed('playing', start - 1, volume, undefined, start - 1);
  }
  expect(
    s.engine.state.music.commands.some((command) => command.id === pause.id),
  ).toBe(false);
  read.resolve(s.report());
  await flush();
  await s.advance(10_000);
  expect(s.pauses()).toHaveLength(1);
  expect(s.engine.state.intent.holds).toEqual([]);
});

it('a human fade supersedes recovery without its verification read interrupting the fade', async () => {
  const s = setup();
  const read = deferred<MusicObservation>();
  s.adapter.readStatus.mockReturnValue(read.promise);
  await s.issue('volume', 0.4);
  await s.advance(1_000);
  s.engine.startMusicFade({ target, volume: 0.32, durationMs: 1_000 }, human);
  read.resolve(s.report(0.4));
  await flush();
  await s.advance(1_000);
  expect(s.adapter.dispatched).toHaveLength(2);
  expect(s.adapter.dispatched.at(-1)?.requested).toMatchObject({
    property: 'volume',
  });
  expect(s.engine.state.music.fades[target]?.startVolume).toBe(0.3);
  expect(s.engine.state.music.fades[target]?.status).toBe('active');
});

it('matching readback cannot consume the next genuine physical observation or clear Pause', async () => {
  const s = setup();
  await s.issue('playback', 'paused');
  s.adapter.readStatus.mockImplementation(async () => s.report(0.4, 'paused'));
  await s.issue('volume', 0.4);
  await s.advance(1_000);
  const pause = structuredClone(s.engine.state.intent.holds);
  expect(s.engine.getMusicState(target).observed.volume).toBe(0.3);
  s.feed('playing', start - 1, 0.45);
  expect(s.policy().effectiveTarget).toBe(0.45);
  expect(s.engine.state.intent.holds).toEqual(pause);
});

it('an eligible automatic resume yields when the 23:00 quiet-hours gate starts', async () => {
  const s = setup(1_000, Date.parse('2026-10-04T22:59:59+02:00'));
  await automaticPause(s);
  s.feed('paused');
  await s.occupy();
  await flush();
  const play = s.adapter.dispatched.find(
    (command) =>
      command.requested.property === 'playback' &&
      command.requested.value === 'playing',
  )!;
  await s.advance(1_000);
  await s.advance(10_000);
  expect(s.record(play.id).recovery?.stopReason).toBe('policy_changed');
  expect(
    s.adapter.dispatched.filter((command) => command.id === play.id),
  ).toHaveLength(1);
});

it('late automatic retry feedback cannot replace a newer manual baseline after the original attribution window', async () => {
  const s = setup(35_000);
  await s.occupy();
  await s.occupy(2);
  await flush();
  await s.advance(35_000);
  await s.advance(2_000);
  expect(s.adapter.dispatched).toHaveLength(2);
  s.feed('playing', start - 1, 0.2);
  const manual = await s.issue('volume', 0.6);
  s.feed('playing', start - 1, 0.6, manual.id);
  const intent = s.engine.getMusicIntentSnapshot();
  s.clock.advanceBy(1);
  s.feed('playing', start - 1, 0.2);
  expect(s.policy().effectiveTarget).toBe(0.6);
  expect(s.engine.getMusicIntentSnapshot()).toEqual(intent);
  expect(s.engine.getMusicState(target).observed.volume).toBe(0.2);
});

it('late automatic Pause retry feedback retains attribution before a newer manual Play', async () => {
  const s = setup(10_000);
  const pause = await automaticPause(s);
  for (const ms of [10_000, 2_000, 10_000, 5_000, 10_000]) await s.advance(ms);
  expect(s.record(pause.id)).toMatchObject({
    status: 'unconfirmed',
    recovery: { attemptCount: 3, stopReason: 'attempt_limit' },
  });
  await s.advance(1_000);
  await s.issue('playback', 'playing');
  s.clock.advanceBy(1);
  s.feed('paused', s.clock.now() - 2);
  expect(s.record(pause.id).status).toBe('confirmed');
  expect(s.engine.state.intent.holds).toEqual([]);
  expect(s.pauses()).toHaveLength(3);
});
