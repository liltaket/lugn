/**
 * Host authorities of the display server, canonicalized as `hostname:port`.
 * Plain HTTP is served, so a Host header or Origin without a port means 80.
 * `URL` drops that default port, which is why the explicit port is read from
 * the text and compared as a number instead of trusting `URL.host`.
 */
const DEFAULT_HTTP_PORT = 80;

export type DisplayHostOptions = {
  host: string;
  port: number;
  allowedHosts?: readonly string[];
};

/** Every authority the server answers to; wildcard binds only accept `allowedHosts`. */
export function buildAcceptedHosts(options: DisplayHostOptions): Set<string> {
  const accepted = new Set<string>();
  const configured = [
    ...(isWildcardHost(options.host) ? [] : [options.host]),
    ...(options.allowedHosts ?? []),
  ];
  for (const candidate of configured) {
    const normalized = canonicalAllowedHost(candidate, options.port);
    if (normalized) accepted.add(normalized);
  }
  return accepted;
}

/** A configured host without a port means the server's own; an explicit port must match it. */
function canonicalAllowedHost(value: string, port: number): string | undefined {
  const parsed = parseBareHost(value);
  if (!parsed || isWildcardHost(parsed.hostname)) return undefined;
  const explicit = explicitPort(value);
  if (explicit !== undefined && explicit !== port) return undefined;
  return `${parsed.hostname}:${port}`;
}

/** `host[:port]` of an incoming request, or undefined when it is not one. */
export function canonicalHostHeader(value: string): string | undefined {
  const parsed = parseBareHost(value);
  if (!parsed) return undefined;
  return `${parsed.hostname}:${explicitPort(value) ?? DEFAULT_HTTP_PORT}`;
}

/** True for a bare `http://host[:port]` origin that names `canonicalHost`. */
export function originMatchesHost(
  origin: string,
  canonicalHost: string,
): boolean {
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === 'http:' &&
      `${parsed.hostname}:${parsed.port || DEFAULT_HTTP_PORT}` ===
        canonicalHost &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

/** The port written after the host, if any; `URL` omits it when it is 80. */
function explicitPort(value: string): number | undefined {
  const digits = /^(?:\[[^\]]*\]|[^:]*):(\d+)$/.exec(value)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** `host[:port]` alone: no credentials, path, query or fragment. */
function parseBareHost(value: string): URL | undefined {
  try {
    if (
      value.length === 0 ||
      value.trim() !== value ||
      value.includes('/') ||
      value.includes('@')
    )
      return undefined;
    const parsed = new URL(`http://${value}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    )
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function isWildcardHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === '0.0.0.0' || normalized === '::' || normalized === '::0'
  );
}
