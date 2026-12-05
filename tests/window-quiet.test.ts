import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { SimulatedSwitchAdapter } from '../src/adapters/simulated-switch.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { HomeAssistantSunAdapter } from '../src/adapters/home-assistant-sun.js';
import { FakeClock } from '../src/core/clock.js';
import {
  WindowLightingSchema,
  windowQuietAt,
  type WindowLighting,
} from '../src/core/window-lighting.js';
import { validateRuntimeFileConfig } from '../src/runtime/config.js';

const window = 'lighting.window';
const candles = 'switch.window_candles';
const base = {
  target: window,
  presenceMode: 'always',
  brightness: 40,
  maxSunElevation: 6,
  quiet: { from: '23:00' },
} satisfies Partial<WindowLighting>;
const settings = WindowLightingSchema.parse(base);

/** Stockholm wall clock on 1 December 2026 (UTC+1). */
const at = (time: string, day = 1) =>
  Date.parse(`2026-12-${String(day).padStart(2, '0')}T${time}:00+01:00`);

describe('quiet hours of the window light', () => {
  const quiet = (
    time: string,
    sun: { elevation: number; rising: boolean | undefined },
    over: Partial<WindowLighting> = {},
  ) => windowQuietAt({ ...settings, ...over }, at(time), sun);

  it('is dark from the set time until the sun rises past the resume elevation', () => {
    const evening = { elevation: -20, rising: false };
    expect(quiet('22:59', evening)).toBe(false);
    expect(quiet('23:00', evening)).toBe(true);
    expect(quiet('03:00', { elevation: -30, rising: false })).toBe(true);
    // Rising but still too low, then past -8 (the default).
    expect(quiet('06:30', { elevation: -9, rising: true })).toBe(true);
    expect(quiet('07:10', { elevation: -8, rising: true })).toBe(false);
    expect(quiet('08:00', { elevation: 3, rising: true })).toBe(false);
  });

  it('never ends in the evening, when the sun is high but setting', () => {
    expect(quiet('23:30', { elevation: 5, rising: false })).toBe(true);
    // A direction that is not known yet waits for it.
    expect(quiet('06:30', { elevation: 2, rising: undefined })).toBe(true);
  });

  it('works for a start after midnight', () => {
    const late = { quiet: { from: '00:30' } };
    expect(quiet('23:50', { elevation: -20, rising: false }, late)).toBe(false);
    expect(quiet('00:29', { elevation: -20, rising: false }, late)).toBe(false);
    expect(quiet('00:30', { elevation: -20, rising: false }, late)).toBe(true);
    expect(quiet('06:00', { elevation: -20, rising: false }, late)).toBe(true);
    expect(quiet('07:30', { elevation: -3, rising: true }, late)).toBe(false);
  });

  it('honors its own resume elevation and ends at noon at the latest', () => {
    const own = { quiet: { from: '23:00', resumeElevation: 0 } };
    expect(quiet('08:00', { elevation: -1, rising: true }, own)).toBe(true);
    expect(quiet('08:30', { elevation: 0, rising: true }, own)).toBe(false);
    expect(quiet('12:00', { elevation: -40, rising: true }, own)).toBe(false);
  });

  it('does nothing without quiet hours', () => {
    expect(
      quiet('01:00', { elevation: -20, rising: false }, { quiet: undefined }),
    ).toBe(false);
  });

  it('lowers the default resume elevation to a darker maxSunElevation', () => {
    const dim = { maxSunElevation: -12 };
    expect(quiet('07:00', { elevation: -12, rising: true }, dim)).toBe(false);
  });
});

describe('quiet hours configuration', () => {
  it('rejects a bad time and a resume elevation above the daylight limit', () => {
    for (const quiet of [
      { from: '24:00' },
      { from: '9:00' },
      { from: '23:00', resumeElevation: 8 },
      { from: '23:00', stray: true },
    ])
      expect(WindowLightingSchema.safeParse({ ...base, quiet }).success).toBe(
        false,
      );
  });

  it('is validated as part of the runtime configuration', () => {
    const example = JSON.parse(
      readFileSync('config.example.json', 'utf8'),
    ) as Record<string, unknown>;
    const config = (quiet: Record<string, unknown>) => ({
      ...example,
      windowLighting: { target: 'lighting.desk', quiet },
    });
    expect(() => validateRuntimeFileConfig(config({ from: '25:00' }))).toThrow(
      /windowLighting\.quiet\.from/,
    );
    expect(() =>
      validateRuntimeFileConfig(config({ from: '23:30' })),
    ).not.toThrow();
  });
});

describe('the sun entity', () => {
  it('passes on the direction of the sun when Home Assistant gives it', () => {
    const seen: Array<[number, boolean | undefined]> = [];
    const adapter = new HomeAssistantSunAdapter((elevation, rising) =>
      seen.push([elevation, rising]),
    );
    const state = (attributes: Record<string, unknown>) => ({
      entity_id: 'sun.sun',
      state: 'below_horizon',
      attributes,
    });
    adapter.acceptState(state({ elevation: -9.5, rising: true }));
    adapter.acceptState(state({ elevation: -9.4, rising: 'yes' }));
    adapter.acceptState(state({ elevation: -9.3 }));
    expect(seen).toEqual([
      [-9.5, true],
      [-9.4, undefined],
      [-9.3, undefined],
    ]);
  });
});

const engines: LugnEngine[] = [];
afterEach(() => engines.splice(0).forEach((engine) => engine.dispose()));
async function flush() {
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

function setup(
  startAt: number,
  quiet: WindowLighting['quiet'] = { from: '23:00' },
) {
  const clock = new FakeClock(startAt);
  const adapter = new SimulatedLightingAdapter(clock);
  const switches = new SimulatedSwitchAdapter(clock);
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: [window],
    switchDeviceIds: [candles],
    switchAdapter: switches,
    scenes: [
      {
        id: 'scene.white',
        name: 'White',
        lighting: {
          [window]: { power: true, brightness: 60, colorTemperature: 2700 },
        },
      },
      {
        id: 'scene.all_off',
        name: 'Off',
        lighting: { [window]: { power: false } },
      },
    ],
    defaultSceneId: 'scene.white',
    windowLighting: {
      target: window,
      presenceMode: 'always',
      brightness: 40,
      maxSunElevation: 6,
      quiet,
      seasonal: {
        from: '11-20',
        to: '01-13',
        effects: ['Snow', 'Candle'],
        intervalSeconds: 60,
        switches: [candles],
      },
    },
  });
  engines.push(engine);
  return {
    clock,
    engine,
    power: () => adapter.observed.get(window)?.power,
    candles: () => switches.dispatched.at(-1)?.state,
  };
}

async function advanceTo(
  fixture: ReturnType<typeof setup>,
  time: string,
  day = 1,
) {
  const step = 30_000;
  while (fixture.clock.now() < at(time, day)) {
    fixture.clock.advanceBy(
      Math.min(step, at(time, day) - fixture.clock.now()),
    );
    await flush();
  }
}

describe('the window light through a night', () => {
  it('goes dark at the set time without a sun event, and lights again at dawn', async () => {
    const fixture = setup(at('21:00'));
    const { engine, power } = fixture;
    // Evening, dark sky: lit as before.
    await engine.handleSunElevation(-25, false);
    await flush();
    expect(power()).toBe(true);
    expect(fixture.candles()).toBe(true);

    await advanceTo(fixture, '23:01');
    expect(power()).toBe(false);
    expect(fixture.candles()).toBe(false);

    // The sky stays dark and the sun rises slowly: still dark.
    await engine.handleSunElevation(-30, false);
    await advanceTo(fixture, '03:00', 2);
    expect(power()).toBe(false);
    await engine.handleSunElevation(-9, true);
    await flush();
    expect(power()).toBe(false);

    // Dawn: the sun passes -8 on its way up.
    await engine.handleSunElevation(-7.5, true);
    await flush();
    expect(power()).toBe(true);
    expect(fixture.candles()).toBe(true);

    // And as before, daylight puts it out.
    await engine.handleSunElevation(7, true);
    await flush();
    expect(power()).toBe(false);
  });

  it('infers the direction from consecutive readings when Home Assistant gives none', async () => {
    const fixture = setup(at('05:00', 2));
    const { engine, power } = fixture;
    await engine.handleSunElevation(-12);
    await flush();
    expect(power()).toBe(false);
    await engine.handleSunElevation(-10);
    await flush();
    expect(power()).toBe(false);
    await engine.handleSunElevation(-7);
    await flush();
    expect(power()).toBe(true);
  });

  it('keeps the window as before for a dark evening when quiet hours are not set', async () => {
    const fixture = setup(at('21:00'), undefined);
    const plain = new LugnEngine(fixture.clock, {
      adapter: new SimulatedLightingAdapter(fixture.clock),
      deviceIds: [window],
      scenes: [
        {
          id: 'scene.white',
          name: 'White',
          lighting: { [window]: { power: true, brightness: 60 } },
        },
      ],
      defaultSceneId: 'scene.white',
      windowLighting: {
        target: window,
        presenceMode: 'always',
        brightness: 40,
        maxSunElevation: 6,
      },
    });
    engines.push(plain);
    await plain.handleSunElevation(-30, false);
    await flush();
    fixture.clock.advanceBy(5 * 3_600_000);
    await flush();
    expect(plain.state.lighting.devices[window]?.effectiveDesired.power).toBe(
      true,
    );
  });

  it('still lets Helt släckt win after dawn', async () => {
    const fixture = setup(at('07:00', 2));
    await fixture.engine.handleSunElevation(-7, true);
    await flush();
    expect(fixture.power()).toBe(true);
    await fixture.engine.activateScene('scene.all_off', { type: 'user' });
    await flush();
    expect(fixture.power()).toBe(false);
  });
});
