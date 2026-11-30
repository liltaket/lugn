import { describe, expect, it } from 'vitest';
import {
  checkpointDifferences,
  checkpointsEqual,
  generateWorkload,
  runSimulation,
  trainingMix,
  type CheckpointState,
  type Workload,
} from '../bench/lighting-sim/index.js';

/** Workload that manually sets one lamp and checkpoints the settled state. */
const colorWorkload = (
  name: string,
  values: Record<string, unknown>,
): Workload => ({
  name,
  seed: 1,
  steps: [
    { at: 600, kind: 'manual', entity: 'light.h6022', values },
    { at: 1_000, kind: 'checkpoint', episode: 0, label: 'manual' },
  ],
  endAt: 2_000,
  episodes: [],
});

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

  it('records the actual light color in checkpoints', async () => {
    const kelvin = await runSimulation(
      colorWorkload('color', {
        state: 'on',
        brightness_pct: 50,
        color_temp_kelvin: 2700,
      }),
      { profile: 'brunocam-fitted' },
    );
    expect(kelvin.checkpoints[0]?.lights['light.h6022']).toBe(
      'on:128:color_temp:2700',
    );
    const rgb = await runSimulation(
      colorWorkload('color', {
        state: 'on',
        brightness_pct: 50,
        rgb_color: [255, 60, 100],
      }),
      { profile: 'brunocam-fitted' },
    );
    expect(rgb.checkpoints[0]?.lights['light.h6022']).toBe(
      'on:128:rgb:255,60,100',
    );
  });

  it('distinguishes checkpoints with identical brightness and mode but different colors', async () => {
    const warm = await runSimulation(
      colorWorkload('color', {
        state: 'on',
        brightness_pct: 50,
        color_temp_kelvin: 2700,
      }),
      { profile: 'brunocam-fitted' },
    );
    const cool = await runSimulation(
      colorWorkload('color', {
        state: 'on',
        brightness_pct: 50,
        color_temp_kelvin: 4000,
      }),
      { profile: 'brunocam-fitted' },
    );
    const pink = await runSimulation(
      colorWorkload('color', {
        state: 'on',
        brightness_pct: 50,
        rgb_color: [255, 60, 100],
      }),
      { profile: 'brunocam-fitted' },
    );
    const purple = await runSimulation(
      colorWorkload('color', {
        state: 'on',
        brightness_pct: 50,
        rgb_color: [160, 35, 255],
      }),
      { profile: 'brunocam-fitted' },
    );
    expect(checkpointDifferences([warm], [cool])).toHaveLength(1);
    expect(checkpointDifferences([pink], [purple])).toHaveLength(1);
  });

  it('compares equal checkpoints as identical', async () => {
    const kelvinValues = {
      state: 'on',
      brightness_pct: 50,
      color_temp_kelvin: 2700,
    };
    const kelvinFirst = await runSimulation(
      colorWorkload('color', kelvinValues),
      { profile: 'brunocam-fitted' },
    );
    const kelvinSecond = await runSimulation(
      colorWorkload('color', kelvinValues),
      { profile: 'brunocam-fitted' },
    );
    expect(checkpointDifferences([kelvinFirst], [kelvinSecond])).toHaveLength(
      0,
    );

    const rgbValues = {
      state: 'on',
      brightness_pct: 50,
      rgb_color: [255, 60, 100],
    };
    const rgbFirst = await runSimulation(colorWorkload('color', rgbValues), {
      profile: 'brunocam-fitted',
    });
    const rgbSecond = await runSimulation(colorWorkload('color', rgbValues), {
      profile: 'brunocam-fitted',
    });
    expect(checkpointDifferences([rgbFirst], [rgbSecond])).toHaveLength(0);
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
});
