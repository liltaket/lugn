import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PlexConfigSchema,
  PlexObservationSchema,
  defaultPlexClientIdentifier,
  parsePlexNotifications,
  parsePlexSessions,
  plexBaseUrlWarning,
  resolveAttribution,
  resolvePlacement,
  unknownPlexObservation,
} from '../src/core/plex.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { container, fixture, item, notification } from './plex-fixtures.js';

const base = { baseUrl: 'http://plex.test:32400', tokenEnv: 'PLEX_TOKEN' };

describe('Plex configuration', () => {
  it('is strict, with safe defaults', () => {
    expect(PlexConfigSchema.parse(base)).toEqual({
      ...base,
      maxAgeMs: 180_000,
      users: [],
      devices: [],
      ignoreMediaTypes: [],
      publishOtherDetails: false,
    });
    expect(PlexConfigSchema.safeParse({ ...base, extra: 1 }).success).toBe(
      false,
    );
  });

  it.each([
    ['a non-HTTP URL', { baseUrl: 'ftp://plex.test' }],
    ['a URL with credentials', { baseUrl: 'http://u:p@plex.test:32400' }],
    [
      'a URL with a token query',
      { baseUrl: 'http://plex.test/?X-Plex-Token=a' },
    ],
    ['a URL with a path', { baseUrl: 'http://plex.test/plex' }],
    ['text that is not a URL', { baseUrl: 'plex.test' }],
    ['a lower-case variable name', { tokenEnv: 'plex_token' }],
    ['a token instead of a name', { tokenEnv: 'abc-123=' }],
    ['a maximum age below the slowest poll', { maxAgeMs: 60_000 }],
    ['a very short client id', { clientIdentifier: 'x' }],
    ['a user without id or name', { users: [{ label: 'A', own: true }] }],
    [
      'duplicate user ids',
      {
        users: [
          { id: '1', label: 'A', own: true },
          { id: '1', label: 'B', own: false },
        ],
      },
    ],
    [
      'duplicate user names ignoring case',
      {
        users: [
          { name: 'Ann', label: 'A', own: true },
          { name: 'ANN', label: 'B', own: false },
        ],
      },
    ],
    [
      'a device with nothing to match',
      { devices: [{ id: 'tv', label: 'TV', match: {}, location: 'room' }] },
    ],
    [
      'a room device matched only by product',
      {
        devices: [
          {
            id: 'tv',
            label: 'TV',
            match: { product: 'Plex for Apple TV' },
            location: 'room',
          },
        ],
      },
    ],
    [
      'a room device matched only by platform',
      {
        devices: [
          {
            id: 'tv',
            label: 'TV',
            match: { platform: 'tvOS' },
            location: 'room',
          },
        ],
      },
    ],
    [
      'duplicate device ids',
      {
        devices: [
          { id: 'tv', label: 'A', match: { name: 'a' }, location: 'room' },
          { id: 'tv', label: 'B', match: { name: 'b' }, location: 'room' },
        ],
      },
    ],
    [
      'a device in an unknown location',
      {
        devices: [
          { id: 'tv', label: 'A', match: { name: 'a' }, location: 'attic' },
        ],
      },
    ],
    ['an unknown media type', { ignoreMediaTypes: ['podcast'] }],
  ])('rejects %s', (_label, change) => {
    expect(PlexConfigSchema.safeParse({ ...base, ...change }).success).toBe(
      false,
    );
  });

  it('derives a stable client id per host', () => {
    expect(defaultPlexClientIdentifier('host-a')).toBe(
      defaultPlexClientIdentifier('host-a'),
    );
    expect(defaultPlexClientIdentifier('host-a')).not.toBe(
      defaultPlexClientIdentifier('host-b'),
    );
    expect(defaultPlexClientIdentifier('host-a')).toMatch(
      /^lugn-[0-9a-f]{16}$/,
    );
  });
});

describe('Plex in the runtime configuration', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });
  const minimal = {
    homeAssistant: {
      baseUrl: 'http://ha.local',
      tokenEnv: 'HA_TOKEN',
      entities: { 'lighting.ceiling': 'light.ceiling' },
    },
    scenes: [],
  };
  function load(config: unknown, environment: NodeJS.ProcessEnv) {
    const directory = mkdtempSync(join(tmpdir(), 'lugn-plex-config-'));
    directories.push(directory);
    const path = join(directory, 'config.json');
    writeFileSync(path, JSON.stringify(config));
    return loadRuntimeConfig(path, environment);
  }

  it('changes nothing when absent', () => {
    expect(load(minimal, { HA_TOKEN: 'ha-token-value' }).plex).toBeUndefined();
  });

  it('reads the token from the named variable and derives a client id', () => {
    const config = load(
      { ...minimal, plex: base },
      { HA_TOKEN: 'ha-token-value', PLEX_TOKEN: ' plex-token-value ' },
    );
    expect(config.plex).toMatchObject({
      baseUrl: 'http://plex.test:32400',
      token: 'plex-token-value',
      tokenEnv: 'PLEX_TOKEN',
    });
    expect(config.plex!.clientIdentifier).toMatch(/^lugn-[0-9a-f]{16}$/);
  });

  it('loads without the token so Lugn can still start', () => {
    const config = load(
      { ...minimal, plex: base },
      { HA_TOKEN: 'ha-token-value' },
    );
    expect(config.plex!.token).toBeUndefined();
  });

  it('requires a linked computer to be configured', () => {
    const plex = {
      ...base,
      devices: [
        {
          id: 'pc',
          label: 'PC',
          match: { name: 'pc' },
          location: 'elsewhere',
          computerDeviceId: 'desktop',
        },
      ],
    };
    expect(() =>
      load({ ...minimal, plex }, { HA_TOKEN: 'ha-token-value' }),
    ).toThrow(/computer must be configured in mqtt.computers/);
    expect(
      load(
        {
          ...minimal,
          plex,
          mqtt: {
            url: 'mqtt://broker.test',
            computers: [{ deviceId: 'desktop' }],
          },
        },
        { HA_TOKEN: 'ha-token-value' },
      ).plex!.devices[0]!.computerDeviceId,
    ).toBe('desktop');
  });
});

describe('Plex parsing', () => {
  it('reads the documented sessions shape', () => {
    const parsed = parsePlexSessions(fixture('status-sessions.json'))!;
    expect(
      parsed.sessions.map((s) => [s.sessionKey, s.state, s.mediaType]),
    ).toEqual([
      ['31', 'playing', 'episode'],
      ['32', 'paused', 'movie'],
    ]);
    expect(parsed.sessions[1]!.player.local).toBe(true);
    expect(parsed.sessions[1]!.grandparentTitle).toBeNull();
  });

  it("accepts an empty list in either of Plex's spellings", () => {
    expect(parsePlexSessions({ MediaContainer: { size: 0 } })).toEqual({
      sessions: [],
    });
    expect(parsePlexSessions(container())).toEqual({ sessions: [] });
  });

  it.each([
    ['not an object', 'text'],
    ['no container', {}],
    ['a container that is not an object', { MediaContainer: 3 }],
    ['metadata that is not a list', { MediaContainer: { Metadata: {} } }],
    ['a session without a player', container({ sessionKey: '1' })],
    ['an unknown state', container(item({ state: 'dreaming' }))],
    [
      'a session without a key',
      container({ ...item(), sessionKey: undefined }),
    ],
  ])('rejects %s', (_label, payload) => {
    expect(parsePlexSessions(payload)).toBeNull();
  });

  it('accepts numeric ids and ignores a repeated key', () => {
    const numeric = { ...item({ key: '7' }), sessionKey: 7 };
    const parsed = parsePlexSessions(container(numeric, item({ key: '7' })))!;
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0]!.sessionKey).toBe('7');
  });

  it('treats a position or duration outside the believable range as unknown', () => {
    const [session] = parsePlexSessions(
      container(item({ offset: 1e20, duration: 1e20 })),
    )!.sessions;
    expect(session).toMatchObject({ viewOffsetMs: 0, durationMs: null });
    const [negative] = parsePlexSessions(
      container(item({ offset: -1e20, duration: Number.MAX_VALUE })),
    )!.sessions;
    expect(negative).toMatchObject({ viewOffsetMs: 0, durationMs: null });
    expect(parsePlexNotifications(notification('1', 'playing', 1e20))).toEqual([
      { sessionKey: '1', state: 'playing', viewOffsetMs: null },
    ]);
    for (const parsed of parsePlexSessions(
      container(item({ offset: 1e20, duration: 1e20 })),
    )!.sessions)
      expect(Number.isSafeInteger(parsed.viewOffsetMs)).toBe(true);
  });

  it('reads only playback notifications', () => {
    expect(
      parsePlexNotifications(fixture('notification-playing.json')),
    ).toEqual([{ sessionKey: '31', state: 'paused', viewOffsetMs: 600_000 }]);
    expect(parsePlexNotifications(notification('5', 'stopped'))).toEqual([
      { sessionKey: '5', state: 'stopped', viewOffsetMs: null },
    ]);
    expect(
      parsePlexNotifications(fixture('notification-activity.json')),
    ).toEqual([]);
    expect(
      parsePlexNotifications({ NotificationContainer: { type: 'playing' } }),
    ).toEqual([]);
    expect(parsePlexNotifications(notification('5', 'unknown'))).toEqual([]);
    expect(parsePlexNotifications(null)).toEqual([]);
  });
});

describe('Plex attribution and placement', () => {
  const user = { id: '2', name: 'Own-User' };
  it('is unknown without a list, other when unlisted', () => {
    expect(resolveAttribution(user, [])).toBe('unknown');
    expect(resolveAttribution(user, [{ id: '9', label: 'x', own: true }])).toBe(
      'other',
    );
  });
  it('matches by id or by name ignoring case', () => {
    expect(resolveAttribution(user, [{ id: '2', label: 'x', own: true }])).toBe(
      'own',
    );
    expect(
      resolveAttribution(user, [{ name: 'own-user', label: 'x', own: true }]),
    ).toBe('own');
    expect(
      resolveAttribution(user, [{ id: '2', label: 'x', own: false }]),
    ).toBe('other');
    expect(
      resolveAttribution({ id: '', name: '' }, [
        { id: '2', label: 'x', own: true },
      ]),
    ).toBe('unknown');
  });
  it('requires every given field of a device to match', () => {
    const player = {
      id: 'm1',
      name: 'Room TV',
      product: 'Plex for Apple TV',
      platform: 'tvOS',
      local: true,
    };
    const device = (match: Record<string, string>) => [
      { id: 'd', label: 'D', match, location: 'room' as const },
    ];
    expect(
      resolvePlacement(player, device({ machineIdentifier: 'm1' })).location,
    ).toBe('room');
    expect(
      resolvePlacement(
        player,
        device({ machineIdentifier: 'm1', platform: 'Linux' }),
      ).location,
    ).toBe('unknown');
    expect(
      resolvePlacement(player, device({ name: 'room tv' })).deviceKey,
    ).toBe('d');
    expect(resolvePlacement(player, [])).toEqual({
      deviceKey: null,
      location: 'unknown',
      computerDeviceId: null,
    });
  });
});

describe('Plex base URL warning', () => {
  it.each([
    'https://plex.example.com:32400',
    'http://localhost:32400',
    'http://127.0.0.1:32400',
    'http://192.168.1.10:32400',
    'http://10.0.0.5:32400',
    'http://172.20.0.2:32400',
    'http://100.101.102.103:32400',
    'http://plex:32400',
    'http://plex.local:32400',
    'http://[::1]:32400',
    'http://[fd12:3456::1]:32400',
  ])('accepts %s silently', (baseUrl) => {
    expect(plexBaseUrlWarning(baseUrl)).toBeNull();
  });

  it.each([
    'http://plex.example.com:32400',
    'http://203.0.113.7:32400',
    'http://172.32.0.1:32400',
    'http://[2001:db8::1]:32400',
  ])('warns about plain http to %s', (baseUrl) => {
    expect(plexBaseUrlWarning(baseUrl)).toContain('https');
  });
});

describe('Plex observation schema', () => {
  it('describes an unconfigured server as unknown, never idle', () => {
    const unknown = unknownPlexObservation();
    expect(PlexObservationSchema.parse(unknown)).toEqual({
      availability: 'unknown',
      freshness: 'unknown',
      reason: 'not_configured',
      observedAt: null,
      sessions: [],
    });
  });
});
