import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(
  new URL('../src/ui/computer-page.js', import.meta.url),
  'utf8',
);
const css = readFileSync(
  new URL('../src/ui/computer-page.css', import.meta.url),
  'utf8',
);

type Estimate = {
  inRoom: { level: string; conflicts: string[] };
  primaryDeviceId: string | null;
  devices: Record<string, { state: string; signals: string[] }>;
};
type Api = {
  contextLine(
    context: { mode: string; estimate: Estimate | null } | undefined,
    names?: Record<string, string>,
  ): string;
};

/** The page only draws when its root exists; without one just the helpers load. */
const { contextLine } = (() => {
  const context = createContext({
    document: { querySelector: () => null },
    location: { pathname: '/' },
    Intl,
    globalThis: undefined,
  });
  context['globalThis'] = context;
  runInContext(script, context);
  return context['lugnComputerContext'] as Api;
})();

const estimate = (over: Partial<Estimate> = {}): Estimate => ({
  inRoom: { level: 'present', conflicts: [] },
  primaryDeviceId: 'desktop',
  devices: {
    desktop: { state: 'active', signals: ['input', 'media_playing'] },
    laptop: { state: 'locked', signals: ['locked'] },
  },
  ...over,
});

describe('Datorer page: fused context line', () => {
  it('shows nothing when fusion is off or has produced nothing', () => {
    expect(contextLine(undefined)).toBe('');
    expect(contextLine({ mode: 'off', estimate: estimate() })).toBe('');
    expect(contextLine({ mode: 'shadow', estimate: null })).toBe('');
  });

  it('says in Swedish how likely someone is in the room, which computer drives, and what each shows', () => {
    expect(
      contextLine(
        { mode: 'active', estimate: estimate() },
        { desktop: 'Stationär' },
      ),
    ).toBe(
      'Närvaro: Närvarande · Styr: Stationär · Stationär: tangentbord/mus, spelar media · Laptop: låst',
    );
  });

  it('says it would drive, not that it does, in shadow mode', () => {
    expect(contextLine({ mode: 'shadow', estimate: estimate() })).toContain(
      'Skulle styra: Desktop',
    );
  });

  it('names a conflict between sensor and computer', () => {
    const line = contextLine({
      mode: 'shadow',
      estimate: estimate({
        inRoom: {
          level: 'unknown',
          conflicts: ['sensor_empty_computer_active'],
        },
        primaryDeviceId: null,
      }),
    });
    expect(
      line.startsWith('Närvaro: Oklart (sensorn och datorn är oense)'),
    ).toBe(true);
    expect(line).not.toContain('Styr');
  });

  it('skips a computer that sends nothing and falls back to its state when it has no signal', () => {
    const line = contextLine({
      mode: 'active',
      estimate: estimate({
        devices: {
          desktop: { state: 'idle', signals: [] },
          laptop: { state: 'unavailable', signals: [] },
        },
      }),
    });
    expect(line).toContain('Desktop: vilar');
    expect(line).not.toContain('Laptop');
  });

  it('is one line that cannot grow into the cards: single row, clipped, between the heading and the readings', () => {
    const rule = /\.cp-context \{[^}]*\}/.exec(css)![0];
    expect(rule).toMatch(/white-space: nowrap/);
    expect(rule).toMatch(/text-overflow: ellipsis/);
    expect(rule).toMatch(/overflow: hidden/);
    // The heading is at top 84 with a 42 px line (ends at 126); the readings
    // begin at 144. 126 + 18 = 144: the line fits exactly between them.
    const top = Number(/top: (\d+)px/.exec(rule)![1]);
    const height = Number(/height: (\d+)px/.exec(rule)![1]);
    expect(top).toBeGreaterThanOrEqual(84 + 42);
    expect(top + height).toBeLessThanOrEqual(144);
  });
});
