import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { defaultPlexClientIdentifier } from '../core/plex.js';

/**
 * Plex's PIN sign-in, for giving Lugn its own revocable app token instead of
 * the server owner's. The token is written to a private env file and is never
 * printed or logged (docs/PLEX.md).
 */

const PINS_URL = 'https://plex.tv/api/v2/pins';
const LINK_URL = 'https://plex.tv/link';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 64 * 1024;
const TOKEN_SHAPE = /^[A-Za-z0-9_.-]{8,256}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;

export class PlexLinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlexLinkError';
  }
}

export type PlexPin = { id: number; code: string };

export type PlexLinkDependencies = {
  fetch?: typeof fetch;
  /** Waits between polls; a test replaces it. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

function headers(clientIdentifier: string): Record<string, string> {
  return {
    Accept: 'application/json',
    'X-Plex-Client-Identifier': clientIdentifier,
    'X-Plex-Product': 'Lugn',
    'X-Plex-Device-Name': 'Lugn',
  };
}

async function json(
  transport: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await transport(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new PlexLinkError('Could not reach plex.tv');
  }
  try {
    const text = await response.text();
    if (text.length > MAX_BODY_BYTES)
      return { status: response.status, body: null };
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: null };
    }
  } finally {
    void response.body?.cancel().catch(() => undefined);
  }
}

/** Asks plex.tv for a short code the user enters at plex.tv/link. */
export async function requestPin(
  clientIdentifier: string,
  transport: typeof fetch = fetch,
): Promise<PlexPin> {
  const { status, body } = await json(transport, `${PINS_URL}?strong=false`, {
    method: 'POST',
    headers: headers(clientIdentifier),
  });
  const pin = body as { id?: unknown; code?: unknown } | null;
  if (
    status < 200 ||
    status >= 300 ||
    typeof pin?.id !== 'number' ||
    typeof pin.code !== 'string' ||
    !/^[A-Za-z0-9]{2,16}$/.test(pin.code)
  )
    throw new PlexLinkError('plex.tv did not issue a sign-in code');
  return { id: pin.id, code: pin.code };
}

/**
 * Polls until the code is claimed and returns the token, or throws when the
 * code expires or `timeoutMs` passes. The token never leaves this return value.
 */
export async function waitForToken(
  pin: PlexPin,
  clientIdentifier: string,
  dependencies: PlexLinkDependencies & {
    intervalMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<string> {
  const transport = dependencies.fetch ?? fetch;
  const sleep =
    dependencies.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = dependencies.now ?? Date.now;
  const deadline = now() + (dependencies.timeoutMs ?? 5 * 60_000);
  while (now() < deadline) {
    const { status, body } = await json(transport, `${PINS_URL}/${pin.id}`, {
      method: 'GET',
      headers: headers(clientIdentifier),
    });
    if (status === 404) throw new PlexLinkError('The sign-in code expired');
    const token = (body as { authToken?: unknown } | null)?.authToken;
    if (typeof token === 'string' && token !== '') {
      if (!TOKEN_SHAPE.test(token))
        throw new PlexLinkError('plex.tv returned an unexpected token format');
      return token;
    }
    await sleep(dependencies.intervalMs ?? 2_000);
  }
  throw new PlexLinkError('Timed out waiting for the code to be entered');
}

/**
 * Sets `NAME=value` in a private (0600) env file, keeping its other lines.
 * Refuses a symlink: a token must not be written through a link someone else
 * could have pointed elsewhere.
 */
export async function writeTokenEnvFile(
  path: string,
  name: string,
  token: string,
): Promise<void> {
  if (!ENV_NAME.test(name)) throw new PlexLinkError('Invalid variable name');
  if (!TOKEN_SHAPE.test(token)) throw new PlexLinkError('Invalid token format');
  const target = resolve(path);
  let existing = '';
  try {
    const stat = await lstat(target);
    if (stat.isSymbolicLink())
      throw new PlexLinkError('Refusing to write through a symbolic link');
    if (!stat.isFile()) throw new PlexLinkError('The env file is not a file');
    existing = await readFile(target, 'utf8');
  } catch (error) {
    if (error instanceof PlexLinkError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new PlexLinkError('Could not read the env file');
  }
  const line = `${name}=${token}`;
  const lines = existing === '' ? [] : existing.replace(/\n$/, '').split('\n');
  const index = lines.findIndex((entry) => entry.startsWith(`${name}=`));
  if (index === -1) lines.push(line);
  else lines[index] = line;
  // Write beside the target and rename: a crash never leaves a half file, and
  // the token is never readable by others, even briefly.
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  await writeFile(temporary, `${lines.join('\n')}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  try {
    await chmod(temporary, 0o600);
    await rename(temporary, target);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new PlexLinkError('Could not write the env file');
  }
}

/** Parses `NAME=value` lines; used to read the token back for the tools. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match) values[match[1]!] = match[2]!;
  }
  return values;
}

type Output = (line: string) => void;

const USAGE =
  'Usage: npm run plex:link -- --env-file <path> [--env-name PLEX_TOKEN] [--client-id <id>]';

/** The interactive helper behind `scripts/plex-link.mjs`; returns the exit code. */
export async function runPlexLinkCli(
  argv: string[],
  dependencies: PlexLinkDependencies = {},
  out: Output = (line) => console.log(line),
  err: Output = (line) => console.error(`[lugn] ${line}`),
): Promise<number> {
  let envFile: string | undefined;
  let envName = 'PLEX_TOKEN';
  let clientIdentifier = defaultPlexClientIdentifier(hostname());
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--help') {
      out(USAGE);
      return 0;
    }
    if (value === undefined || value.startsWith('--')) {
      err(USAGE);
      return 2;
    }
    if (flag === '--env-file') envFile = value;
    else if (flag === '--env-name') envName = value;
    else if (flag === '--client-id') clientIdentifier = value;
    else {
      err(USAGE);
      return 2;
    }
    i++;
  }
  if (
    envFile === undefined ||
    !ENV_NAME.test(envName) ||
    !CLIENT_ID.test(clientIdentifier)
  ) {
    err(USAGE);
    return 2;
  }
  try {
    const pin = await requestPin(clientIdentifier, dependencies.fetch);
    out(`Open ${LINK_URL} and enter the code: ${pin.code}`);
    out('Waiting for you to confirm (up to 5 minutes)...');
    const token = await waitForToken(pin, clientIdentifier, dependencies);
    await writeTokenEnvFile(envFile, envName, token);
    out(`Saved ${envName} to the env file (mode 600). The token is not shown.`);
    out(
      'Revoke it any time in Plex > Settings > Authorized devices (the "Lugn" entry).',
    );
    return 0;
  } catch (error) {
    err(
      error instanceof PlexLinkError
        ? error.message
        : 'Plex sign-in failed unexpectedly.',
    );
    return 1;
  }
}
