import { describe, expect, it } from 'vitest';
import {
  checkpointDifferences,
  checkpointsEqual,
  generateWorkload,
  incompatibilities,
  runSimulation,
  trainingMix,
  type CheckpointState,
  type SimulationResult,
} from '../bench/lighting-sim/index.js';

/** Manually sets one lamp at half brightness and checkpoints the settled state. */
const runManual = (color: Record<string, unknown>) =>
  runSimulation(
    {
      name: 'color',
      seed: 1,
      steps: [
        {
          at: 600,
          kind: 'manual',
          entity: 'light.h6022',
          values: { state: 'on', brightness_pct: 50, ...color },
        },
        { at: 1_000, kind: 'checkpoint', episode: 0, label: 'manual' },
      ],
      endAt: 2_000,
      episodes: [],
    },
    { profile: 'brunocam-fitted' },
  );
/** One simulation after another, as they share the process. */
async function runEach(colors: Array<Record<string, unknown>>) {
  const results = [];
  for (const color of colors) results.push(await runManual(color));
  return results;
}
const warmWhite = { color_temp_kelvin: 2700 };
const pink = { rgb_color: [255, 60, 100] };

describe('lighting latency simulator', () => {
  it('replays a seeded workload through MQTT, the engine and mock HA', async () => {
    const options = {
      name: 'smoke',
      seed: 7,
      episodes: 3,
      mix: { entry_preview: 1 },
    };
    expect(generateWorkload(options)).toEqual(generateWorkload(options));
    const result = await runSimulation(generateWorkload(options), {
      profile: 'brunocam-fitted',
    });
    expect(result.totals.unhandledRejections).toBe(0);
    expect(result.events.some((event) => event.kind === 'prelight')).toBe(true);
    expect(result.events.some((event) => event.kind === 'empty')).toBe(true);
    const sent = result.events.filter(
      (event) => event.eventToFirstSentMs !== undefined,
    );
    expect(sent.length).toBeGreaterThan(0);
    for (const event of sent)
      expect(event.eventToFirstSentMs).toBeGreaterThanOrEqual(0);
    // Every episode ends with the room confirmed empty and lamps off.
    for (const checkpoint of result.checkpoints) {
      expect(checkpoint.presence).toBe('confirmed_empty');
      expect(checkpoint.lights['light.h6022']).toBe('off');
    }
  });

  it('records the actual light color and compares equal checkpoints as identical', async () => {
    const [kelvinFirst, kelvinSecond, rgbFirst, rgbSecond] = await runEach([
      warmWhite,
      warmWhite,
      pink,
      pink,
    ]);
    expect(kelvinFirst!.checkpoints[0]?.lights['light.h6022']).toBe(
      'on:128:color_temp:2700',
    );
    expect(rgbFirst!.checkpoints[0]?.lights['light.h6022']).toBe(
      'on:128:rgb:255,60,100',
    );
    expect(checkpointDifferences([kelvinFirst!], [kelvinSecond!])).toEqual([]);
    expect(checkpointDifferences([rgbFirst!], [rgbSecond!])).toEqual([]);
  });

  it('distinguishes checkpoints with identical brightness and mode but different colors', async () => {
    const [warm, cool, pinkRun, purple] = await runEach([
      warmWhite,
      { color_temp_kelvin: 4000 },
      pink,
      { rgb_color: [160, 35, 255] },
    ]);
    expect(checkpointDifferences([warm!], [cool!])).toHaveLength(1);
    expect(checkpointDifferences([pinkRun!], [purple!])).toHaveLength(1);
  });

  it('treats older checkpoints without color as color-unknown', () => {
    const oldKelvin: CheckpointState = {
      episode: 0,
      label: 'manual',
      lights: { 'light.h6022': 'on:128:color_temp' },
      presence: 'unknown',
      scene: null,
      overrides: [],
    };
    const newKelvin: CheckpointState = {
      ...oldKelvin,
      lights: { 'light.h6022': 'on:128:color_temp:2700' },
    };
    const oldRgb: CheckpointState = {
      ...oldKelvin,
      lights: { 'light.h6022': 'on:128:rgb' },
    };
    const newRgb: CheckpointState = {
      ...oldKelvin,
      lights: { 'light.h6022': 'on:128:rgb:255,60,100' },
    };
    // Old files without color must not differ from new files in either order.
    expect(checkpointsEqual(oldKelvin, newKelvin)).toBe(true);
    expect(checkpointsEqual(newKelvin, oldKelvin)).toBe(true);
    expect(checkpointsEqual(oldRgb, newRgb)).toBe(true);
    expect(checkpointsEqual(newRgb, oldRgb)).toBe(true);
    // Old vs new still differ when mode differs.
    expect(checkpointsEqual(oldKelvin, newRgb)).toBe(false);
    // Two new files with different Kelvin values do differ.
    expect(
      checkpointsEqual(newKelvin, {
        ...newKelvin,
        lights: { 'light.h6022': 'on:128:color_temp:4000' },
      }),
    ).toBe(false);
    // Two new files with identical RGB mode and brightness but different RGB values do differ.
    expect(
      checkpointsEqual(newRgb, {
        ...newRgb,
        lights: { 'light.h6022': 'on:128:rgb:160,35,255' },
      }),
    ).toBe(false);
    // Different brightness or power state still differ.
    expect(
      checkpointsEqual(newKelvin, {
        ...newKelvin,
        lights: { 'light.h6022': 'on:127:color_temp:2700' },
      }),
    ).toBe(false);
    expect(
      checkpointsEqual(newKelvin, {
        ...newKelvin,
        lights: { 'light.h6022': 'off' },
      }),
    ).toBe(false);
  });

  it('keeps the training and held-out mixes distinct', () => {
    const train = generateWorkload({
      name: 'train',
      seed: 1,
      episodes: 10,
      mix: trainingMix,
    });
    expect(train.steps.length).toBeGreaterThan(10);
    expect(
      train.steps.every(
        (step, index, steps) => index === 0 || steps[index - 1]!.at <= step.at,
      ),
    ).toBe(true);
  });

  describe('comparing result sets', () => {
    const checkpoint = (
      episode: number,
      brightness = 128,
    ): CheckpointState => ({
      episode,
      label: 'manual',
      lights: { 'light.h6022': `on:${brightness}:color_temp:2700` },
      presence: 'confirmed_empty',
      scene: null,
      overrides: [],
    });
    const run = (
      overrides: Partial<SimulationResult> = {},
      episodes = [0, 1],
    ): SimulationResult =>
      ({
        workload: 'train-1',
        seed: 7,
        profile: 'fast',
        cpuScale: 1,
        checkpoints: episodes.map((episode) => checkpoint(episode)),
        ...overrides,
      }) as SimulationResult;

    it('reports no problems and no differences for matching datasets', () => {
      expect(incompatibilities([run()], [run()])).toEqual([]);
      expect(checkpointDifferences([run()], [run()])).toEqual([]);
    });

    it.each([
      ['profile', { profile: 'slow' }],
      ['seed', { seed: 8 }],
      ['CPU scale', { cpuScale: 12 }],
    ])('rejects a run whose %s differs', (_name, change) => {
      const problems = incompatibilities([run()], [run(change)]);
      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain('missing from candidate');
      expect(problems[1]).toContain('missing from baseline');
      expect(() => checkpointDifferences([run()], [run(change)])).toThrow(
        /not comparable/,
      );
    });

    it('rejects missing and extra runs', () => {
      const other = run({ workload: 'test-1' });
      expect(incompatibilities([run(), other], [run()])).toEqual([
        expect.stringContaining('missing from candidate: test-1'),
      ]);
      expect(incompatibilities([run()], [run(), other])).toEqual([
        expect.stringContaining('missing from baseline: test-1'),
      ]);
      expect(() => checkpointDifferences([run()], [run(), other])).toThrow();
    });

    it('rejects missing and extra checkpoints', () => {
      expect(incompatibilities([run()], [run({}, [0])])).toEqual([
        expect.stringContaining('checkpoint missing from candidate'),
      ]);
      expect(incompatibilities([run({}, [0])], [run()])).toEqual([
        expect.stringContaining('checkpoint missing from baseline'),
      ]);
      expect(() => checkpointDifferences([run()], [run({}, [0])])).toThrow();
    });

    it('still reports real differences between comparable runs', () => {
      const changed = run();
      changed.checkpoints[1] = checkpoint(1, 200);
      const differences = checkpointDifferences([run()], [changed]);
      expect(differences).toHaveLength(1);
      expect(differences[0]?.episode).toBe(1);
    });
  });
});
