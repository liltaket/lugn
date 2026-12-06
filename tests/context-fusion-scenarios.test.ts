import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ContextFusion } from '../src/core/context-fusion.js';
import { config, hold, MINUTE, type World } from './support/context-fusion.js';

type Scenario = {
  name: string;
  why?: string;
  world: World;
  profiles?: Record<string, unknown>;
  expect: {
    level: string;
    primary?: string | null;
    conflicts?: string[];
    activities?: Array<{ kind: string; deviceId: string }>;
  };
};

const file = JSON.parse(
  readFileSync(
    new URL('./fixtures/context-fusion/scenarios.json', import.meta.url),
    'utf8',
  ),
) as { scenarios: Scenario[] };

describe('context fusion scenarios (tests/fixtures/context-fusion)', () => {
  it('has at least fifteen named scenarios', () => {
    expect(file.scenarios.length).toBeGreaterThanOrEqual(15);
    expect(new Set(file.scenarios.map((s) => s.name)).size).toBe(
      file.scenarios.length,
    );
  });

  for (const scenario of file.scenarios) {
    it(scenario.name, () => {
      const base = config();
      const fusion = new ContextFusion(
        scenario.profiles
          ? config({
              devices: { ...base.devices, ...scenario.profiles },
            })
          : base,
      );
      const estimates = hold(fusion, scenario.world, 0, 3 * MINUTE);
      const last = estimates.at(-1)!;
      const want = scenario.expect;
      expect(last.inRoom.level).toBe(want.level);
      if (want.primary !== undefined)
        expect(last.primaryDeviceId).toBe(want.primary);
      if (want.conflicts)
        expect([...last.inRoom.conflicts].sort()).toEqual(
          [...want.conflicts].sort(),
        );
      for (const activity of want.activities ?? [])
        expect(last.activities).toContainEqual(
          expect.objectContaining(activity),
        );
    });
  }
});
