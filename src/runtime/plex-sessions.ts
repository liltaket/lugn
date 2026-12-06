import { readFileSync } from 'node:fs';
import { PlexAdapter, type PlexAdapterOptions } from '../adapters/plex.js';
import {
  defaultPlexClientIdentifier,
  PlexConfigSchema,
  type PlexObservation,
} from '../core/plex.js';
import { hostname } from 'node:os';
import { parseEnvFile } from './plex-link.js';

const USAGE =
  'Usage: npm run plex:sessions -- [--config <path>] [--env-file <path>] [--titles]';

export type PlexSessionsDependencies = {
  transport?: typeof fetch;
  readText?: (path: string) => string;
};

type Output = (line: string) => void;

/**
 * Prints what Lugn sees on the Plex server and how it maps each session, so a
 * user and device mapping can be checked. Media titles and user names appear
 * only with `--titles`. Read-only: it never opens the notification socket.
 */
export async function runPlexSessionsCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  dependencies: PlexSessionsDependencies = {},
  out: Output = (line) => console.log(line),
  err: Output = (line) => console.error(`[lugn] ${line}`),
): Promise<number> {
  let configPath = env['LUGN_CONFIG_PATH'] ?? 'config.json';
  let envFile: string | undefined;
  let titles = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help') {
      out(USAGE);
      return 0;
    }
    if (flag === '--titles') {
      titles = true;
      continue;
    }
    const value = argv[i + 1];
    if (
      (flag !== '--config' && flag !== '--env-file') ||
      value === undefined ||
      value.startsWith('--')
    ) {
      err(USAGE);
      return 2;
    }
    if (flag === '--config') configPath = value;
    else envFile = value;
    i++;
  }
  const readText =
    dependencies.readText ?? ((path: string) => readFileSync(path, 'utf8'));
  let config;
  try {
    const raw = JSON.parse(readText(configPath)) as { plex?: unknown };
    const parsed = PlexConfigSchema.safeParse(raw.plex);
    if (!parsed.success) {
      err('The configuration has no valid "plex" section.');
      return 1;
    }
    config = parsed.data;
  } catch {
    err('Could not read valid JSON configuration.');
    return 1;
  }
  let token = env[config.tokenEnv]?.trim();
  if (envFile !== undefined) {
    try {
      token = parseEnvFile(readText(envFile))[config.tokenEnv] ?? token;
    } catch {
      err('Could not read the env file.');
      return 1;
    }
  }
  if (!token) {
    err(`Environment variable ${config.tokenEnv} is not set.`);
    return 1;
  }
  const adapter = new PlexAdapter({
    config: {
      ...config,
      clientIdentifier:
        config.clientIdentifier ?? defaultPlexClientIdentifier(hostname()),
      // An operator tool: nothing here reaches room state.
      publishOtherDetails: true,
    },
    token,
    ...(dependencies.transport === undefined
      ? {}
      : { transport: dependencies.transport }),
  } satisfies PlexAdapterOptions);
  await adapter.reconcile();
  const observation = adapter.current();
  adapter.stop();
  if (observation.freshness !== 'fresh') {
    err(
      `Plex could not be read (${observation.reason}). This is not "nothing playing".`,
    );
    return 1;
  }
  for (const line of renderTable(observation, titles)) out(line);
  return 0;
}

export function renderTable(
  observation: PlexObservation,
  titles: boolean,
): string[] {
  const header = [
    'PLAYER',
    'PRODUCT',
    'PLATFORM',
    'STATE',
    'USER_ID',
    'ATTRIBUTION',
    'PLACEMENT',
    'MACHINE_ID',
    titles ? 'USER' : null,
    titles ? 'MEDIA' : 'TYPE',
  ].filter((column): column is string => column !== null);
  const rows = observation.sessions.map((session) => [
    session.player.name || '-',
    session.player.product || '-',
    session.player.platform || '-',
    session.state,
    session.user.id || '-',
    session.attribution,
    session.placement.deviceKey === null
      ? session.placement.location
      : `${session.placement.location}:${session.placement.deviceKey}`,
    session.player.id || '-',
    ...(titles ? [session.user.name || '-'] : []),
    titles
      ? `${session.mediaType}: ${session.title ?? '-'}`
      : session.mediaType,
  ]);
  if (rows.length === 0) return ['No sessions are playing right now.'];
  const widths = header.map((column, index) =>
    Math.max(column.length, ...rows.map((row) => row[index]!.length)),
  );
  const format = (cells: string[]): string =>
    cells
      .map((cell, index) => cell.padEnd(widths[index]!))
      .join('  ')
      .trimEnd();
  return [format(header), ...rows.map(format)];
}
