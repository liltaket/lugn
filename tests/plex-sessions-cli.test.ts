import { describe, expect, it } from 'vitest';
import { runPlexSessionsCli } from '../src/runtime/plex-sessions.js';
import { TOKEN, fixture } from './plex-fixtures.js';

const config = JSON.stringify({
  plex: {
    baseUrl: 'http://plex.test:32400',
    tokenEnv: 'PLEX_TOKEN',
    users: [{ id: '2', label: 'Own', own: true }],
    devices: [
      {
        id: 'tv',
        label: 'TV',
        match: { machineIdentifier: 'device-living-room-tv' },
        location: 'room',
      },
    ],
  },
});

function run(
  argv: string[],
  env: NodeJS.ProcessEnv,
  transport: typeof fetch,
  files: Record<string, string> = { 'config.json': config },
) {
  const out: string[] = [];
  const err: string[] = [];
  const seen: Array<Record<string, string>> = [];
  const wrapped = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    seen.push({ ...(init?.headers as Record<string, string>) });
    return transport(input, init);
  }) as typeof fetch;
  return runPlexSessionsCli(
    ['--config', 'config.json', ...argv],
    env,
    {
      transport: wrapped,
      readText: (path) => {
        const text = files[path];
        if (text === undefined) throw new Error('missing');
        return text;
      },
    },
    (line) => out.push(line),
    (line) => err.push(line),
  ).then((code) => ({ code, out: out.join('\n'), err: err.join('\n'), seen }));
}

const serve = (body: unknown): typeof fetch =>
  (async () => Response.json(body)) as typeof fetch;

describe('plex-sessions command', () => {
  it('prints a redacted table of the mapping', async () => {
    const r = await run(
      [],
      { PLEX_TOKEN: TOKEN },
      serve(fixture('status-sessions.json')),
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain('PLAYER');
    expect(r.out).toContain('Living room TV');
    expect(r.out).toContain('own');
    expect(r.out).toContain('room:tv');
    expect(r.out).toContain('device-living-room-tv');
    expect(r.out).toContain('other');
    expect(r.out).toContain('episode');
    // No titles, no user names, and never the token.
    for (const hidden of [
      'Example Episode',
      'Example Movie',
      'own-user',
      'guest-user',
      TOKEN,
    ])
      expect(r.out + r.err).not.toContain(hidden);
    expect(r.seen[0]!['X-Plex-Token']).toBe(TOKEN);
  });

  it('shows titles and user names only when asked', async () => {
    const r = await run(
      ['--titles'],
      { PLEX_TOKEN: TOKEN },
      serve(fixture('status-sessions.json')),
    );
    expect(r.out).toContain('episode: Example Episode');
    expect(r.out).toContain('guest-user');
    expect(r.out).not.toContain(TOKEN);
  });

  it('reads the token from an env file', async () => {
    const r = await run(
      ['--env-file', 'plex.env'],
      {},
      serve(fixture('status-sessions.json')),
      { 'config.json': config, 'plex.env': `PLEX_TOKEN=${TOKEN}\n` },
    );
    expect(r.code).toBe(0);
  });

  it('says so when nothing is playing', async () => {
    const r = await run(
      [],
      { PLEX_TOKEN: TOKEN },
      serve({ MediaContainer: { size: 0 } }),
    );
    expect(r.code).toBe(0);
    expect(r.out).toBe('No sessions are playing right now.');
  });

  it('does not call an unreadable server idle', async () => {
    const r = await run([], { PLEX_TOKEN: TOKEN }, (async () => {
      throw new Error(`connect failed ${TOKEN}`);
    }) as typeof fetch);
    expect(r.code).toBe(1);
    expect(r.err).toContain('unreachable');
    expect(r.err).toContain('not "nothing playing"');
    expect(r.err).not.toContain(TOKEN);
  });

  it('reports a missing variable, config or section', async () => {
    expect((await run([], {}, serve({}))).err).toContain(
      'PLEX_TOKEN is not set',
    );
    expect(
      (await run([], { PLEX_TOKEN: TOKEN }, serve({}), { 'config.json': '{}' }))
        .err,
    ).toContain('no valid "plex" section');
    expect(
      (
        await run([], { PLEX_TOKEN: TOKEN }, serve({}), {
          'config.json': 'not json',
        })
      ).err,
    ).toContain('Could not read valid JSON');
    expect((await run(['--bogus'], {}, serve({}))).code).toBe(2);
  });
});
