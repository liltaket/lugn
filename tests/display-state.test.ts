import { describe, expect, it } from 'vitest';
import { FakeClock } from '../src/core/clock.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import {
  unknownComputerReadings,
  type ComputerObservation,
} from '../src/core/computer.js';
import type { MusicCommandRecord } from '../src/core/schemas.js';
import {
  DISPLAY_DECISIONS_PER_TARGET,
  displayPayloadKey,
  displayState,
  musicTrackControl,
} from '../src/runtime/display-state.js';

function engineState() {
  const engine = new LugnEngine(new FakeClock(1_000_000), {
    music: { targets: { 'music.room': [], 'music.other': [] } },
  });
  return { engine, state: structuredClone(engine.state) };
}

describe('displayState', () => {
  it('drops the logs a Hub never reads and keeps only whether the scene waits for a lamp', () => {
    const { state } = engineState();
    state.lighting.sceneRevision = 7;
    state.diagnostics = [{ at: 1 } as never];
    state.timings = [{ at: 1 } as never];
    state.commands = [
      { id: 'a', revision: 7, status: 'confirmed' } as never,
      { id: 'b', revision: 7, status: 'pending' } as never,
      { id: 'c', revision: 7, status: 'pending' } as never,
      { id: 'd', revision: 6, status: 'pending' } as never,
    ];
    const shown = displayState(state);
    expect('diagnostics' in shown).toBe(false);
    expect('timings' in shown).toBe(false);
    expect(shown.commands).toEqual([{ revision: 7, status: 'pending' }]);
    // Everything else is the same state.
    expect(shown.presence).toBe(state.presence);
    expect(shown.revision).toBe(state.revision);
    // The source is untouched.
    expect(state.commands).toHaveLength(4);
    // A command still pending for an older scene leaves nothing to wait for.
    state.commands = [{ id: 'd', revision: 6, status: 'pending' } as never];
    expect(displayState(state).commands).toEqual([]);
  });

  it('keeps what a Hub draws of the lamps, not who set them', () => {
    const { state } = engineState();
    const lamp = state.lighting.devices['lighting.desk']!;
    lamp.observed = { power: true, brightness: 30 };
    lamp.effectiveDesired = { power: true, brightness: 40 };
    lamp.baselineDesired = { power: true, brightness: 60 };
    lamp.ownership = { brightness: { kind: 'scene', revision: 1 } };
    state.intent.holds = [{ scope: 'lighting.property' } as never];

    const shown = displayState(state);

    expect('intent' in shown).toBe(false);
    expect(shown.lighting.devices['lighting.desk']).toStrictEqual({
      observed: { power: true, brightness: 30 },
      effectiveDesired: { power: true, brightness: 40 },
      availability: 'available',
    });
    expect(Object.keys(shown.lighting.devices)).toEqual(
      Object.keys(state.lighting.devices),
    );
    expect(shown.lighting.currentScene).toBe(state.lighting.currentScene);
    // The source is untouched.
    expect(lamp.ownership.brightness).toBeDefined();
    expect(lamp.baselineDesired.brightness).toBe(60);
    expect(state.intent.holds).toHaveLength(1);
  });

  it('keeps the latest decisions of each music target, in order', () => {
    const { state } = engineState();
    const decision = (target: string, at: number) =>
      ({
        target,
        at,
        reason: { kind: 'volume', value: 'automatic' },
      }) as never;
    state.music.decisions = [
      ...Array.from({ length: 12 }, (_, index) =>
        decision('music.room', index),
      ),
      decision('music.other', 100),
      ...Array.from({ length: 12 }, (_, index) =>
        decision('music.room', 200 + index),
      ),
    ];
    const kept = displayState(state).music.decisions!;
    const room = kept.filter((item) => item.target === 'music.room');
    expect(room).toHaveLength(DISPLAY_DECISIONS_PER_TARGET);
    expect(room.map((item) => item.at)).toEqual([
      204, 205, 206, 207, 208, 209, 210, 211,
    ]);
    expect(kept.filter((item) => item.target === 'music.other')).toHaveLength(
      1,
    );
    const times = kept.map((item) => item.at);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(state.music.decisions).toHaveLength(25);
  });

  it('keeps only the music commands a Hub can show, in ledger order', () => {
    const { state } = engineState();
    const room = state.music.devices['music.room']!;
    room.observedAt = 1_000;
    const command = (
      id: string,
      issuedAt: number,
      over: Partial<MusicCommandRecord> = {},
    ): MusicCommandRecord => ({
      id,
      target: 'music.room',
      requested: { property: 'volume', value: 0.3 },
      issuedAt,
      status: 'confirmed',
      provenance: {
        actor: { type: 'user', id: 'user' },
        source: 'test',
        reason: 'test',
      },
      ...over,
    });
    const readBack = (
      verifiedAt: number,
      reported = true,
    ): Partial<MusicCommandRecord> => ({
      recovery: {
        stage: 'stopped',
        attemptCount: 1,
        lastAttemptAt: 1,
        deadlineAt: 2,
        nextAttemptAt: null,
        stopReason: 'newer_report',
        verifiedAt,
        ...(reported ? { reported: { ...room.observed, volume: 0.5 } } : {}),
      },
    });
    state.music.commands = [
      command('old', 1),
      command('pending', 2, { status: 'pending' }),
      command('read-back', 3, readBack(1_001)),
      command('stale-read-back', 4, readBack(1_000)),
      command('read-without-report', 5, readBack(1_001, false)),
      command('latest', 9, { status: 'failed' }),
      command('later-in-ledger', 8),
      command('skip', 10, { requested: { property: 'track', value: 'next' } }),
      command('seek', 11, { requested: { property: 'seek', value: 5 } }),
      command('other-first', 7, { target: 'music.other' }),
      command('other-tie', 7, { target: 'music.other' }),
    ];
    const ids = () => displayState(state).music.commands.map((item) => item.id);
    expect(ids()).toEqual(['pending', 'read-back', 'latest', 'other-tie']);
    // A player never observed is older than any read-back.
    room.observedAt = null;
    expect(ids()).toEqual([
      'pending',
      'read-back',
      'stale-read-back',
      'latest',
      'other-tie',
    ]);
    // The ledger itself is untouched.
    expect(state.music.commands).toHaveLength(11);
  });

  it('sends desktop media without its inline cover', () => {
    const { state } = engineState();
    const media = {
      player: 'browser',
      identity: 'Browser',
      desktopEntry: 'browser',
      playback: 'playing' as const,
      title: 'A video',
      artists: ['Channel'],
      album: null,
      contentType: null,
    };
    const device = (
      list: ComputerObservation['observed']['media'],
    ): ComputerObservation => ({
      deviceId: 'desktop',
      availability: 'online',
      freshness: 'fresh',
      reason: 'live',
      observedAt: 1,
      receivedAt: 1,
      sessionId: 'session',
      sequence: 1,
      observed: { ...unknownComputerReadings(), media: list },
      activity: {
        classification: 'video',
        source: 'desktop-agent',
        basis: null,
      },
      lastEvent: null,
    });
    state.computer.devices = {
      desktop: device([
        { ...media, artwork: { provider: 'inline', data: 'aGVsbG8=' } },
      ]),
      unknown: device(null),
    };
    const shown = displayState(state).computer.devices;
    expect(shown['desktop']!.observed.media).toEqual([media]);
    // Unknown media stays unknown, which the page tells apart from none.
    expect(shown['unknown']!.observed.media).toBeNull();
    expect(
      state.computer.devices['desktop']!.observed.media![0],
    ).toHaveProperty('artwork');
  });

  it('keeps of a computer what the pages read, not its clocks and lists', () => {
    const { state } = engineState();
    const observation: ComputerObservation = {
      deviceId: 'desktop',
      availability: 'online',
      freshness: 'fresh',
      reason: 'live',
      observedAt: 5,
      receivedAt: 6,
      sessionId: 'session',
      sequence: 9,
      observed: {
        ...unknownComputerReadings(),
        locked: false,
        idle: false,
        activeApplication: {
          id: 'org.example.editor',
          resourceClass: 'editor',
        },
        media: [
          {
            player: 'spotify',
            identity: 'Spotify',
            desktopEntry: 'spotify',
            playback: 'playing',
            title: 'A song',
            artists: ['Artist'],
            album: null,
            contentType: 'music',
            positionSeconds: 12,
            durationSeconds: 200,
            positionUpdatedAt: 5,
          },
        ],
        browser: {
          name: 'firefox',
          updatedAt: 5,
          focused: true,
          windows: [],
          background: [],
        },
        visibleApplications: [],
      },
      activity: {
        classification: 'music',
        source: 'desktop-agent',
        basis: null,
      },
      lastEvent: {
        type: 'state_changed',
        sessionId: 'session',
        sequence: 9,
        occurredAt: 5,
        receivedAt: 6,
      },
    };
    state.computer.devices = { desktop: observation };
    // Every field src/ui reads of state.computer.devices[id].
    expect(displayState(state).computer.devices['desktop']).toStrictEqual({
      availability: 'online',
      freshness: 'fresh',
      sessionId: 'session',
      observed: {
        locked: false,
        idle: false,
        activeApplication: {
          id: 'org.example.editor',
          resourceClass: 'editor',
        },
        media: [
          {
            player: 'spotify',
            identity: 'Spotify',
            desktopEntry: 'spotify',
            playback: 'playing',
            title: 'A song',
            artists: ['Artist'],
            album: null,
            contentType: 'music',
          },
        ],
      },
    });
    expect(state.computer.devices['desktop']).toBe(observation);
    expect(observation.observed.media![0]).toHaveProperty('positionSeconds');
  });

  it('leaves a state without decisions alone', () => {
    const { state } = engineState();
    delete state.music.decisions;
    expect(displayState(state).music).toBe(state.music);
  });
});

describe('what a Hub decides from the trimmed state', () => {
  // The expressions src/ui uses (display.js, page-views.js, hub-policy.js),
  // applied to the state a Hub got before and gets now.
  const awaitingDevices = (state: {
    lighting: { sceneRevision: number };
    commands: ReadonlyArray<{ revision: number; status: string }>;
  }) =>
    state.commands.some(
      (command) =>
        command.revision === state.lighting.sceneRevision &&
        command.status === 'pending',
    );
  const typedNewer = (
    commands: ReadonlyArray<MusicCommandRecord>,
    target: string,
    device: { observedAt: number | null },
  ) =>
    commands.map(
      (command) =>
        command.target === target &&
        typeof command.recovery?.verifiedAt === 'number' &&
        command.recovery.verifiedAt > (device.observedAt ?? -1),
    );
  const looseNewer = (
    commands: ReadonlyArray<MusicCommandRecord>,
    target: string,
    device: { observedAt: number | null },
  ) =>
    commands.map(
      (command) =>
        command.target === target &&
        (command.recovery?.verifiedAt as number) > (device.observedAt ?? -1),
    );

  it('tells a waiting scene the same as the whole pending list did', () => {
    const { state } = engineState();
    const statuses = ['pending', 'confirmed', 'superseded', 'failed'] as const;
    for (let seed = 0; seed < 500; seed += 1) {
      state.lighting.sceneRevision = seed % 4;
      state.commands = Array.from({ length: seed % 7 }, (_, index) => ({
        id: `c${index}`,
        revision: (seed + index) % 4,
        status: statuses[(seed * 7 + index * 3) % 4]!,
      })) as never;
      const before = {
        lighting: state.lighting,
        commands: state.commands.filter((c) => c.status === 'pending'),
      };
      expect(awaitingDevices(displayState(state))).toBe(
        awaitingDevices(before),
      );
    }
  });

  it('caps a player observation time so every read-back comparison is unchanged', () => {
    const { state } = engineState();
    const room = state.music.devices['music.room']!;
    const command = (
      id: string,
      target: string,
      verifiedAt?: number,
    ): MusicCommandRecord => ({
      id,
      target,
      requested: { property: 'volume', value: 0.3 },
      issuedAt: 1,
      status: 'pending',
      provenance: {
        actor: { type: 'user', id: 'user' },
        source: 'test',
        reason: 'test',
      },
      ...(verifiedAt === undefined
        ? {}
        : {
            recovery: {
              stage: 'stopped',
              attemptCount: 1,
              lastAttemptAt: 1,
              deadlineAt: 2,
              nextAttemptAt: null,
              stopReason: 'newer_report',
              verifiedAt,
              reported: { ...room.observed, volume: 0.5 },
            },
          }),
    });
    const ledgers: MusicCommandRecord[][] = [
      [],
      [command('none', 'music.room')],
      [command('a', 'music.room', 1_000)],
      [
        command('a', 'music.room', 1_000),
        command('b', 'music.room', 1_500),
        command('c', 'music.other', 4_000),
        command('d', 'music.room'),
      ],
      [command('zero', 'music.room', 0)],
    ];
    const times = [null, 0, 1, 999, 1_000, 1_001, 1_499, 1_500, 1_501, 9_000];
    for (const ledger of ledgers)
      for (const observedAt of times) {
        state.music.commands = ledger;
        room.observedAt = observedAt;
        const shown = displayState(state).music;
        const device = shown.devices['music.room']!;
        for (const compare of [typedNewer, looseNewer])
          expect(compare(shown.commands, 'music.room', device)).toEqual(
            compare(shown.commands, 'music.room', room),
          );
        // Never observed stays never observed.
        expect(device.observedAt === null).toBe(observedAt === null);
      }
    // Passed through when nothing is capped; the source is never written.
    state.music.commands = [command('a', 'music.room', 1_000)];
    room.observedAt = 900;
    expect(displayState(state).music.devices).toBe(state.music.devices);
    room.observedAt = 2_000;
    expect(displayState(state).music.devices['music.room']!.observedAt).toBe(
      1_000,
    );
    expect(room.observedAt).toBe(2_000);
  });

  it('sends no new frame when only the trimmed fields change', () => {
    const { state } = engineState();
    const room = state.music.devices['music.room']!;
    room.availability = 'available';
    room.observedAt = 10_000;
    state.lighting.sceneRevision = 3;
    const lampCommand = (target: string, status: string) =>
      ({ id: target, target, revision: 3, status }) as never;
    state.commands = [
      lampCommand('lighting.a', 'pending'),
      lampCommand('lighting.b', 'pending'),
    ];
    const computer: ComputerObservation = {
      deviceId: 'desktop',
      availability: 'online',
      freshness: 'fresh',
      reason: 'live',
      observedAt: 1,
      receivedAt: 1,
      sessionId: 'session',
      sequence: 1,
      observed: {
        ...unknownComputerReadings(),
        idle: false,
        locked: false,
        browser: {
          name: 'firefox',
          updatedAt: 1,
          focused: true,
          windows: [],
          background: [],
        },
      },
      activity: {
        classification: 'desktop',
        source: 'desktop-agent',
        basis: null,
      },
      lastEvent: null,
    };
    state.computer.devices = { desktop: computer };
    const key = () => displayPayloadKey(JSON.stringify(displayState(state)));
    const first = key();
    // The player re-observed the same values.
    room.observedAt = 12_000;
    // One lamp confirmed while the other still waits.
    state.commands = [
      lampCommand('lighting.a', 'confirmed'),
      lampCommand('lighting.b', 'pending'),
    ];
    // The desktop agent reported again.
    state.computer.devices = {
      desktop: {
        ...computer,
        observedAt: 2,
        receivedAt: 2,
        sequence: 2,
        reason: 'retained',
        lastEvent: {
          type: 'state_changed',
          sessionId: 'session',
          sequence: 2,
          occurredAt: 2,
          receivedAt: 2,
        },
        observed: {
          ...computer.observed,
          browser: {
            name: 'firefox',
            updatedAt: 2,
            focused: false,
            windows: [],
            background: [],
          },
          visibleApplications: [],
        },
      },
    };
    expect(key()).toBe(first);
    // What the page shows still goes out.
    state.commands = [lampCommand('lighting.b', 'confirmed')];
    expect(key()).not.toBe(first);
    state.commands = [lampCommand('lighting.b', 'pending')];
    expect(key()).toBe(first);
    state.computer.devices['desktop']!.observed.locked = true;
    expect(key()).not.toBe(first);
  });
});

describe('displayPayloadKey', () => {
  it('ignores counters and evaluation clocks only', () => {
    const payload = (revision: number, evaluatedAt: number, title: string) =>
      JSON.stringify({
        deliveryRevision: revision,
        generatedAt: revision * 1000,
        state: { revision, updatedAt: revision * 7, sceneRevision: 3 },
        intelligence: { optical: [{ evaluatedAt }] },
        title,
      });
    expect(displayPayloadKey(payload(1, 10, 'a'))).toBe(
      displayPayloadKey(payload(2, 20, 'a')),
    );
    expect(displayPayloadKey(payload(1, 10, 'a'))).not.toBe(
      displayPayloadKey(payload(1, 10, 'b')),
    );
    // sceneRevision is real state, not a counter of the stream.
    expect(displayPayloadKey('{"sceneRevision":3}')).toBe(
      '{"sceneRevision":3}',
    );
  });
});

describe('musicTrackControl', () => {
  it('offers Nästa låt for an available player that is not on a computer input', () => {
    const { state } = engineState();
    const room = state.music.devices['music.room']!;
    const other = state.music.devices['music.other']!;
    room.availability = 'available';
    room.observed.source = 'Spotify';
    other.availability = 'available';
    other.observed.source = 'Optical';
    const routes = { 'music.other': { deviceId: 'kuffe', source: 'Optical' } };
    expect(musicTrackControl(state, routes)).toEqual({
      'music.room': true,
      'music.other': false,
    });
    // Off the computer's input the player skips again; unavailable never.
    other.observed.source = 'Spotify';
    room.availability = 'unavailable';
    expect(musicTrackControl(state, routes)).toEqual({
      'music.room': false,
      'music.other': true,
    });
    // An unknown source on a computer-routed player counts as the computer.
    other.observed.source = null;
    expect(musicTrackControl(state, routes)['music.other']).toBe(false);
  });
});
