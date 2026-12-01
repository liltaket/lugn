import { describe, expect, it } from 'vitest';
import {
  blockersShowVideo,
  DynamicLightingConfigSchema,
  classifySituation,
  morningStrength,
  msUntilMorningChange,
  planDynamicLighting,
  sameDynamicValues,
  steamAppIdFromResourceClass,
  type DynamicComputerInput,
  type DynamicInputs,
} from '../src/core/dynamic-lighting.js';

const config = DynamicLightingConfigSchema.parse({
  targets: {
    'lighting.ceiling': 'main',
    'lighting.desk': 'desk',
    'lighting.strip_a': 'accent',
    'lighting.strip_b': 'accent',
    'lighting.monitor': 'backlight',
    'lighting.front': 'front',
    'lighting.under_bed': 'decor',
  },
});
const working: DynamicComputerInput = {
  locked: false,
  idle: false,
  fullscreen: false,
  activity: 'desktop',
  idleForMs: null,
};
const inputs = (over: Partial<DynamicInputs> = {}): DynamicInputs => ({
  roomOccupied: true,
  computer: working,
  palette: [],
  musicPlaying: false,
  ...over,
});
const computer = (over: Partial<DynamicComputerInput>) => ({
  ...working,
  ...over,
});

describe('situation', () => {
  it.each([
    [
      'full-screen video',
      { fullscreen: true, activity: 'video' as const },
      'cinema',
    ],
    [
      'full-screen game',
      { fullscreen: true, activity: 'gaming' as const },
      'cinema',
    ],
    ['full-screen but only desktop', { fullscreen: true }, 'desk'],
    [
      'video in a window, no input for an hour',
      { activity: 'video' as const, idle: true, idleForMs: 3_600_000 },
      'desk',
    ],
    ['active use', {}, 'desk'],
    ['idle for less than the limit', { idle: true, idleForMs: 60_000 }, 'desk'],
    ['idle past the limit', { idle: true, idleForMs: 300_000 }, 'lounge'],
    ['locked', { locked: true }, 'lounge'],
    [
      'locked behind a full-screen video',
      { locked: true, fullscreen: true, activity: 'video' as const },
      'lounge',
    ],
    ['nothing reported', { idle: null, locked: null }, 'unknown'],
  ])('%s -> %s', (_name, over, expected) => {
    expect(
      classifySituation(inputs({ computer: computer(over) }), config).situation,
    ).toBe(expected);
  });

  it('is unknown without a trusted computer', () => {
    expect(classifySituation(inputs({ computer: null }), config)).toMatchObject(
      {
        situation: 'unknown',
        reason: 'computer_unavailable',
      },
    );
  });
});

describe('adaptive plan', () => {
  const adaptive = (over: Partial<DynamicInputs>) =>
    planDynamicLighting('adaptive', inputs(over), config);

  it('dims everything but a low bias light in cinema', () => {
    const plan = adaptive({
      computer: computer({ fullscreen: true, activity: 'video' }),
    });
    expect(plan.situation).toBe('cinema');
    expect(plan.targets['lighting.ceiling']).toEqual({ power: false });
    expect(plan.targets['lighting.desk']).toEqual({ power: false });
    expect(plan.targets['lighting.strip_a']).toMatchObject({
      power: true,
      brightness: config.cinemaBrightness,
    });
    expect(plan.targets['lighting.monitor']).toMatchObject({ power: true });
  });

  it('keeps the front light on except for a film, and decoration white-only', () => {
    const watching = adaptive({
      computer: computer({ fullscreen: true, activity: 'video' }),
    });
    expect(watching.targets['lighting.front']).toEqual({ power: false });
    const working = adaptive({ palette: [[255, 0, 0]], musicPlaying: true });
    expect(working.targets['lighting.front']).toMatchObject({ power: true });
    const lounge = adaptive({
      computer: computer({ locked: true }),
      palette: [[255, 0, 0]],
      musicPlaying: true,
    });
    expect(lounge.targets['lighting.front']).toMatchObject({ power: true });
    for (const plan of [watching, working, lounge])
      expect(plan.targets['lighting.under_bed']).toMatchObject({
        power: true,
        colorTemperature: expect.any(Number),
      });
    expect(
      (lounge.targets['lighting.under_bed'] as { rgb?: unknown }).rgb,
    ).toBeUndefined();
  });

  it('lights the desk for work and keeps colour subdued', () => {
    const plan = adaptive({
      palette: [[255, 0, 0]],
      musicPlaying: true,
    });
    expect(plan.situation).toBe('desk');
    expect(plan.targets['lighting.desk']).toMatchObject({
      power: true,
      colorTemperature: 4000,
    });
    expect(
      (plan.targets['lighting.strip_a'] as { brightness: number }).brightness,
    ).toBeLessThanOrEqual(35);
  });

  it('relaxes in the lounge: whites off, accents warm or coloured', () => {
    const plan = adaptive({ computer: computer({ locked: true }) });
    expect(plan.situation).toBe('lounge');
    expect(plan.targets['lighting.ceiling']).toEqual({ power: false });
    expect(plan.targets['lighting.strip_a']).toMatchObject({
      power: true,
      colorTemperature: 2700,
    });
    const coloured = adaptive({
      computer: computer({ locked: true }),
      palette: [[0, 255, 0]],
      musicPlaying: true,
    });
    expect(coloured.targets['lighting.strip_a']).toMatchObject({
      rgb: [0, 255, 0],
    });
  });

  it('releases every lamp when the computer cannot be trusted or the room is empty', () => {
    for (const plan of [
      adaptive({ computer: null }),
      adaptive({ roomOccupied: false }),
    ])
      expect(Object.values(plan.targets).every((t) => t === 'release')).toBe(
        true,
      );
    expect(adaptive({ roomOccupied: false }).situation).toBe('inactive');
  });
});

describe('music plan', () => {
  const music = (over: Partial<DynamicInputs>) =>
    planDynamicLighting('music', inputs(over), config);

  it('colours only the accent lamps and leaves other lamps alone', () => {
    const plan = music({
      musicPlaying: true,
      palette: [
        [255, 0, 0],
        [255, 60, 0],
      ],
    });
    expect(plan.targets['lighting.strip_a']).toMatchObject({
      rgb: [255, 0, 0],
    });
    expect(plan.targets['lighting.strip_b']).toMatchObject({
      rgb: [255, 60, 0],
    });
    expect(plan.targets['lighting.ceiling']).toBeUndefined();
    expect(plan.targets['lighting.desk']).toBeUndefined();
  });

  it('gives every accent lamp the same colour for a single-colour cover', () => {
    const plan = music({ musicPlaying: true, palette: [[255, 0, 0]] });
    expect(plan.targets['lighting.strip_a']).toMatchObject({
      rgb: [255, 0, 0],
    });
    expect(plan.targets['lighting.strip_b']).toMatchObject({
      rgb: [255, 0, 0],
    });
  });

  it('drops a distant second colour but keeps a related shade', () => {
    const far = music({
      musicPlaying: true,
      palette: [
        [255, 0, 0],
        [0, 0, 255],
      ],
    });
    expect(far.targets['lighting.strip_b']).toMatchObject({ rgb: [255, 0, 0] });
    const near = music({
      musicPlaying: true,
      palette: [
        [255, 0, 0],
        [255, 60, 0],
      ],
    });
    expect(near.targets['lighting.strip_b']).toMatchObject({
      rgb: [255, 60, 0],
    });
  });

  it('returns to the scene when nothing plays or the cover has no colours', () => {
    for (const plan of [
      music({ musicPlaying: false }),
      music({ musicPlaying: true, palette: [] }),
    ])
      expect(Object.values(plan.targets).every((t) => t === 'release')).toBe(
        true,
      );
  });

  it('does not depend on a computer at all', () => {
    expect(
      music({ computer: null, musicPlaying: true, palette: [[9, 200, 9]] })
        .situation,
    ).toBe('music');
  });
});

describe('config and comparison', () => {
  it('requires at least one role and rejects unknown keys', () => {
    expect(() => DynamicLightingConfigSchema.parse({ targets: {} })).toThrow();
    expect(() =>
      DynamicLightingConfigSchema.parse({
        targets: { 'lighting.a': 'accent' },
        surprise: 1,
      }),
    ).toThrow();
  });

  it('treats near-identical settings as unchanged', () => {
    expect(
      sameDynamicValues(
        { power: true, brightness: 50, rgb: [100, 100, 100] },
        { power: true, brightness: 51, rgb: [104, 98, 100] },
      ),
    ).toBe(true);
    expect(
      sameDynamicValues(
        { power: true, brightness: 50, rgb: [100, 100, 100] },
        { power: true, brightness: 50, rgb: [200, 100, 100] },
      ),
    ).toBe(false);
    expect(sameDynamicValues(undefined, { power: false })).toBe(false);
  });
});

describe('video from idle blockers', () => {
  it('sees a playing video but not audio, and honours the ignore list', () => {
    expect(
      blockersShowVideo([{ app: 'firefox', reason: 'Playing video' }]),
    ).toBe(true);
    expect(
      blockersShowVideo([{ app: 'firefox', reason: 'Playing audio' }]),
    ).toBe(false);
    expect(
      blockersShowVideo([{ app: 'Zen', reason: 'Playing video' }], ['zen']),
    ).toBe(false);
    expect(blockersShowVideo(null)).toBe(false);
  });

  it('dims music colours to the cinema level during full-screen video', () => {
    const plan = planDynamicLighting(
      'music',
      inputs({
        musicPlaying: true,
        palette: [[255, 0, 0]],
        computer: computer({ fullscreen: true, activity: 'video' }),
      }),
      config,
    );
    expect(plan.reason).toBe('artwork_colours_dimmed');
    for (const target of Object.values(plan.targets))
      expect(target).toMatchObject({ brightness: config.cinemaBrightness });
  });
});

describe('game cover', () => {
  const game = (over: Partial<DynamicInputs> = {}) =>
    planDynamicLighting(
      'adaptive',
      inputs({
        computer: computer({ fullscreen: true, activity: 'gaming' }),
        palette: [[200, 30, 30]],
        gameCover: true,
        ...over,
      }),
      config,
    );

  it('keeps the cinema room and dims the cover colours on the accent lamps', () => {
    const plan = game();
    expect(plan.situation).toBe('cinema');
    expect(plan.targets['lighting.ceiling']).toEqual({ power: false });
    expect(plan.targets['lighting.desk']).toEqual({ power: false });
    for (const lamp of ['lighting.strip_a', 'lighting.strip_b'])
      expect(plan.targets[lamp]).toEqual({
        power: true,
        brightness: config.cinemaBrightness,
        rgb: [200, 30, 30],
      });
    expect(plan.evidence).toContain(
      'Accent lamps carry the colours of the game cover',
    );
    // White-only decoration never takes a colour.
    expect(plan.targets['lighting.under_bed']).not.toHaveProperty('rgb');
  });

  it('falls back to dim warm white while the cover is unknown', () => {
    const plan = game({ palette: [], gameCover: false });
    expect(plan.targets['lighting.strip_a']).toEqual({
      power: true,
      brightness: config.cinemaBrightness,
      colorTemperature: 2200,
    });
  });

  it('does not colour the Musik scene', () => {
    const plan = planDynamicLighting(
      'music',
      inputs({ palette: [[200, 30, 30]], gameCover: true }),
      config,
    );
    expect(plan.reason).toBe('nothing_to_follow');
  });

  it('reads the Steam app id from the window class', () => {
    expect(steamAppIdFromResourceClass('steam_app_620')).toBe('620');
    expect(steamAppIdFromResourceClass('steam_app_0')).toBeNull();
    expect(steamAppIdFromResourceClass('steam_app_12/../x')).toBeNull();
    expect(steamAppIdFromResourceClass('steam')).toBeNull();
    expect(steamAppIdFromResourceClass(null)).toBeNull();
  });
});

describe('mornings', () => {
  // The room's own shares: the table lamp and the desk spot softer than the rest.
  const cozy = DynamicLightingConfigSchema.parse({
    targets: config.targets,
    morning: {
      targets: { 'lighting.front': 0.3, 'lighting.strip_a': 0.3 },
    },
  });
  const plan = (over: Partial<DynamicInputs>) =>
    planDynamicLighting('adaptive', inputs(over), cozy);

  it.each([
    ['05:59', 0],
    ['06:00', 1],
    ['10:00', 1],
    ['10:30', 0.5],
    ['11:00', 0],
    ['20:00', 0],
  ])('%s Stockholm has strength %s', (time, strength) => {
    expect(
      morningStrength(Date.parse(`2026-12-01T${time}:00+01:00`), cozy.morning),
    ).toBeCloseTo(strength);
  });

  it.each([
    ['05:55:30', 4.5 * 60_000],
    ['06:00:00', 15 * 60_000],
    ['09:59:00', 60_000],
    ['10:20:15', 45_000],
    ['11:00:00', 15 * 60_000],
  ])('%s Stockholm is looked at again in %i ms', (time, wait) => {
    expect(
      msUntilMorningChange(
        Date.parse(`2026-12-01T${time}+01:00`),
        cozy.morning,
      ),
    ).toBe(wait);
  });

  it('follows the wall clock in summer time and can be switched off', () => {
    const at = Date.parse('2026-07-01T08:00:00+02:00');
    expect(morningStrength(at, cozy.morning)).toBe(1);
    expect(morningStrength(at, { ...cozy.morning, enabled: false })).toBe(0);
  });

  it('dims and warms the desk, each lamp by its share', () => {
    const morning = plan({ morning: 1 });
    expect(morning.targets).toMatchObject({
      'lighting.front': { brightness: 20, colorTemperature: 2700 },
      'lighting.strip_a': { brightness: 14, colorTemperature: 2700 },
      'lighting.strip_b': { brightness: 27, colorTemperature: 2700 },
      'lighting.desk': { brightness: 48, colorTemperature: 2700 },
      // Already warm whites keep their own colour; the bias light stays white.
      'lighting.under_bed': { brightness: 12, colorTemperature: 2400 },
      'lighting.monitor': { brightness: 21, colorTemperature: 6500 },
    });
    expect(morning.evidence).toContain('Morning: dimmer and warmer lamps');
  });

  it('is halfway back in the middle of the fade', () => {
    expect(plan({ morning: 0.5 }).targets['lighting.desk']).toMatchObject({
      brightness: 64,
      colorTemperature: 3400,
    });
  });

  it('dims music colours without changing them, and leaves off lamps off', () => {
    const morning = plan({
      morning: 1,
      computer: computer({ locked: true }),
      musicPlaying: true,
      palette: [[200, 30, 30]],
    });
    expect(morning.targets['lighting.strip_a']).toEqual({
      power: true,
      brightness: 17,
      rgb: [200, 30, 30],
    });
    expect(morning.targets['lighting.desk']).toEqual({ power: false });
  });

  it('leaves films, the Musik scene and an unknown computer alone', () => {
    for (const over of [
      { computer: computer({ fullscreen: true, activity: 'video' }) },
      { computer: null },
    ])
      expect(plan({ ...over, morning: 1 }).targets).toEqual(plan(over).targets);
    const music: Partial<DynamicInputs> = {
      musicPlaying: true,
      palette: [[200, 30, 30]],
    };
    expect(
      planDynamicLighting('music', inputs({ ...music, morning: 1 }), cozy),
    ).toEqual(planDynamicLighting('music', inputs(music), cozy));
  });

  it('refuses a share for a lamp without a role, and a window past midnight', () => {
    for (const morning of [
      { targets: { 'lighting.other': 0.5 } },
      { from: '22:00', to: '06:00' },
    ])
      expect(
        DynamicLightingConfigSchema.safeParse({
          targets: config.targets,
          morning,
        }).success,
      ).toBe(false);
  });

  it('honors a morning Kelvin maximum between rounding steps', () => {
    const custom = DynamicLightingConfigSchema.parse({
      targets: { 'lighting.desk': 'desk' },
      morning: { maxKelvin: 2750 },
    });
    const result = planDynamicLighting(
      'adaptive',
      inputs({ morning: 1 }),
      custom,
    );
    expect(result.targets['lighting.desk']).toMatchObject({
      colorTemperature: 2750,
    });
  });
});
