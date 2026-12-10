import { describe, expect, it } from 'vitest';
import {
  buildAcceptedHosts,
  canonicalHostHeader,
  originMatchesHost,
} from '../src/runtime/display-host.js';

/** What a request with this Host header and an Origin of the same authority is judged as. */
function accepts(
  options: Parameters<typeof buildAcceptedHosts>[0],
  host: string,
  origin?: string,
): boolean {
  const canonical = canonicalHostHeader(host);
  if (!canonical || !buildAcceptedHosts(options).has(canonical)) return false;
  return origin === undefined || originMatchesHost(origin, canonical);
}

describe('display Host authorities', () => {
  it.each([
    ['example.com', true],
    ['EXAMPLE.com', true],
    ['example.com:80', true],
    ['example.com:8080', false],
    ['example.com:443', false],
  ])('port 80 serves Host %s: %s', (host, expected) => {
    const options = { host: 'example.com', port: 80 };
    expect(accepts(options, host)).toBe(expected);
    expect(accepts(options, host, `http://${host.toLowerCase()}`)).toBe(
      expected,
    );
  });
  it('accepts the Origin browsers send for port 80, with or without the port', () => {
    const options = { host: '127.0.0.1', port: 80 };
    expect(accepts(options, '127.0.0.1', 'http://127.0.0.1')).toBe(true);
    expect(accepts(options, '127.0.0.1:80', 'http://127.0.0.1')).toBe(true);
    expect(accepts(options, '127.0.0.1', 'http://127.0.0.1:80')).toBe(true);
    expect(accepts(options, '127.0.0.1', 'http://127.0.0.1:81')).toBe(false);
    expect(accepts(options, '127.0.0.1', 'http://evil.test')).toBe(false);
    expect(accepts(options, '127.0.0.1', 'https://127.0.0.1')).toBe(false);
  });
  it.each([
    ['127.0.0.1:8080', true],
    ['127.0.0.1', false],
    ['127.0.0.1:80', false],
    ['127.0.0.1:8081', false],
  ])('nondefault port 8080 serves Host %s: %s', (host, expected) => {
    const options = { host: '127.0.0.1', port: 8080 };
    expect(accepts(options, host)).toBe(expected);
    expect(accepts(options, host, `http://${host}`)).toBe(expected);
  });
  it('keeps an explicit wrong port in an allowed host from being widened to the server port', () => {
    expect(
      [
        ...buildAcceptedHosts({
          host: '127.0.0.1',
          port: 8080,
          allowedHosts: ['lugn.local:80', 'lugn.local:9', 'other.local'],
        }),
      ].sort(),
    ).toEqual(['127.0.0.1:8080', 'other.local:8080']);
    expect([
      ...buildAcceptedHosts({
        host: '127.0.0.1',
        port: 80,
        allowedHosts: ['lugn.local:80', 'lugn.local'],
      }),
    ]).toEqual(['127.0.0.1:80', 'lugn.local:80']);
  });
  it('handles bracketed IPv6 for both the default and a custom port', () => {
    expect(accepts({ host: '[::1]', port: 80 }, '[::1]', 'http://[::1]')).toBe(
      true,
    );
    expect(accepts({ host: '[::1]', port: 80 }, '[::1]:80')).toBe(true);
    expect(accepts({ host: '[::1]', port: 80 }, '[::1]:81')).toBe(false);
    const custom = { host: '[::1]', port: 8080 };
    expect(accepts(custom, '[::1]:8080', 'http://[::1]:8080')).toBe(true);
    expect(accepts(custom, '[::1]')).toBe(false);
    expect(accepts(custom, '[0:0:0:0:0:0:0:1]:8080')).toBe(true);
  });
  it('only accepts allowed hosts on a wildcard bind', () => {
    for (const host of ['0.0.0.0', '::', '[::]']) {
      expect([...buildAcceptedHosts({ host, port: 80 })]).toEqual([]);
      expect([
        ...buildAcceptedHosts({
          host,
          port: 80,
          allowedHosts: ['lugn.local', '0.0.0.0', '[::]:80'],
        }),
      ]).toEqual(['lugn.local:80']);
      const lan = { host, port: 8080, allowedHosts: ['192.168.1.5'] };
      expect(accepts(lan, '192.168.1.5:8080', 'http://192.168.1.5:8080')).toBe(
        true,
      );
      expect(accepts(lan, '192.168.1.5')).toBe(false);
      expect(accepts(lan, '0.0.0.0:8080')).toBe(false);
    }
  });
  it.each([
    '',
    ' example.com',
    'example.com/',
    'user@example.com',
    'example.com?x=1',
    'exa mple.com',
  ])('rejects the malformed authority %j', (value) => {
    expect(canonicalHostHeader(value)).toBeUndefined();
  });
});
