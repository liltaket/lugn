import { describe, expect, it } from 'vitest';
import {
  blockersShowVideo,
  DynamicLightingConfigSchema,
  classifySituation,
  dayCurveDepth,
  msUntilDayCurveChange,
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

describe('time of day', () => {
  // The room's own shares: the front and one strip may go darker than the rest.
  const cozy = DynamicLightingConfigSchema.parse({
    targets: config.targets,
    dayCurve: {
      targets: { 'lighting.front': 0.2, 'lighting.strip_a': 0.2 },
    },
  });
  const plan = (over: Partial<DynamicInputs>, using = cozy) =>
    planDynamicLighting('adaptive', inputs(over), using);
  const at = (time: string) => Date.parse(`2026-12-01T${time}:00+01:00`);

  it.each([
    ['00:00', 1],
    ['03:00', 1],
    ['05:30', 1],
    ['06:15', 0.875],
    ['07:00', 0.75],
    ['08:00', 0.575],
    ['09:00', 0.4],
    ['11:00', 0],
    ['14:00', 0],
    ['17:00', 0],
    ['18:30', 0.125],
    ['20:00', 0.25],
    ['21:00', 0.45],
    ['22:00', 0.65],
    ['23:00', 0.825],
    ['23:59', 0.9971],
  ])('%s Stockholm has depth %s', (time, depth) => {
    expect(dayCurveDepth(at(time), cozy.dayCurve)).toBeCloseTo(depth, 3);
  });

  it('is much dimmer in the early morning than in the middle of the day', () => {
    const early = dayCurveDepth(at('06:30'), cozy.dayCurve);
    const noon = dayCurveDepth(at('13:00'), cozy.dayCurve);
    expect(early).toBeGreaterThan(0.8);
    expect(noon).toBe(0);
  });

  it('follows the wall clock in summer time and can be switched off', () => {
    const summer = Date.parse('2026-07-01T08:00:00+02:00');
    expect(dayCurveDepth(summer, cozy.dayCurve)).toBeCloseTo(0.575, 3);
    expect(dayCurveDepth(summer, { ...cozy.dayCurve, enabled: false })).toBe(0);
    expect(
      msUntilDayCurveChange(summer, { ...cozy.dayCurve, enabled: false }),
    ).toBeNull();
  });

  it.each([
    // Moving: every five minutes, and exactly at a point.
    ['08:00:00', 5 * 60_000],
    ['19:00:00', 5 * 60_000],
    ['10:58:30', 90_000],
    // Flat: not for more than a quarter of an hour, and exactly when it starts to move.
    ['13:00:00', 15 * 60_000],
    ['03:00:00', 15 * 60_000],
    ['16:58:30', 90_000],
  ])('%s Stockholm is looked at again in %i ms', (time, wait) => {
    expect(
      msUntilDayCurveChange(
        Date.parse(`2026-12-01T${time}+01:00`),
        cozy.dayCurve,
      ),
    ).toBe(wait);
  });

  it('is the usual look in the middle of the day', () => {
    expect(plan({ dayDepth: 0 }).targets).toEqual(plan({}).targets);
    expect(plan({ dayDepth: 0 }).evidence).not.toContain(
      'Time of day: dimmer and slightly warmer lamps',
    );
  });

  it('dims the desk at night, each lamp by its share, and warms whites only slightly', () => {
    const night = plan({ dayDepth: 1 });
    expect(night.targets).toMatchObject({
      'lighting.front': { brightness: 13, colorTemperature: 4000 - 350 },
      'lighting.strip_a': { brightness: 9, colorTemperature: 3650 },
      'lighting.strip_b': { brightness: 18, colorTemperature: 3650 },
      'lighting.desk': { brightness: 32, colorTemperature: 3650 },
      'lighting.ceiling': { brightness: 24, colorTemperature: 3650 },
      'lighting.under_bed': { brightness: 8, colorTemperature: 2250 },
      // The bias light behind the monitor keeps its own white.
      'lighting.monitor': { brightness: 14, colorTemperature: 6500 },
    });
    expect(night.evidence).toContain(
      'Time of day: dimmer and slightly warmer lamps',
    );
  });

  it('keeps working light clearly cooler than evening light at every hour', () => {
    const work = (dayDepth: number) =>
      plan({ dayDepth }).targets['lighting.desk'] as {
        colorTemperature: number;
      };
    const relax = (dayDepth: number) =>
      plan({ dayDepth, computer: computer({ locked: true }) }).targets[
        'lighting.front'
      ] as { colorTemperature: number };
    for (const depth of [0, 0.25, 0.5, 0.75, 1]) {
      expect(
        work(depth).colorTemperature - relax(depth).colorTemperature,
      ).toBeGreaterThanOrEqual(1000);
      // The whole day moves a white by well under 400 K.
      expect(4000 - work(depth).colorTemperature).toBeLessThan(400);
      expect(2700 - relax(depth).colorTemperature).toBeLessThan(250);
    }
  });

  it('is halfway at depth one half', () => {
    expect(plan({ dayDepth: 0.5 }).targets['lighting.desk']).toMatchObject({
      brightness: 56,
      colorTemperature: 3800,
    });
  });

  it('dims music colours without changing them, and leaves off lamps off', () => {
    const night = plan({
      dayDepth: 1,
      computer: computer({ locked: true }),
      musicPlaying: true,
      palette: [[200, 30, 30]],
    });
    expect(night.targets['lighting.strip_a']).toEqual({
      power: true,
      brightness: 11,
      rgb: [200, 30, 30],
    });
    expect(night.targets['lighting.desk']).toEqual({ power: false });
  });

  it('leaves films, the Musik scene and an unknown computer alone', () => {
    for (const over of [
      { computer: computer({ fullscreen: true, activity: 'video' }) },
      { computer: null },
    ])
      expect(plan({ ...over, dayDepth: 1 }).targets).toEqual(
        plan(over).targets,
      );
    const music: Partial<DynamicInputs> = {
      musicPlaying: true,
      palette: [[200, 30, 30]],
    };
    expect(
      planDynamicLighting('music', inputs({ ...music, dayDepth: 1 }), cozy),
    ).toEqual(planDynamicLighting('music', inputs(music), cozy));
  });

  it('never warms a white below 2200 K or leaves a lamp dark', () => {
    const lowest = DynamicLightingConfigSchema.parse({
      targets: { 'lighting.desk': 'decor' },
      dayCurve: { minBrightness: 0.05, warmMired: 100 },
    });
    const result = plan({ dayDepth: 1 }, lowest).targets['lighting.desk'];
    expect(result).toMatchObject({ brightness: 1, colorTemperature: 2200 });
  });

  describe('configuration', () => {
    const parse = (extra: Record<string, unknown>) =>
      DynamicLightingConfigSchema.safeParse({
        targets: config.targets,
        ...extra,
      });

    it('refuses a share for a lamp without a role', () => {
      expect(
        parse({ dayCurve: { targets: { 'lighting.other': 0.5 } } }).success,
      ).toBe(false);
      expect(
        parse({ morning: { targets: { 'lighting.other': 0.5 } } }).success,
      ).toBe(false);
    });

    it('refuses points out of order, repeated or past midnight', () => {
      for (const points of [
        [
          { at: '12:00', depth: 0 },
          { at: '06:00', depth: 1 },
        ],
        [
          { at: '06:00', depth: 0 },
          { at: '06:00', depth: 1 },
        ],
        [{ at: '06:00', depth: 0 }],
        [
          { at: '06:00', depth: 0 },
          { at: '24:00', depth: 1 },
        ],
        [
          { at: '06:00', depth: 0 },
          { at: '12:00', depth: 1.5 },
        ],
      ])
        expect(parse({ dayCurve: { points } }).success).toBe(false);
    });

    it('takes a curve of its own', () => {
      const flat = DynamicLightingConfigSchema.parse({
        targets: config.targets,
        dayCurve: {
          points: [
            { at: '08:00', depth: 0 },
            { at: '20:00', depth: 1 },
          ],
        },
      });
      expect(dayCurveDepth(at('08:00'), flat.dayCurve)).toBe(0);
      expect(dayCurveDepth(at('14:00'), flat.dayCurve)).toBeCloseTo(0.5);
      // Past the last point it runs back to the first one of tomorrow.
      expect(dayCurveDepth(at('02:00'), flat.dayCurve)).toBeCloseTo(0.5);
    });

    it('still reads the earlier morning setting', () => {
      const legacy = DynamicLightingConfigSchema.parse({
        targets: config.targets,
        morning: {
          from: '06:00',
          to: '11:00',
          brightness: 0.6,
          maxKelvin: 2700,
          targets: { 'lighting.front': 0.3 },
        },
      });
      expect(legacy.dayCurve.enabled).toBe(true);
      expect(legacy.dayCurve.targets).toEqual({ 'lighting.front': 0.3 });
      expect('morning' in legacy).toBe(false);
      const off = DynamicLightingConfigSchema.parse({
        targets: config.targets,
        morning: { enabled: false },
      });
      expect(dayCurveDepth(at('03:00'), off.dayCurve)).toBe(0);
      // The new setting wins over the old one for the same lamp.
      const both = DynamicLightingConfigSchema.parse({
        targets: config.targets,
        morning: { targets: { 'lighting.front': 0.3 } },
        dayCurve: { targets: { 'lighting.front': 0.5 } },
      });
      expect(both.dayCurve.targets).toEqual({ 'lighting.front': 0.5 });
    });
  });
});

describe('a Plex film', () => {
  const film = { evidence: 'Plex movie plays on living-room-tv' };

  it('is off by default in the configuration', () => {
    expect(config.plexFilm).toMatchObject({ enabled: false });
    expect(() =>
      DynamicLightingConfigSchema.parse({
        targets: { 'lighting.desk': 'desk' },
        plexFilm: { enabled: true, surprise: 1 },
      }),
    ).toThrow();
  });

  it.each([
    ['at the desk', working],
    [
      'with the computer idle for an hour',
      computer({ idle: true, idleForMs: 3_600_000 }),
    ],
    ['with the computer locked', computer({ locked: true })],
    ['with the computer in a window', computer({ activity: 'video' })],
  ])('is a cinema %s, with its reason', (_name, desk) => {
    expect(classifySituation(inputs({ computer: desk, film }), config)).toEqual(
      {
        situation: 'cinema',
        reason: 'plex_film',
        evidence: [film.evidence],
      },
    );
  });

  it('is a cinema without any computer, instead of unknown', () => {
    expect(
      classifySituation(inputs({ computer: null, film }), config),
    ).toMatchObject({
      situation: 'cinema',
      reason: 'plex_film',
    });
    expect(
      classifySituation(inputs({ computer: null }), config).situation,
    ).toBe('unknown');
  });

  it('keeps a full-screen film on the computer reported as it is', () => {
    expect(
      classifySituation(
        inputs({
          computer: computer({ activity: 'video', fullscreen: true }),
          film,
        }),
        config,
      ).reason,
    ).toBe('fullscreen_media');
  });

  it('never lights an empty room', () => {
    expect(
      planDynamicLighting(
        'adaptive',
        inputs({ roomOccupied: false, film }),
        config,
      ).situation,
    ).toBe('inactive');
  });
});
