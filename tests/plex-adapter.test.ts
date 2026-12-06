import { describe, expect, it } from 'vitest';
import { PlexObservationSchema, type PlexConfig } from '../src/core/plex.js';
import {
  TOKEN,
  connected,
  container,
  elapse,
  fixture,
  flush,
  item,
  notification,
  setup,
  type Harness,
} from './plex-fixtures.js';

const frame = (h: Harness, payload: unknown): void =>
  h.sockets.last.handlers.onMessage(
    typeof payload === 'string' ? payload : JSON.stringify(payload),
  );

/** Delivers a notification and lets its debounced read finish. */
async function notify(
  h: Harness,
  key: string,
  state: string,
  offset?: number,
): Promise<void> {
  frame(h, notification(key, state, offset));
  h.clock.advanceBy(200);
  await flush();
}

const users: PlexConfig['users'] = [{ id: '2', label: 'Own', own: true }];
const devices: PlexConfig['devices'] = [
  {
    id: 'living-room-tv',
    label: 'Living room TV',
    match: { machineIdentifier: 'device-tv' },
    location: 'room',
  },
  {
    id: 'office-pc',
    label: 'Office PC',
    match: { product: 'plex for linux' },
    location: 'elsewhere',
    computerDeviceId: 'office',
  },
];

describe('Plex adapter: connecting and reading', () => {
  it('connects with the token in a header only and reads the list once', async () => {
    const h = setup();
    expect(h.adapter.current()).toMatchObject({
      availability: 'unknown',
      freshness: 'unknown',
      reason: 'awaiting_state',
      sessions: [],
    });
    h.adapter.start();
    expect(h.sockets.last.url).toBe(
      'ws://plex.test:32400/:/websockets/notifications',
    );
    expect(h.sockets.last.url).not.toContain(TOKEN);
    expect(h.sockets.last.headers['X-Plex-Token']).toBe(TOKEN);
    // The socket decides first: nothing is polled while it connects.
    h.clock.advanceBy(9_000);
    expect(h.server.requests).toHaveLength(0);
    h.server.serve(container(item({ offset: 5_000 })));
    h.sockets.last.handlers.onOpen();
    await flush();
    expect(h.server.requests).toHaveLength(1);
    expect(h.server.requests[0]!.url).toBe(
      'http://plex.test:32400/status/sessions',
    );
    expect(h.server.requests[0]!.url).not.toContain(TOKEN);
    expect(h.server.requests[0]!.headers['X-Plex-Token']).toBe(TOKEN);
    expect(h.server.requests[0]!.headers['Accept']).toBe('application/json');
    const now = h.clock.now();
    expect(h.adapter.current()).toMatchObject({
      availability: 'online',
      freshness: 'fresh',
      reason: 'live',
      sessions: [
        {
          sessionKey: '1',
          state: 'playing',
          mediaType: 'movie',
          viewOffsetMs: 5_000,
          durationMs: 3_600_000,
          startedAt: now,
          stateChangedAt: now,
          stopReason: null,
          player: { id: 'device-tv', local: true },
          attribution: 'unknown',
          placement: { deviceKey: null, location: 'unknown' },
        },
      ],
    });
  });

  it('reads the recorded Plex shape', async () => {
    const h = setup({
      users: [{ id: '2', label: 'Own', own: true }],
      devices: [
        {
          id: 'tv',
          label: 'TV',
          match: { machineIdentifier: 'device-living-room-tv' },
          location: 'room',
        },
      ],
    });
    h.server.serve(fixture('status-sessions.json'));
    h.adapter.start();
    h.sockets.last.handlers.onOpen();
    await flush();
    const [own, guest] = h.adapter.current().sessions;
    expect(own).toMatchObject({
      sessionKey: '31',
      mediaType: 'episode',
      title: 'Example Episode',
      grandparentTitle: 'Example Series',
      state: 'playing',
      viewOffsetMs: 600_000,
      durationMs: 2_640_000,
      user: { id: '2', name: 'own-user' },
      player: {
        id: 'device-living-room-tv',
        name: 'Living room TV',
        product: 'Plex for Apple TV',
        platform: 'tvOS',
        local: true,
      },
      attribution: 'own',
      placement: { deviceKey: 'tv', location: 'room' },
    });
    expect(guest).toMatchObject({
      sessionKey: '32',
      state: 'paused',
      attribution: 'other',
      placement: { deviceKey: null, location: 'unknown' },
    });
  });

  it('does not poll while the socket is healthy, except a slow safety read', async () => {
    const h = setup();
    await connected(h, item());
    await elapse(h, 299_000);
    expect(h.server.requests).toHaveLength(1);
    h.clock.advanceBy(1_000);
    await flush();
    expect(h.server.requests).toHaveLength(2);
    await elapse(h, 300_000);
    expect(h.server.requests).toHaveLength(3);
  });
});

describe('Plex adapter: playback changes', () => {
  it('follows play, pause, resume and stop with history', async () => {
    const h = setup();
    await connected(h, item({ offset: 10_000 }));
    const startedAt = h.clock.now();

    h.clock.advanceBy(30_000);
    h.server.serve(container(item({ state: 'paused', offset: 40_000 })));
    await notify(h, '1', 'paused');
    const pausedAt = h.clock.now();
    expect(h.adapter.current().sessions[0]).toMatchObject({
      state: 'paused',
      startedAt,
      stateChangedAt: pausedAt,
      viewOffsetMs: 40_000,
    });

    h.clock.advanceBy(60_000);
    h.server.serve(container(item({ state: 'playing', offset: 40_000 })));
    await notify(h, '1', 'playing');
    expect(h.adapter.current().sessions[0]).toMatchObject({
      state: 'playing',
      startedAt,
      stateChangedAt: h.clock.now(),
    });

    h.server.serve(container());
    await notify(h, '1', 'stopped');
    const stopped = h.adapter.current();
    expect(stopped.freshness).toBe('fresh');
    expect(stopped.sessions).toHaveLength(1);
    expect(stopped.sessions[0]).toMatchObject({
      state: 'stopped',
      stopReason: 'ended',
      startedAt,
    });
    h.clock.advanceBy(10_000);
    expect(h.adapter.current()).toMatchObject({
      availability: 'online',
      freshness: 'fresh',
      sessions: [],
    });
  });

  it('reports buffering as its own state', async () => {
    const h = setup();
    await connected(h, item());
    h.server.serve(container(item({ state: 'buffering' })));
    await notify(h, '1', 'buffering');
    expect(h.adapter.current().sessions[0]!.state).toBe('buffering');
  });

  it('reports a seek as a new position, not a state change', async () => {
    const h = setup();
    await connected(h, item({ offset: 10_000 }));
    const before = h.adapter.current().sessions[0]!;
    h.clock.advanceBy(20_000);
    const requests = h.server.requests.length;
    // Ordinary progress is not news.
    await notify(h, '1', 'playing', 30_500);
    expect(h.server.requests).toHaveLength(requests);
    h.server.serve(container(item({ state: 'playing', offset: 900_000 })));
    await notify(h, '1', 'playing', 900_000);
    expect(h.server.requests).toHaveLength(requests + 1);
    const after = h.adapter.current().sessions[0]!;
    expect(after.state).toBe('playing');
    expect(after.stateChangedAt).toBe(before.stateChangedAt);
    expect(after.viewOffsetMs).toBe(900_000);
  });

  it('does not publish a moving play head', async () => {
    const h = setup();
    await connected(h, item({ offset: 10_000 }));
    const published = h.observations.length;
    // Plex keeps counting: at the safety read the play head is 300 s on.
    h.server.serve(container(item({ offset: 310_000 })));
    await elapse(h, 300_000);
    // The safety read ran, and the position matched where playback should be.
    expect(h.observations).toHaveLength(published);
  });

  it('ignores repeated state notifications and other notification types', async () => {
    const h = setup();
    await connected(h, item({ state: 'paused', offset: 1_000 }));
    const requests = h.server.requests.length;
    for (let i = 0; i < 3; i++) await notify(h, '1', 'paused', 1_000);
    frame(h, fixture('notification-activity.json'));
    frame(h, 'not json');
    frame(h, { NotificationContainer: { type: 'playing', size: 'x' } });
    await notify(h, '999', 'stopped');
    h.clock.advanceBy(1_000);
    await flush();
    expect(h.server.requests).toHaveLength(requests);
  });

  it('reads a burst of notifications once and a late one after the read', async () => {
    const h = setup();
    await connected(h, item());
    const requests = h.server.requests.length;
    h.server.serve(container(item({ state: 'paused' })));
    frame(h, notification('1', 'paused'));
    h.clock.advanceBy(100);
    frame(h, notification('1', 'paused'));
    frame(h, notification('1', 'paused'));
    h.clock.advanceBy(100);
    await flush();
    expect(h.server.requests).toHaveLength(requests + 1);

    // A notification during a slow read waits for it, then triggers one more.
    h.server.hang();
    frame(h, notification('1', 'playing'));
    h.clock.advanceBy(200);
    await flush();
    frame(h, notification('1', 'buffering'));
    h.clock.advanceBy(200);
    await flush();
    expect(h.server.requests).toHaveLength(requests + 2);
    h.server.serve(container(item({ state: 'playing' })));
    h.server.release(container(item({ state: 'playing' })));
    await flush();
    expect(h.server.requests).toHaveLength(requests + 3);
  });

  it('builds state from the list, so a stale or reordered notification changes nothing', async () => {
    const h = setup();
    await connected(h, item({ state: 'paused' }));
    // A late "playing" notification; the server says paused.
    await notify(h, '1', 'playing');
    expect(h.adapter.current().sessions[0]!.state).toBe('paused');
  });

  it('treats a new session key on the same player as a replacement', async () => {
    const h = setup();
    await connected(h, item({ key: '1' }));
    h.clock.advanceBy(5_000);
    h.server.serve(container(item({ key: '2', title: 'Another' })));
    await notify(h, '2', 'playing');
    const sessions = h.adapter.current().sessions;
    expect(sessions.map((s) => [s.sessionKey, s.state])).toEqual([
      ['1', 'stopped'],
      ['2', 'playing'],
    ]);
    expect(sessions[0]!.stopReason).toBe('ended');
    expect(sessions[1]!.startedAt).toBe(h.clock.now());
  });

  it('keeps an own and another user session apart', async () => {
    const h = setup({ users, devices });
    await connected(
      h,
      item({ key: '1', user: '2' }),
      item({
        key: '2',
        user: '3',
        userName: 'guest-user',
        player: 'device-pc',
        playerName: 'Office PC',
        product: 'Plex for Linux',
        platform: 'Linux',
      }),
      item({ key: '3', user: '3', player: 'device-room-tablet' }),
    );
    const [own, guest, other] = h.adapter.current().sessions;
    expect(own).toMatchObject({
      attribution: 'own',
      placement: { deviceKey: 'living-room-tv', location: 'room' },
    });
    expect(guest).toMatchObject({
      attribution: 'other',
      placement: {
        deviceKey: 'office-pc',
        location: 'elsewhere',
        computerDeviceId: 'office',
      },
    });
    // Another household member on a device that is in the room: whose is
    // known, and so is where; nothing here decides what it means.
    expect(other).toMatchObject({
      attribution: 'other',
      placement: { deviceKey: null, location: 'unknown' },
    });
  });

  it('matches devices by name and platform too, first match winning', async () => {
    const h = setup({
      devices: [
        {
          id: 'first',
          label: 'First',
          match: { name: 'LIVING ROOM TV', platform: 'tvos' },
          location: 'room',
        },
        {
          id: 'second',
          label: 'Second',
          match: { product: 'Plex for Apple TV' },
          location: 'elsewhere',
        },
      ],
    });
    await connected(h, item());
    expect(h.adapter.current().sessions[0]!.placement.deviceKey).toBe('first');
  });

  it('attributes nothing when the Plex user is not reported', async () => {
    const h = setup({ users });
    const bare = item();
    delete bare['User'];
    await connected(h, bare);
    expect(h.adapter.current().sessions[0]!.attribution).toBe('unknown');
  });

  it('leaves out ignored media types', async () => {
    const h = setup({ ignoreMediaTypes: ['clip'] });
    await connected(h, item({ type: 'clip' }), item({ key: '2' }));
    expect(
      h.adapter.current().sessions.map((session) => session.sessionKey),
    ).toEqual(['2']);
  });

  it('shortens titles and maps unknown media types', async () => {
    const h = setup({ users });
    await connected(
      h,
      item({ type: 'photo', title: 'x'.repeat(500), duration: 0 }),
    );
    const session = h.adapter.current().sessions[0]!;
    expect(session.mediaType).toBe('other');
    expect(session.title).toHaveLength(120);
    expect(session.durationMs).toBeNull();
  });
});

describe('Plex adapter: connection loss', () => {
  it('polls while the socket is down, reconnects and stops polling', async () => {
    const h = setup();
    await connected(h, item());
    h.sockets.last.handlers.onClose(1006);
    await flush();
    expect(h.sockets.sockets).toHaveLength(1);
    const requests = h.server.requests.length;
    // Backoff of one second, then a new attempt; the poll comes at 15 s.
    h.clock.advanceBy(1_000);
    expect(h.sockets.sockets).toHaveLength(2);
    await elapse(h, 14_000);
    expect(h.server.requests).toHaveLength(requests + 1);
    // A hanging attempt is bounded and polling goes on.
    h.sockets.last.handlers.onError();
    await elapse(h, 15_000);
    expect(h.server.requests.length).toBeGreaterThanOrEqual(requests + 2);

    // The socket comes back: a read on the new connection, then quiet.
    h.clock.advanceBy(2_000);
    h.sockets.last.handlers.onOpen();
    await flush();
    const recovered = h.server.requests.length;
    await elapse(h, 120_000);
    expect(h.server.requests).toHaveLength(recovered);
    expect(h.adapter.current().freshness).toBe('fresh');
  });

  it('backs off from one second to one minute', async () => {
    const h = setup();
    h.adapter.start();
    const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (const delay of delays) {
      const count = h.sockets.sockets.length;
      h.sockets.last.handlers.onError();
      h.clock.advanceBy(delay - 1);
      expect(h.sockets.sockets).toHaveLength(count);
      h.clock.advanceBy(1);
      expect(h.sockets.sockets).toHaveLength(count + 1);
    }
  });

  it('retries when the socket cannot even be created', () => {
    const h = setup();
    h.sockets.throwOnCreate = true;
    h.adapter.start();
    h.sockets.throwOnCreate = false;
    h.clock.advanceBy(1_000);
    expect(h.sockets.sockets).toHaveLength(1);
  });

  it('drops a half-open socket that stops answering pings', async () => {
    const h = setup();
    h.sockets.autoPong = false;
    await connected(h, item());
    const socket = h.sockets.last;
    h.clock.advanceBy(30_000);
    expect(socket.pings).toBe(1);
    h.clock.advanceBy(9_999);
    expect(socket.terminated).toBe(false);
    h.clock.advanceBy(1);
    expect(socket.terminated).toBe(true);
    h.clock.advanceBy(1_000);
    expect(h.sockets.sockets).toHaveLength(2);
    // The dead socket's late events are ignored.
    socket.handlers.onClose(1006);
    expect(h.sockets.sockets).toHaveLength(2);
  });

  it('keeps a socket that answers', async () => {
    const h = setup();
    await connected(h, item());
    const socket = h.sockets.last;
    await elapse(h, 125_000);
    expect(socket.pings).toBe(4);
    expect(socket.terminated).toBe(false);
    expect(h.sockets.sockets).toHaveLength(1);
    expect(h.adapter.current().freshness).toBe('fresh');
  });

  it('polls slowly when nothing has played for a while', async () => {
    const h = setup();
    await connected(h);
    h.sockets.last.handlers.onClose(1006);
    await elapse(h, 59_000);
    expect(h.server.requests).toHaveLength(1);
    h.clock.advanceBy(1_000);
    await flush();
    expect(h.server.requests).toHaveLength(2);
  });

  it('polls quickly while sessions exist', async () => {
    const h = setup();
    await connected(h, item());
    h.sockets.last.handlers.onClose(1006);
    await elapse(h, 15_000);
    expect(h.server.requests).toHaveLength(2);
  });

  it('calls the end of every known session a server restart after an outage', async () => {
    const h = setup();
    await connected(h, item({ key: '1' }), item({ key: '2', player: 'p2' }));
    h.server.fail(
      Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }),
    );
    h.sockets.last.handlers.onClose(1006);
    await elapse(h, 15_000);
    expect(h.logs.join('\n')).toContain('ECONNREFUSED');
    h.server.serve(container());
    await elapse(h, 15_000);
    const sessions = h.adapter.current().sessions;
    expect(sessions.map((s) => [s.state, s.stopReason])).toEqual([
      ['stopped', 'server_restart'],
      ['stopped', 'server_restart'],
    ]);
  });

  it('calls a socket drop followed by an empty list a restart, but a single ended session an ordinary end', async () => {
    const h = setup();
    await connected(h, item({ key: '1' }), item({ key: '2', player: 'p2' }));
    h.server.serve(container(item({ key: '2', player: 'p2' })));
    await notify(h, '1', 'stopped');
    expect(
      h.adapter.current().sessions.find((s) => s.sessionKey === '1')!
        .stopReason,
    ).toBe('ended');

    h.sockets.last.handlers.onClose(1006);
    h.server.serve(container());
    await elapse(h, 15_000);
    expect(
      h.adapter.current().sessions.find((s) => s.sessionKey === '2')!
        .stopReason,
    ).toBe('server_restart');
  });

  it('calls an ordinary end of all sessions an end while the socket is healthy', async () => {
    const h = setup();
    await connected(h, item());
    h.server.serve(container());
    await notify(h, '1', 'stopped');
    expect(h.adapter.current().sessions[0]!.stopReason).toBe('ended');
  });
});

describe('Plex adapter: honesty about what it does not know', () => {
  it('is never "idle" before the first read or when the server is unreachable', async () => {
    const h = setup();
    h.server.fail(
      Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }),
    );
    h.adapter.start();
    h.sockets.last.handlers.onError();
    await elapse(h, 60_000);
    expect(h.adapter.current()).toMatchObject({
      availability: 'offline',
      freshness: 'unknown',
      reason: 'unreachable',
      sessions: [],
    });
  });

  it('turns stale after the maximum age without any confirmation', async () => {
    const h = setup();
    await connected(h, item());
    h.server.fail();
    h.sockets.last.handlers.onClose(1006);
    await elapse(h, 170_000);
    expect(h.adapter.current()).toMatchObject({
      availability: 'online',
      freshness: 'fresh',
    });
    expect(h.adapter.current().sessions).toHaveLength(1);
    await elapse(h, 10_000);
    const stale = h.adapter.current();
    expect(stale).toMatchObject({
      availability: 'offline',
      freshness: 'stale',
      reason: 'unreachable',
      sessions: [],
    });
    expect(h.observations.at(-1)).toEqual(stale);
    // Back again: the session list returns with its history.
    h.server.serve(container(item()));
    h.clock.advanceBy(60_000);
    h.sockets.last.handlers.onOpen();
    await flush();
    expect(h.adapter.current()).toMatchObject({
      freshness: 'fresh',
      sessions: [{ sessionKey: '1', state: 'playing' }],
    });
  });

  it('answers unauthorized at once, with no sessions', async () => {
    const h = setup();
    h.server.status(401);
    h.adapter.start();
    h.sockets.last.handlers.onOpen();
    await flush();
    expect(h.adapter.current()).toMatchObject({
      availability: 'unknown',
      reason: 'unauthorized',
      sessions: [],
    });
  });

  it('ignores a malformed list and keeps the last one until it expires', async () => {
    const h = setup();
    await connected(h, item());
    h.sockets.last.handlers.onClose(1006);
    h.server.serve({ unexpected: true });
    await elapse(h, 60_000);
    expect(h.adapter.current().sessions).toHaveLength(1);
    await elapse(h, 130_000);
    expect(h.adapter.current()).toMatchObject({
      availability: 'unknown',
      freshness: 'stale',
      reason: 'malformed',
      sessions: [],
    });
  });

  it('rejects a list with a session it cannot read as a whole', async () => {
    const h = setup();
    await connected(h, item());
    const odd = item({ key: '2', state: 'teleporting' });
    h.server.serve(container(item(), odd));
    h.sockets.last.handlers.onClose(1006);
    await elapse(h, 15_000);
    expect(h.adapter.current().sessions.map((s) => s.sessionKey)).toEqual([
      '1',
    ]);
  });

  it('rejects an oversized answer', async () => {
    const h = setup();
    h.server.reply = () =>
      new Response(JSON.stringify({ pad: 'x'.repeat(2_200_000) }));
    h.adapter.start();
    h.sockets.last.handlers.onOpen();
    await flush();
    expect(h.adapter.current().freshness).toBe('unknown');
    expect(h.adapter.current().reason).toBe('malformed');
  });

  it('gives up on a request that never answers', async () => {
    const h = setup();
    h.server.hang();
    h.adapter.start();
    h.sockets.last.handlers.onOpen();
    await flush();
    await elapse(h, 10_000);
    expect(h.logs.join('\n')).toContain('TIMEOUT');
    expect(h.adapter.current().reason).toBe('unreachable');
  });
});

describe('Plex adapter: secrets and privacy', () => {
  it('never lets the token, titles or names into logs or errors', async () => {
    const h = setup({ users });
    const failure = Object.assign(
      new Error(`request to http://plex.test/?X-Plex-Token=${TOKEN} failed`),
      { cause: { code: 'ECONNRESET' } },
    );
    await connected(h, item({ title: 'Secret Film Title' }));
    h.server.fail(failure);
    h.sockets.last.handlers.onError();
    await elapse(h, 300_000);
    h.server.status(500);
    await elapse(h, 300_000);
    h.server.status(401);
    await elapse(h, 300_000);
    h.adapter.stop();
    const logged = h.logs.join('\n');
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of [
      TOKEN,
      'Secret Film Title',
      'own-user',
      'Living room',
    ]) {
      expect(logged).not.toContain(secret);
    }
    expect(logged).toContain('ECONNRESET');
    // The observation carries no credential either.
    expect(JSON.stringify(h.observations)).not.toContain(TOKEN);
  });

  it('redacts the token even from a message that would carry it', () => {
    const h = setup();
    h.adapter.start();
    expect(() => h.adapter.stop()).not.toThrow();
    expect(h.logs.join('\n')).not.toContain(TOKEN);
  });

  it('refuses to run without a token', () => {
    expect(() => setup({}, { token: '' })).toThrow();
  });
});

describe('Plex adapter: lifecycle', () => {
  it('stops cleanly: no timers, no socket, no late work', async () => {
    const h = setup();
    await connected(h, item());
    frame(h, notification('1', 'paused'));
    const socket = h.sockets.last;
    h.adapter.stop();
    expect(h.clock.pendingTimers()).toBe(0);
    expect(socket.terminated).toBe(true);
    expect(h.adapter.current()).toMatchObject({
      reason: 'stopped',
      freshness: 'unknown',
      sessions: [],
    });
    const requests = h.server.requests.length;
    socket.handlers.onMessage(JSON.stringify(notification('1', 'paused')));
    socket.handlers.onClose(1006);
    await elapse(h, 600_000);
    expect(h.server.requests).toHaveLength(requests);
    expect(h.sockets.sockets).toHaveLength(1);
    h.adapter.stop();
  });

  it('can read once without starting, for a one-shot tool', async () => {
    const h = setup();
    h.server.serve(container(item()));
    await h.adapter.reconcile();
    expect(h.adapter.current()).toMatchObject({
      freshness: 'fresh',
      sessions: [{ sessionKey: '1' }],
    });
    expect(h.sockets.sockets).toHaveLength(0);
    h.adapter.stop();
    expect(h.clock.pendingTimers()).toBe(0);
  });

  it('notifies subscribers of changes only', async () => {
    const h = setup();
    let calls = 0;
    const unsubscribe = h.adapter.subscribe(() => calls++);
    await connected(h, item());
    const first = calls;
    expect(first).toBeGreaterThan(0);
    h.server.serve(container(item({ offset: 300_000 })));
    await elapse(h, 300_000);
    expect(calls).toBe(first);
    unsubscribe();
    h.server.serve(container());
    await notify(h, '1', 'stopped');
    expect(calls).toBe(first);
  });
});

describe('Plex adapter: a socket that cannot vouch for the list', () => {
  it('stops reporting sessions as live when reads fail but the socket answers pings', async () => {
    const h = setup();
    await connected(h, item());
    expect(h.adapter.current()).toMatchObject({
      freshness: 'fresh',
      reason: 'live',
    });
    // The session ends on the server, and from now on every read fails while
    // the websocket keeps answering its pings.
    h.server.fail();
    await elapse(h, 20 * 60_000);
    expect(h.sockets.sockets).toHaveLength(1);
    expect(h.sockets.last.pings).toBeGreaterThan(30);
    const observation = h.adapter.current();
    expect(observation.freshness).not.toBe('fresh');
    expect(observation.reason).not.toBe('live');
    expect(observation).toMatchObject({
      availability: 'offline',
      reason: 'unreachable',
      sessions: [],
    });
    // Polling took over from the healthy-socket safety read.
    expect(h.server.requests.length).toBeGreaterThan(10);
    // And a read that works again is believed again.
    h.server.serve(container());
    await elapse(h, 60_000);
    expect(h.adapter.current()).toMatchObject({
      freshness: 'fresh',
      reason: 'live',
      sessions: [],
    });
  });

  it('keeps a notification-triggered failure from being re-confirmed by frames', async () => {
    const h = setup();
    await connected(h, item());
    h.server.fail();
    await notify(h, '1', 'paused');
    const requests = h.server.requests.length;
    await elapse(h, 15_000);
    expect(h.server.requests.length).toBeGreaterThan(requests);
    await elapse(h, 200_000);
    expect(h.adapter.current().freshness).not.toBe('fresh');
  });
});

describe('Plex adapter: values the schema would refuse', () => {
  it('reads an absurd position or duration as unknown, not as a dropped observation', async () => {
    const h = setup();
    await connected(h, item({ offset: 1e20, duration: 1e20 }));
    const observation = h.adapter.current();
    expect(PlexObservationSchema.safeParse(observation).success).toBe(true);
    expect(observation).toMatchObject({
      reason: 'live',
      sessions: [{ viewOffsetMs: 0, durationMs: null }],
    });
  });

  it('never publishes more than the schema allows, live and ended together', async () => {
    const h = setup();
    const batch = (from: number): Record<string, unknown>[] =>
      Array.from({ length: 64 }, (_, index) =>
        item({ key: String(from + index) }),
      );
    await connected(h, ...batch(1));
    expect(h.adapter.current().sessions).toHaveLength(64);
    // Every one ends and 64 others start: 64 stopped entries plus 64 live.
    h.server.serve(container(...batch(1_000)));
    h.sockets.last.handlers.onClose(1006);
    await elapse(h, 15_000);
    const observation = h.adapter.current();
    expect(observation.sessions).toHaveLength(64);
    expect(PlexObservationSchema.safeParse(observation).success).toBe(true);
    expect(
      observation.sessions.every((session) => session.stopReason === null),
    ).toBe(true);
    for (const published of h.observations)
      expect(PlexObservationSchema.safeParse(published).success).toBe(true);
  });
});

describe('Plex adapter: reconnect backoff', () => {
  it('keeps backing off while a peer accepts the upgrade and closes at once', async () => {
    const h = setup();
    h.server.serve(container());
    h.adapter.start();
    const openedAt: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      openedAt.push(h.clock.now());
      h.sockets.last.handlers.onOpen();
      await flush();
      h.sockets.last.handlers.onClose(1006);
      const count = h.sockets.sockets.length;
      for (let waited = 0; h.sockets.sockets.length === count; waited++) {
        expect(waited).toBeLessThan(120_000);
        h.clock.advanceBy(100);
        await flush();
      }
    }
    openedAt.push(h.clock.now());
    const gaps = openedAt.slice(1).map((time, i) => time - openedAt[i]!);
    expect(gaps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
  });

  it('starts over once a connection has stayed up and answered a ping', async () => {
    const h = setup();
    await connected(h, item());
    h.sockets.last.handlers.onClose(1006);
    h.clock.advanceBy(1_000);
    expect(h.sockets.sockets).toHaveLength(2);
    h.sockets.last.handlers.onOpen();
    await flush();
    await elapse(h, 31_000);
    expect(h.sockets.last.pings).toBeGreaterThan(0);
    const count = h.sockets.sockets.length;
    h.sockets.last.handlers.onClose(1006);
    h.clock.advanceBy(1_000);
    expect(h.sockets.sockets).toHaveLength(count + 1);
  });
});

describe('Plex adapter: other people’s details', () => {
  const guestItem = (): Record<string, unknown> =>
    item({
      key: '2',
      user: '3',
      userName: 'guest-user',
      title: 'Private Guest Film',
      playerName: 'Guest bedroom TV',
      player: 'device-guest',
    });

  it('publishes titles and names only for sessions that are provably own', async () => {
    const h = setup({ users });
    await connected(h, item({ title: 'Own Film' }), guestItem());
    const [own, guest] = h.adapter.current().sessions;
    expect(own).toMatchObject({
      attribution: 'own',
      title: 'Own Film',
      user: { id: '2', name: 'own-user' },
      player: { name: 'Living room TV' },
    });
    expect(guest).toMatchObject({
      attribution: 'other',
      title: null,
      grandparentTitle: null,
      user: { id: '3', name: '' },
      player: { id: 'device-guest', name: '', product: 'Plex for Apple TV' },
      state: 'playing',
    });
    const published = JSON.stringify([h.adapter.current(), h.observations]);
    for (const secret of [
      'Private Guest Film',
      'guest-user',
      'Guest bedroom TV',
    ])
      expect(published).not.toContain(secret);
  });

  it('keeps the details out when attribution is unknown, and out of the stopped entry', async () => {
    const h = setup();
    await connected(h, guestItem());
    expect(h.adapter.current().sessions[0]).toMatchObject({
      attribution: 'unknown',
      title: null,
    });
    h.server.serve(container());
    await notify(h, '2', 'stopped');
    const ended = h.adapter.current().sessions[0]!;
    expect(ended.stopReason).toBe('ended');
    expect(JSON.stringify(ended)).not.toContain('Private Guest Film');
  });

  it('still decides placement from the player of a hidden session', async () => {
    const h = setup({ users, devices });
    await connected(h, item({ key: '3', user: '3', player: 'device-tv' }));
    expect(h.adapter.current().sessions[0]).toMatchObject({
      attribution: 'other',
      placement: { deviceKey: 'living-room-tv', location: 'room' },
    });
  });

  it('keeps them when the operator allows it', async () => {
    const h = setup({ users, publishOtherDetails: true });
    await connected(h, guestItem());
    expect(h.adapter.current().sessions[0]).toMatchObject({
      attribution: 'other',
      title: 'Private Guest Film',
      user: { name: 'guest-user' },
      player: { name: 'Guest bedroom TV' },
    });
  });
});
