import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PlexLinkError,
  parseEnvFile,
  requestPin,
  runPlexLinkCli,
  waitForToken,
  writeTokenEnvFile,
} from '../src/runtime/plex-link.js';
import { TOKEN } from './plex-fixtures.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const tmp = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'lugn-plex-link-'));
  directories.push(directory);
  return directory;
};

type Call = { url: string; method: string; headers: Record<string, string> };
function plexTv(answers: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const transport = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
    });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    return new Response(JSON.stringify(answer.body), {
      status: answer.status ?? 200,
    });
  }) as typeof fetch;
  return { calls, transport };
}

describe('Plex PIN sign-in', () => {
  it('asks for a short code with a client id and product', async () => {
    const tv = plexTv([{ body: { id: 77, code: 'ABCD', authToken: null } }]);
    expect(await requestPin('lugn-test-client', tv.transport)).toEqual({
      id: 77,
      code: 'ABCD',
    });
    expect(tv.calls[0]).toMatchObject({
      url: 'https://plex.tv/api/v2/pins?strong=false',
      method: 'POST',
      headers: {
        'X-Plex-Client-Identifier': 'lugn-test-client',
        'X-Plex-Product': 'Lugn',
      },
    });
  });

  it('fails clearly when plex.tv answers badly', async () => {
    await expect(
      requestPin(
        'lugn-test-client',
        plexTv([{ status: 500, body: {} }]).transport,
      ),
    ).rejects.toThrow(PlexLinkError);
    await expect(
      requestPin(
        'lugn-test-client',
        plexTv([{ body: { id: 1, code: '<script>' } }]).transport,
      ),
    ).rejects.toThrow('did not issue');
    await expect(
      requestPin('lugn-test-client', (async () => {
        throw new Error('offline');
      }) as typeof fetch),
    ).rejects.toThrow('Could not reach plex.tv');
  });

  it('polls until the code is claimed', async () => {
    const tv = plexTv([
      { body: { id: 77, authToken: null } },
      { body: { id: 77, authToken: null } },
      { body: { id: 77, authToken: TOKEN } },
    ]);
    let slept = 0;
    const token = await waitForToken(
      { id: 77, code: 'ABCD' },
      'lugn-test-client',
      { fetch: tv.transport, sleep: async () => void slept++ },
    );
    expect(token).toBe(TOKEN);
    expect(slept).toBe(2);
    expect(tv.calls.at(-1)!.url).toBe('https://plex.tv/api/v2/pins/77');
  });

  it('gives up when the code expires or time runs out', async () => {
    await expect(
      waitForToken({ id: 1, code: 'ABCD' }, 'lugn-test-client', {
        fetch: plexTv([{ status: 404, body: {} }]).transport,
        sleep: async () => undefined,
      }),
    ).rejects.toThrow('expired');
    let now = 0;
    await expect(
      waitForToken({ id: 1, code: 'ABCD' }, 'lugn-test-client', {
        fetch: plexTv([{ body: { authToken: null } }]).transport,
        sleep: async () => void (now += 60_000),
        now: () => now,
        timeoutMs: 120_000,
      }),
    ).rejects.toThrow('Timed out');
  });

  it('refuses a token of an unexpected shape without echoing it', async () => {
    const odd = 'has spaces and\nnewline';
    const message = await waitForToken(
      { id: 1, code: 'ABCD' },
      'lugn-test-client',
      {
        fetch: plexTv([{ body: { authToken: odd } }]).transport,
      },
    ).then(
      () => '',
      (error: Error) => error.message,
    );
    expect(message).toContain('unexpected token format');
    expect(message).not.toContain('spaces');
  });
});

describe('token env file', () => {
  it('creates a private file', async () => {
    const path = join(tmp(), 'plex.env');
    await writeTokenEnvFile(path, 'PLEX_TOKEN', TOKEN);
    expect(readFileSync(path, 'utf8')).toBe(`PLEX_TOKEN=${TOKEN}\n`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('merges into an existing file and replaces only its own line', async () => {
    const path = join(tmp(), 'plex.env');
    writeFileSync(path, 'OTHER=keep\nPLEX_TOKEN=old\nLAST=1\n', {
      mode: 0o644,
    });
    await writeTokenEnvFile(path, 'PLEX_TOKEN', TOKEN);
    expect(readFileSync(path, 'utf8')).toBe(
      `OTHER=keep\nPLEX_TOKEN=${TOKEN}\nLAST=1\n`,
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(parseEnvFile(readFileSync(path, 'utf8'))).toEqual({
      OTHER: 'keep',
      PLEX_TOKEN: TOKEN,
      LAST: '1',
    });
  });

  it('refuses a symbolic link and leaves its target alone', async () => {
    const directory = tmp();
    const target = join(directory, 'target.env');
    writeFileSync(target, 'SAFE=1\n');
    const link = join(directory, 'link.env');
    symlinkSync(target, link);
    await expect(writeTokenEnvFile(link, 'PLEX_TOKEN', TOKEN)).rejects.toThrow(
      'symbolic link',
    );
    expect(readFileSync(target, 'utf8')).toBe('SAFE=1\n');
  });

  it('removes its temporary file when the final rename fails', async () => {
    const directory = tmp();
    const path = join(directory, 'plex.env');
    writeFileSync(path, 'SAFE=1\n');
    vi.mocked(fsPromises.rename).mockRejectedValueOnce(new Error('EXDEV'));
    await expect(writeTokenEnvFile(path, 'PLEX_TOKEN', TOKEN)).rejects.toThrow(
      'Could not write the env file',
    );
    expect(readdirSync(directory)).toEqual(['plex.env']);
    expect(readFileSync(path, 'utf8')).toBe('SAFE=1\n');
  });

  it('refuses a bad name or token', async () => {
    const path = join(tmp(), 'plex.env');
    await expect(writeTokenEnvFile(path, 'bad name', TOKEN)).rejects.toThrow();
    await expect(
      writeTokenEnvFile(path, 'PLEX_TOKEN', 'a\nB=injected'),
    ).rejects.toThrow('Invalid token format');
  });
});

describe('plex-link command', () => {
  it('prints the code, saves the token, and never shows it', async () => {
    const path = join(tmp(), 'plex.env');
    const tv = plexTv([
      { body: { id: 5, code: 'WXYZ', authToken: null } },
      { body: { id: 5, authToken: TOKEN } },
    ]);
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPlexLinkCli(
      ['--env-file', path, '--client-id', 'lugn-test-client'],
      { fetch: tv.transport, sleep: async () => undefined },
      (line) => out.push(line),
      (line) => err.push(line),
    );
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('https://plex.tv/link');
    expect(out.join('\n')).toContain('WXYZ');
    expect(out.join('\n') + err.join('\n')).not.toContain(TOKEN);
    expect(readFileSync(path, 'utf8')).toBe(`PLEX_TOKEN=${TOKEN}\n`);
  });

  it('reports failures without a token or a stack', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const tv = plexTv([{ status: 500, body: {} }]);
    const code = await runPlexLinkCli(
      ['--env-file', join(tmp(), 'plex.env')],
      { fetch: tv.transport },
      (line) => out.push(line),
      (line) => err.push(line),
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('did not issue');
  });

  it('checks its arguments', async () => {
    const err: string[] = [];
    expect(
      await runPlexLinkCli(
        [],
        {},
        () => undefined,
        (l) => err.push(l),
      ),
    ).toBe(2);
    expect(
      await runPlexLinkCli(
        ['--env-file'],
        {},
        () => undefined,
        (l) => err.push(l),
      ),
    ).toBe(2);
    expect(
      await runPlexLinkCli(
        ['--env-file', 'x', '--env-name', 'lower'],
        {},
        () => undefined,
        (l) => err.push(l),
      ),
    ).toBe(2);
    expect(err.length).toBe(3);
    expect(await runPlexLinkCli(['--help'], {}, () => undefined)).toBe(0);
  });
});
