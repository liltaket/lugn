import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { flush as settle } from './support/async.js';
import { GoveePresetLightingAdapter } from '../src/adapters/govee-preset-lighting.js';
import {
  SimulatedLightingAdapter,
  type LightingCommand,
} from '../src/adapters/simulated-lighting.js';
import {
  LugnEngine,
  type EngineOptions,
} from '../src/application/lugn-engine.js';
import { SimulatedSwitchAdapter } from '../src/adapters/simulated-switch.js';
import { FakeClock } from '../src/core/clock.js';
import type { LightingScene } from '../src/core/schemas.js';
import {
  seasonActive,
  windowBrightnessAt,
  WindowLightingSchema,
  type WindowLighting,
} from '../src/core/window-lighting.js';
import { validateRuntimeFileConfig } from '../src/runtime/config.js';

const window = 'lighting.window';
const desk = 'lighting.desk';
const user = { type: 'user' as const };
const effects = ['Christmas A', 'Snow', 'Christmas B'];
const settings: WindowLighting = {
  target: window,
  presenceMode: 'always',
  brightness: 40,
  maxSunElevation: 6,
  twilight: { brightness: 90, brightElevation: 0, darkElevation: -8 },
  seasonal: {
    from: '11-20',
    to: '01-13',
    effects,
    intervalSeconds: 60,
    switches: [],
  },
};
const scenes: LightingScene[] = [
  {
    id: 'scene.white',
    name: 'White',
    lighting: {
      [window]: { power: true, brightness: 60, colorTemperature: 2700 },
      [desk]: { power: true, brightness: 60, colorTemperature: 2700 },
    },
  },
  {
    id: 'scene.loop',
    name: 'Loop',
    lighting: { [window]: { power: true, brightness: 30 } },
    govee: {
      [window]: {
        rotation: { effects: ['Party', 'Forest'], intervalSeconds: 15 },
      },
    },
  },
  {
    id: 'scene.desk_only',
    name: 'Desk only',
    lighting: { [desk]: { power: true, brightness: 20, rgb: [0, 0, 200] } },
  },
  {
    id: 'scene.all_off',
    name: 'Off',
    lighting: { [window]: { power: false }, [desk]: { power: false } },
  },
];
const december = Date.UTC(2026, 11, 1, 16);
const engines: LugnEngine[] = [];
afterEach(() => engines.splice(0).forEach((engine) => engine.dispose()));

function setup(
  options: EngineOptions = {},
  clock = new FakeClock(december),
  available = [...effects, 'Party', 'Forest'],
) {
  const adapter = Object.assign(new SimulatedLightingAdapter(clock), {
    goveeCapabilities: {
      [window]: { effects: available, zones: false },
    },
  });
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: [window, desk],
    scenes: structuredClone(scenes),
    windowLighting: settings,
    ...options,
  });
  engines.push(engine);
  const device = () => engine.state.lighting.devices[window]!;
  const played = (from = 0) =>
    adapter.dispatched
      .slice(from)
      .filter((command) => command.target === window && command.govee)
      .map((command) => command.govee!.effect);
  const loop = () => device().govee?.intent.rotation?.effects ?? [];
  return { engine, adapter, clock, device, played, loop };
}
const flush = () => settle(80);
async function tick(clock: FakeClock, duration = 60_000) {
  clock.advanceBy(duration);
  await flush();
}
async function dark(fixture: ReturnType<typeof setup>, scene = 'scene.white') {
  await fixture.engine.handleSunElevation(-12);
  await fixture.engine.activateScene(scene, user);
  await flush();
}
const sameLoop = (loop: readonly string[]) =>
  expect([...loop].sort()).toEqual([...effects].sort());

describe('window twilight brightness', () => {
  it('is brightest while the sky is light and dims in steps into darkness', () => {
    const levels = [6, 0, -2, -4, -6, -8, -30].map((elevation) =>
      windowBrightnessAt(settings, elevation),
    );
    expect(levels).toEqual([90, 90, 80, 65, 55, 40, 40]);
    expect(windowBrightnessAt(settings, undefined)).toBe(40);
    expect(windowBrightnessAt({ brightness: 55 }, -3)).toBe(55);
    // Steps never leave the configured range.
    expect(
      windowBrightnessAt(
        {
          brightness: 42,
          twilight: { brightness: 43, brightElevation: 0, darkElevation: -8 },
        },
        -7.9,
      ),
    ).toBe(42);
  });
  it('rejects an inverted twilight and a bad season', () => {
    for (const change of [
      { twilight: { brightness: 80, brightElevation: -8, darkElevation: 0 } },
      { seasonal: { from: '13-01', to: '01-13', effects } },
      { seasonal: { from: '12-01', to: '01-13', effects: ['Snow'] } },
      { seasonal: { from: '12-01', to: '01-13', effects: ['Snow', 'Snow'] } },
    ])
      expect(
        WindowLightingSchema.safeParse({ ...settings, ...change }).success,
      ).toBe(false);
  });
  it('follows the sun on an ordinary window light', async () => {
    const { engine, adapter } = setup({
      windowLighting: { ...settings, seasonal: undefined },
    });
    await engine.handleSunElevation(3);
    await flush();
    expect(adapter.observed.get(window)?.brightness).toBe(90);
    await engine.handleSunElevation(-4);
    await flush();
    expect(adapter.observed.get(window)?.brightness).toBe(65);
    await engine.handleSunElevation(-12);
    await flush();
    expect(adapter.observed.get(window)?.brightness).toBe(40);
  });
});

describe('season brightness', () => {
  const seasonal = {
    ...settings.seasonal!,
    brightness: 70,
    twilight: { brightness: 100, brightElevation: 0, darkElevation: -8 },
  };
  const raised = { ...settings, seasonal };
  const january = Date.UTC(2027, 0, 20, 16);

  it('replaces the dark and twilight levels only inside the season', () => {
    const levels = (at?: number) =>
      [3, -4, -12].map((elevation) =>
        windowBrightnessAt(raised, elevation, at),
      );
    expect(levels(december)).toEqual([100, 85, 70]);
    expect(levels(january)).toEqual([90, 65, 40]);
    expect(levels()).toEqual([90, 65, 40]);
    expect(windowBrightnessAt(raised, undefined, december)).toBe(70);
  });

  it('keeps the ordinary level the season does not replace', () => {
    const darkOnly = {
      ...settings,
      seasonal: { ...settings.seasonal!, brightness: 70 },
    };
    expect(windowBrightnessAt(darkOnly, -12, december)).toBe(70);
    expect(windowBrightnessAt(darkOnly, 3, december)).toBe(90);
    const twilightOnly = {
      ...settings,
      seasonal: { ...settings.seasonal!, twilight: seasonal.twilight },
    };
    expect(windowBrightnessAt(twilightOnly, -12, december)).toBe(40);
    expect(windowBrightnessAt(twilightOnly, 3, december)).toBe(100);
  });

  it('lights the window at the season level and drops back afterwards', async () => {
    const fixture = setup(
      { windowLighting: raised },
      new FakeClock(Date.UTC(2027, 0, 13, 22, 58)),
    );
    await dark(fixture);
    expect(fixture.adapter.observed.get(window)?.brightness).toBe(70);
    fixture.clock.advanceBy(Date.UTC(2027, 0, 13, 23, 1) - fixture.clock.now());
    await flush();
    await tick(fixture.clock, 30_000);
    expect(fixture.device().govee).toBeUndefined();
    expect(fixture.adapter.observed.get(window)?.brightness).toBe(40);
  });
});

describe('season calendar', () => {
  it('wraps the new year using the Stockholm date', () => {
    const season = { from: '11-20', to: '01-13' };
    const at = (iso: string) => seasonActive(season, Date.parse(iso));
    expect(at('2026-11-19T22:59:00Z')).toBe(false);
    expect(at('2026-11-19T23:00:00Z')).toBe(true);
    expect(at('2026-12-31T12:00:00Z')).toBe(true);
    expect(at('2027-01-13T22:59:00Z')).toBe(true);
    expect(at('2027-01-13T23:00:00Z')).toBe(false);
    expect(
      seasonActive(
        { from: '06-01', to: '06-30' },
        Date.parse('2026-12-01T12:00:00Z'),
      ),
    ).toBe(false);
  });
});

describe('seasonal window loop', () => {
  it.each(['scene.white', 'scene.loop', 'scene.desk_only'])(
    'runs the loop on the window in %s without static colour',
    async (scene) => {
      const fixture = setup();
      await dark(fixture, scene);
      sameLoop(fixture.loop());
      expect(fixture.device().govee?.status).toBe('sent');
      expect(fixture.device().effectiveDesired.rgb).toBeUndefined();
      expect(
        fixture.device().effectiveDesired.colorTemperature,
      ).toBeUndefined();
      const last = fixture.adapter.dispatched
        .filter((command) => command.target === window)
        .at(-1)!;
      expect(last.govee?.keepLitOnFailure).toBe(true);
      expect(last.values.rgb).toBeUndefined();
      expect(last.values.colorTemperature).toBeUndefined();
      const from = fixture.adapter.dispatched.length;
      for (let i = 0; i < 3; i++) await tick(fixture.clock);
      expect(new Set(fixture.played(from))).toEqual(new Set(effects));
    },
  );

  it('keeps looping through an empty room', async () => {
    const fixture = setup();
    await dark(fixture);
    await fixture.engine.handlePresence({
      type: 'presence.changed',
      presence: 'confirmed_empty',
    });
    const from = fixture.adapter.dispatched.length;
    await tick(fixture.clock);
    expect(fixture.played(from)).toHaveLength(1);
    expect(fixture.adapter.observed.get(window)?.power).toBe(true);
  });

  it('carries the twilight brightness on the next effect step', async () => {
    const fixture = setup();
    await fixture.engine.handleSunElevation(2);
    await fixture.engine.activateScene('scene.white', user);
    await flush();
    expect(fixture.adapter.observed.get(window)?.brightness).toBe(90);
    await fixture.engine.handleSunElevation(-12);
    await flush();
    const from = fixture.adapter.dispatched.length;
    await tick(fixture.clock);
    expect(fixture.adapter.dispatched[from]).toMatchObject({
      target: window,
      values: { power: true, brightness: 40 },
    });
    expect(fixture.adapter.dispatched[from]?.goveeOnly).toBeUndefined();
    await tick(fixture.clock);
    expect(fixture.adapter.dispatched.at(-1)).toMatchObject({
      goveeOnly: true,
      values: {},
    });
  });

  it('is off for all-off and daylight and returns at dusk', async () => {
    const fixture = setup();
    await dark(fixture);
    await fixture.engine.activateScene('scene.all_off', user);
    await flush();
    let from = fixture.adapter.dispatched.length;
    await tick(fixture.clock, 180_000);
    expect(fixture.played(from)).toEqual([]);
    expect(fixture.adapter.observed.get(window)?.power).toBe(false);
    await fixture.engine.activateScene('scene.white', user);
    await fixture.engine.handleSunElevation(12);
    await flush();
    from = fixture.adapter.dispatched.length;
    await tick(fixture.clock, 180_000);
    expect(fixture.played(from)).toEqual([]);
    expect(fixture.adapter.observed.get(window)?.power).toBe(false);
    await fixture.engine.handleSunElevation(3);
    await flush();
    sameLoop(fixture.loop());
    expect(fixture.adapter.observed.get(window)?.power).toBe(true);
  });

  it('yields to a hand-picked colour until the next scene', async () => {
    const fixture = setup();
    await dark(fixture);
    await fixture.engine.setLighting(
      window,
      { rgb: [10, 20, 30] },
      { actor: user },
    );
    await flush();
    expect(fixture.device().govee).toBeUndefined();
    const from = fixture.adapter.dispatched.length;
    await tick(fixture.clock, 180_000);
    expect(fixture.played(from)).toEqual([]);
    expect(fixture.adapter.observed.get(window)?.rgb).toEqual([10, 20, 30]);
    await fixture.engine.activateScene('scene.white', user);
    await flush();
    sameLoop(fixture.loop());
  });

  it('keeps looping at a hand-picked brightness', async () => {
    const fixture = setup();
    await dark(fixture);
    await fixture.engine.setLighting(
      window,
      { brightness: 15 },
      { actor: user },
    );
    await flush();
    sameLoop(fixture.loop());
    expect(fixture.adapter.observed.get(window)?.brightness).toBe(15);
    await fixture.engine.handleSunElevation(1);
    await tick(fixture.clock);
    expect(fixture.adapter.observed.get(window)?.brightness).toBe(15);
  });

  it('stays off after the window is switched off by hand', async () => {
    const fixture = setup();
    await dark(fixture);
    await fixture.engine.setLighting(window, { power: false }, { actor: user });
    await flush();
    const from = fixture.adapter.dispatched.length;
    await tick(fixture.clock, 180_000);
    expect(fixture.played(from)).toEqual([]);
    expect(fixture.adapter.observed.get(window)?.power).toBe(false);
    await fixture.engine.setLighting(window, { power: true }, { actor: user });
    await flush();
    sameLoop(fixture.loop());
  });

  it('is not recoloured when another lamp changes the room temperature', async () => {
    const fixture = setup();
    await dark(fixture);
    await fixture.engine.setLighting(
      desk,
      { colorTemperature: 4000 },
      { actor: user },
    );
    await flush();
    sameLoop(fixture.loop());
    expect(fixture.device().effectiveDesired.colorTemperature).toBeUndefined();
  });

  it('starts and ends with the calendar without any sun or room event', async () => {
    const fixture = setup({}, new FakeClock(Date.UTC(2026, 10, 19, 22, 59)));
    await dark(fixture);
    expect(fixture.device().govee).toBeUndefined();
    expect(fixture.adapter.observed.get(window)?.colorTemperature).toBe(2700);
    await tick(fixture.clock, 90_000);
    sameLoop(fixture.loop());
    expect(fixture.device().govee?.status).toBe('sent');
    fixture.clock.advanceBy(Date.UTC(2027, 0, 13, 23, 1) - fixture.clock.now());
    await flush();
    await tick(fixture.clock, 30_000);
    expect(fixture.device().govee).toBeUndefined();
    expect(fixture.device().effectiveDesired.colorTemperature).toBe(2700);
    expect(fixture.adapter.observed.get(window)?.colorTemperature).toBe(2700);
  });

  it('returns a scene animation of its own after the season', async () => {
    const fixture = setup({}, new FakeClock(Date.UTC(2027, 0, 13, 22, 59)));
    await dark(fixture, 'scene.loop');
    sameLoop(fixture.loop());
    await tick(fixture.clock, 90_000);
    // The season ended on the same instant as a loop step, which was still in
    // flight; the next pass delivers the scene's own animation.
    await tick(fixture.clock, 30_000);
    expect(fixture.loop()).toEqual(['Party', 'Forest']);
    expect(fixture.device().govee?.status).toBe('sent');
  });

  it('never saves the season, so a later restart finds the scene', async () => {
    const first = setup();
    await dark(first);
    const snapshot = first.engine.getLightingIntentSnapshot();
    expect(snapshot.devices[window]).toMatchObject({
      govee: null,
      effectiveDesired: { colorTemperature: 2700 },
    });
    const later = setup(
      { restoredLightingIntent: snapshot },
      new FakeClock(Date.UTC(2027, 1, 1, 16)),
    );
    await later.engine.handleSunElevation(-12);
    await flush();
    expect(later.device().govee).toBeUndefined();
    expect(later.adapter.observed.get(window)?.colorTemperature).toBe(2700);
    const during = setup({ restoredLightingIntent: snapshot });
    await during.engine.handleSunElevation(-12);
    await flush();
    sameLoop(during.loop());
    expect(during.adapter.observed.get(window)?.power).toBe(true);
  });

  it('asks again after a failed step and backs off while it keeps failing', async () => {
    const fixture = setup();
    await dark(fixture);
    const ordinary = fixture.adapter.dispatch.bind(fixture.adapter);
    const attempts: number[] = [];
    let broken = true;
    fixture.adapter.dispatch = async (command: LightingCommand) => {
      if (broken && command.govee) {
        attempts.push(fixture.clock.now());
        throw new Error('companion away');
      }
      await ordinary(command);
    };
    await tick(fixture.clock);
    expect(fixture.device().govee?.status).toBe('failed');
    for (let i = 0; i < 40; i++) await tick(fixture.clock, 30_000);
    const gaps = attempts.slice(1).map((at, i) => at - attempts[i]!);
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    expect(gaps.at(-1)!).toBeGreaterThan(gaps[0]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(660_000);
    broken = false;
    for (let i = 0; i < 22; i++) await tick(fixture.clock, 30_000);
    expect(fixture.device().govee?.status).toBe('sent');
    expect(fixture.adapter.observed.get(window)?.power).toBe(true);
  });

  it('leaves the window ordinary until the effects are known', async () => {
    const fixture = setup({}, new FakeClock(december), []);
    await dark(fixture);
    expect(fixture.device().govee).toBeUndefined();
    expect(fixture.adapter.observed.get(window)?.colorTemperature).toBe(2700);
    fixture.adapter.goveeCapabilities[window].effects = effects;
    await tick(fixture.clock, 30_000);
    sameLoop(fixture.loop());
    expect(fixture.device().govee?.status).toBe('sent');
  });

  it('yields to external control and resumes afterwards', async () => {
    const fixture = setup();
    await dark(fixture);
    await fixture.engine.beginExternalLightingControl(window, user);
    await flush();
    const from = fixture.adapter.dispatched.length;
    await tick(fixture.clock, 180_000);
    expect(fixture.played(from)).toEqual([]);
    expect(
      fixture.engine.getLightingIntentSnapshot().devices[window],
    ).toMatchObject({
      govee: null,
      effectiveDesired: { colorTemperature: 2700 },
    });
    await fixture.engine.endExternalLightingControl(window, user);
    await flush();
    sameLoop(fixture.loop());
    expect(fixture.device().govee?.status).toBe('sent');
  });

  it('respects an external whole-lamp off', async () => {
    const fixture = setup();
    await dark(fixture);
    fixture.clock.advanceBy(1);
    fixture.adapter.externalChange(window, { power: false });
    await flush();
    const from = fixture.adapter.dispatched.length;
    await tick(fixture.clock, 180_000);
    expect(fixture.played(from)).toEqual([]);
  });
});

describe('seasonal loop through the Govee transport', () => {
  it('delivers the first effect, the twilight step and later steps', async () => {
    const clock = new FakeClock(december);
    const lamp = new SimulatedLightingAdapter(clock);
    const sent: { effect?: string; modeOnly?: true }[] = [];
    const adapter = new GoveePresetLightingAdapter(
      lamp,
      {
        capabilities: async () => ({}),
        cancel: async () => undefined,
        apply: async ({ effect, modeOnly }) => {
          sent.push({
            ...(effect === undefined ? {} : { effect }),
            ...(modeOnly ? { modeOnly } : {}),
          });
        },
      },
      { [window]: { effects, zones: false } },
    );
    const engine = new LugnEngine(clock, {
      adapter,
      deviceIds: [window, desk],
      scenes: structuredClone(scenes.filter((s) => s.id === 'scene.white')),
      windowLighting: settings,
    });
    engines.push(engine);
    await engine.handleSunElevation(2);
    await engine.activateScene('scene.white', user);
    await flush();
    await engine.handleSunElevation(-12);
    await tick(clock);
    await tick(clock);
    const writes = lamp.dispatched.filter((c) => c.target === window);
    expect(writes.at(-1)?.values).toEqual({ power: true, brightness: 40 });
    expect(writes.some((c) => c.values.colorTemperature !== undefined)).toBe(
      false,
    );
    expect(sent.at(-1)?.modeOnly).toBe(true);
    expect(new Set(sent.map((step) => step.effect))).toEqual(new Set(effects));
    expect(engine.state.lighting.devices[window]?.govee?.status).toBe('sent');
  });
});

describe('seasonal window switches', () => {
  const candles = 'switch.window_candles';
  function withCandles(
    clock = new FakeClock(december),
    presenceMode: WindowLighting['presenceMode'] = 'always',
  ) {
    const switches = new SimulatedSwitchAdapter(clock);
    const fixture = setup(
      {
        switchDeviceIds: [candles],
        switchAdapter: switches,
        windowLighting: {
          ...settings,
          presenceMode,
          seasonal: { ...settings.seasonal!, switches: [candles] },
        },
      },
      clock,
    );
    const states = () => switches.dispatched.map((command) => command.state);
    return { ...fixture, switches, states };
  }

  it('requires the switch to be a configured device', () => {
    expect(() =>
      setup({
        windowLighting: {
          ...settings,
          seasonal: { ...settings.seasonal!, switches: [candles] },
        },
      }),
    ).toThrow(/Seasonal switch/);
  });

  it('turns on at dusk and off at dawn, once per change', async () => {
    const { engine, clock, states } = withCandles();
    await engine.handleSunElevation(20);
    await flush();
    expect(states()).toEqual([false]);
    await engine.handleSunElevation(5);
    await flush();
    await engine.handleSunElevation(-12);
    await tick(clock, 600_000);
    expect(states()).toEqual([false, true]);
    await engine.handleSunElevation(7);
    await flush();
    expect(states()).toEqual([false, true, false]);
  });

  it('does nothing before the first sun reading', async () => {
    const { clock, states } = withCandles();
    await tick(clock, 120_000);
    expect(states()).toEqual([]);
  });

  it('follows all off and the next scene', async () => {
    const fixture = withCandles();
    await dark(fixture);
    await fixture.engine.activateScene('scene.all_off', user);
    await flush();
    await fixture.engine.activateScene('scene.white', user);
    await flush();
    expect(fixture.states()).toEqual([true, false, true]);
  });

  it('keeps a hand toggle until the next schedule change', async () => {
    const { engine, switches, clock, states } = withCandles();
    await engine.handleSunElevation(-12);
    await flush();
    clock.advanceBy(1);
    switches.observe(candles, false);
    await tick(clock, 600_000);
    expect(states()).toEqual([true]);
    await engine.handleSunElevation(12);
    await engine.handleSunElevation(-12);
    await flush();
    expect(states().at(-1)).toBe(true);
  });

  it('is not tied to the window lamp being switched off by hand', async () => {
    const fixture = withCandles();
    await dark(fixture);
    await fixture.engine.setLighting(window, { power: false }, { actor: user });
    await tick(fixture.clock);
    expect(fixture.states()).toEqual([true]);
  });

  it('repeats a change until the switch reports it', async () => {
    const { engine, switches, clock, states } = withCandles();
    switches.feedbackEnabled = false;
    await engine.handleSunElevation(-12);
    await tick(clock, 30_000);
    expect(states()).toEqual([true]);
    await tick(clock, 30_000);
    expect(states()).toEqual([true, true]);
    switches.feedbackEnabled = true;
    await tick(clock, 120_000);
    await tick(clock, 600_000);
    expect(states()).toEqual([true, true, true]);
  });

  it('waits for an unplugged switch and sets it on return', async () => {
    const { engine, switches, clock, states } = withCandles();
    await engine.handleSunElevation(-12);
    await flush();
    clock.advanceBy(1);
    switches.observe(candles, null);
    await tick(clock, 600_000);
    expect(states()).toEqual([true]);
    switches.observe(candles, false);
    await flush();
    expect(states()).toEqual([true, true]);
  });

  it('sends one off when the season ends and then leaves the switch alone', async () => {
    const fixture = withCandles(new FakeClock(Date.UTC(2027, 0, 13, 22, 59)));
    const { engine, switches, clock, states } = fixture;
    await engine.handleSunElevation(-12);
    await flush();
    await tick(clock, 90_000);
    expect(states()).toEqual([true, false]);
    clock.advanceBy(1);
    switches.observe(candles, true);
    await engine.handleSunElevation(12);
    await engine.handleSunElevation(-12);
    await tick(clock, 600_000);
    expect(states()).toEqual([true, false]);
  });

  it('never touches the switch outside the season', async () => {
    const { engine, clock, states } = withCandles(
      new FakeClock(Date.UTC(2027, 5, 1, 21)),
    );
    await engine.handleSunElevation(-8);
    await tick(clock, 600_000);
    await engine.handleSunElevation(20);
    await flush();
    expect(states()).toEqual([]);
  });

  it('follows room presence in room mode', async () => {
    const { engine, states } = withCandles(new FakeClock(december), 'room');
    await engine.handleSunElevation(-12);
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
    });
    await flush();
    await engine.handlePresence({
      type: 'presence.changed',
      presence: 'confirmed_empty',
    });
    await flush();
    expect(states().slice(-2)).toEqual([true, false]);
  });
});

describe('seasonal configuration', () => {
  it('requires seasonal switches to be mapped in Home Assistant', () => {
    const example = JSON.parse(
      readFileSync('config.example.json', 'utf8'),
    ) as Record<string, unknown> & {
      homeAssistant: Record<string, unknown>;
    };
    const config = (switches: Record<string, string>) => ({
      ...example,
      homeAssistant: { ...example.homeAssistant, switches },
      windowLighting: {
        target: 'lighting.desk',
        seasonal: {
          from: '11-20',
          to: '01-13',
          effects,
          switches: ['switch.window_candles'],
        },
      },
    });
    expect(() => validateRuntimeFileConfig(config({}))).toThrow(
      /homeAssistant\.switches/,
    );
    expect(() =>
      validateRuntimeFileConfig(
        config({ 'switch.window_candles': 'switch.plug' }),
      ),
    ).not.toThrow();
  });
});
