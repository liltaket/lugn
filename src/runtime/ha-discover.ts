import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REQUEST_TIMEOUT_MS = 10_000;
const ENTITY_ID_SHAPE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const CANDIDATE_DOMAINS = [
  'button',
  'light',
  'switch',
  'media_player',
] as const;
const INVALID_STATE_LIST = 'Home Assistant returned an invalid state list.';

export type HomeAssistantCandidates = {
  button: string[];
  light: string[];
  switch: string[];
  media_player: Array<{ entity_id: string; source_list: string[] }>;
};

export type HomeAssistantLightChoice = {
  entity_id: string;
  friendly_name?: string;
};

type StateRecord = {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
};

export class HaDiscoverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HaDiscoverError';
  }
}

/** Fetches Home Assistant states and returns only candidate IDs and media sources. */
export async function discoverHomeAssistant(
  baseUrl: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<HomeAssistantCandidates> {
  return parseCandidates(
    await fetchHomeAssistantStateList(baseUrl, token, fetcher),
  );
}

/** Reads the same state list as general discovery, returning safe labels for an interactive light picker. */
export async function discoverHomeAssistantLightChoices(
  baseUrl: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<HomeAssistantLightChoice[]> {
  const payload = await fetchHomeAssistantStateList(baseUrl, token, fetcher);
  const candidates = parseCandidates(payload);
  // parseCandidates accepted every record.
  const friendlyNames = lightFriendlyNames(payload as StateRecord[]);
  return candidates.light.map((entityId) => {
    const friendlyName = friendlyNames.get(entityId);
    return friendlyName
      ? { entity_id: entityId, friendly_name: friendlyName }
      : { entity_id: entityId };
  });
}

async function fetchHomeAssistantStateList(
  baseUrl: string,
  token: string,
  fetcher: typeof fetch,
): Promise<unknown> {
  const endpoint = buildStatesUrl(baseUrl);
  if (!token.trim() || /[\r\n]/.test(token)) {
    throw new HaDiscoverError('A valid Home Assistant token is required.');
  }

  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new HaDiscoverError(
      'Home Assistant could not be reached or the request timed out.',
    );
  }

  if (!response.ok) {
    throw new HaDiscoverError(
      `Home Assistant returned HTTP ${response.status}. Check the URL and token.`,
    );
  }

  try {
    return (await response.json()) as unknown;
  } catch {
    throw new HaDiscoverError(INVALID_STATE_LIST);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isStateRecord(item: unknown): item is StateRecord {
  return (
    isRecord(item) &&
    typeof item['entity_id'] === 'string' &&
    ENTITY_ID_SHAPE.test(item['entity_id']) &&
    typeof item['state'] === 'string' &&
    isRecord(item['attributes'])
  );
}

export function parseCandidates(payload: unknown): HomeAssistantCandidates {
  if (!Array.isArray(payload)) throw new HaDiscoverError(INVALID_STATE_LIST);

  const candidates: HomeAssistantCandidates = {
    button: [],
    light: [],
    switch: [],
    media_player: [],
  };

  for (const item of payload) {
    if (!isStateRecord(item)) throw new HaDiscoverError(INVALID_STATE_LIST);
    const entityId = item.entity_id;
    // The shape allows a single dot, so the domain is all before it.
    const domain = CANDIDATE_DOMAINS.find(
      (candidate) => candidate === entityId.slice(0, entityId.indexOf('.')),
    );
    if (domain === undefined) continue;
    if (domain !== 'media_player') {
      candidates[domain].push(entityId);
      continue;
    }
    const sourceList = item.attributes['source_list'];
    if (
      sourceList !== undefined &&
      (!Array.isArray(sourceList) ||
        sourceList.some((source) => typeof source !== 'string'))
    )
      throw new HaDiscoverError(INVALID_STATE_LIST);
    candidates.media_player.push({
      entity_id: entityId,
      source_list: sourceList === undefined ? [] : [...sourceList],
    });
  }

  candidates.button.sort();
  candidates.light.sort();
  candidates.switch.sort();
  candidates.media_player.sort((left, right) =>
    left.entity_id.localeCompare(right.entity_id),
  );
  return candidates;
}

function lightFriendlyNames(states: StateRecord[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const { entity_id: entityId, attributes } of states) {
    const friendlyName = attributes['friendly_name'];
    if (!entityId.startsWith('light.') || typeof friendlyName !== 'string')
      continue;
    const safeName = [...friendlyName.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()]
      .slice(0, 80)
      .join('');
    if (safeName) names.set(entityId, safeName);
  }
  return names;
}

/** An absolute URL of one of `protocols`, without credentials, query or fragment. */
export function isPlainUrl(
  value: string,
  protocols: readonly string[],
): boolean {
  try {
    const url = new URL(value);
    return (
      protocols.includes(url.protocol) &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !value.includes('?') &&
      !value.includes('#')
    );
  } catch {
    return false;
  }
}

function buildStatesUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HaDiscoverError('A valid Home Assistant URL is required.');
  }
  if (!isPlainUrl(baseUrl, ['http:', 'https:']))
    throw new HaDiscoverError(
      'Home Assistant URL must use HTTP or HTTPS and contain no credentials, query, or fragment.',
    );

  const pathPrefix = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathPrefix}/api/states`;
}

function parseOptions(
  args: string[],
  environment: NodeJS.ProcessEnv,
): { help: true } | { help: false; url?: string } {
  if (args.length === 1 && args[0] === '--help') return { help: true };

  let url: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag !== '--url') {
      throw new HaDiscoverError('Use --help to see supported options.');
    }
    const value = args[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      throw new HaDiscoverError(`A value is required after ${flag}.`);
    }
    if (url !== undefined)
      throw new HaDiscoverError('Specify --url only once.');
    url = value;
    index += 1;
  }

  const selectedUrl = url ?? environment['HOME_ASSISTANT_URL'];
  return {
    help: false,
    ...(selectedUrl === undefined ? {} : { url: selectedUrl }),
  };
}

const HELP_TEXT = [
  'Usage: npm run ha:discover -- [--url <home-assistant-url>]',
  '',
  'Reads Home Assistant entity IDs using GET /api/states.',
  'HOME_ASSISTANT_URL and HOME_ASSISTANT_TOKEN provide the URL and token.',
  'The URL may be overridden with --url. Keep the token in the environment.',
  'Output includes candidate button, light, switch, and media_player IDs; media players include source_list.',
].join('\n');

export function isDirectExecution(
  executablePath: string | undefined,
  moduleUrl: string,
): boolean {
  if (!executablePath) return false;
  try {
    return (
      realpathSync(executablePath) === realpathSync(fileURLToPath(moduleUrl))
    );
  } catch {
    return false;
  }
}

export async function runHaDiscoverCli(
  args: string[],
  environment: NodeJS.ProcessEnv,
  fetcher: typeof fetch,
  writeOutput: (value: string) => void,
  writeError: (value: string) => void,
): Promise<number> {
  let options: ReturnType<typeof parseOptions>;
  try {
    options = parseOptions(args, environment);
  } catch (error) {
    writeError(
      error instanceof HaDiscoverError
        ? error.message
        : 'Home Assistant discovery arguments are invalid.',
    );
    return 2;
  }

  if (options.help) {
    writeOutput(HELP_TEXT);
    return 0;
  }
  if (!options.url) {
    writeError('Set HOME_ASSISTANT_URL or pass --url.');
    return 2;
  }
  const token = environment['HOME_ASSISTANT_TOKEN'];
  if (!token) {
    writeError('Set HOME_ASSISTANT_TOKEN in the environment.');
    return 2;
  }

  try {
    const result = await discoverHomeAssistant(options.url, token, fetcher);
    writeOutput(JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    writeError(
      error instanceof HaDiscoverError
        ? error.message
        : 'Home Assistant discovery failed. Check the URL, token, and connection.',
    );
    return 1;
  }
}

async function main(): Promise<void> {
  const exitCode = await runHaDiscoverCli(
    process.argv.slice(2),
    process.env,
    fetch,
    (value) => console.log(value),
    (value) => console.error(`[lugn] ${value}`),
  );
  process.exitCode = exitCode;
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  void main();
}
