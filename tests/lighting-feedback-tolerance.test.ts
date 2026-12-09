import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import {
  LugnEngine,
  type EngineOptions,
} from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import {
  lightingFeedbackMatches,
  lightingIntentMatches,
} from '../src/core/lighting-feedback.js';
import type { LightingScene } from '../src/core/schemas.js';
import { CommandLedger } from '../src/execution/command-ledger.js';
import { lightingFeedbackBrowserScript } from '../src/runtime/lighting-feedback-script.js';
import { flush } from './support/async.js';
import {
  NOON,
  disposeEnginesAfterEach,
  haLightState,
  haLightingAdapter,
} from './support/lighting.js';

const target = 'lighting.bar';
const commandInput = {
  target,
  controller: target,
  revision: 1,
  source: 'test',
  reason: 'test',
  actor: { type: 'user' as const },
};
const engines = disposeEnginesAfterEach();
const enforce = { lightingControlModes: { [target]: 'enforce' as const } };
const scene = (
  id: string,
  brightness: number,
  colorTemperature: number,
): LightingScene => ({
  id,
  name: id,
  lighting: { [target]: { power: true, brightness, colorTemperature } },
});
const bright = [scene('scene.bright', 55, 2700)];
const kelvins = [scene('scene.k2700', 3, 2700), scene('scene.k4000', 3, 4000)];

/** One HA light with brightness 2 %-points and Kelvin 1 % readback slack. */
function setup(scenes: LightingScene[], options: Partial<EngineOptions> = {}) {
  const clock = new FakeClock(NOON);
  const { adapter, calls: requests } = haLightingAdapter(
    clock,
    { [target]: 'light.bar' },
    () => new Response('[]', { status: 200 }),
  );
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: [target],
    scenes,
    lightingControlModes: {},
    retryDelayMs: 250,
    ...options,
  });
  engines.push(engine);
  const report = (brightness: number, kelvin: number) =>
    adapter.acceptStateChangedEvent(
      haLightState('light.bar', 'on', {
        brightness,
        color_mode: 'color_temp',
        color_temp_kelvin: kelvin,
      }),
    );
  /** Brightness in percent, as HA's 0-255 value; 2700 K. */
  const reportPct = (brightness: number) =>
    report(Math.round((brightness / 100) * 255), 2700);
  const reportKelvin = (kelvin: number) => report(8, kelvin);
  const device = () => engine.state.lighting.devices[target]!;
  return { clock, requests, engine, report, reportPct, reportKelvin, device };
}

describe('two percentage-point brightness readback tolerance', () => {
  it.each([
    [55, 55, true],
    [55, 53, true],
    [55, 57, true],
    [55, 52, false],
    [55, 58, false],
    [0, 2, true],
    [100, 98, true],
    [0, -1, false],
    [-1, 0, false],
    [100, 101, false],
    [101, 100, false],
    [NaN, 55, false],
    [55, NaN, false],
    [Infinity, Infinity, false],
    [-Infinity, -Infinity, false],
    [undefined, 55, false],
    [55, undefined, false],
    [true, 55, false],
  ] as const)(
    'matches desired %s and observed %s only within valid bounds (%s)',
    (desired, observed, matches) => {
      expect(lightingFeedbackMatches('brightness', desired, observed)).toBe(
        matches,
      );
    },
  );

  it.each([false, true])(
    'attributes rounded feedback with explicit command ID %s while keeping intent exact',
    (explicit) => {
      const clock = new FakeClock(1000);
      const ledger = new CommandLedger(clock);
      const command = ledger.issue({
        ...commandInput,
        desired: { brightness: 55 },
      });
      expect(ledger.latestPending(target, 'brightness', 54)).toBeUndefined();
      expect(ledger.latestPending(target, 'brightness', 55)).toBe(command);
      expect(lightingIntentMatches('brightness', 55, 54)).toBe(false);
      expect(
        ledger.attributeObservation(
          target,
          'brightness',
          54,
          clock.now(),
          explicit ? command.id : undefined,
        ),
      ).toBe(command);
      expect(command.status).toBe('confirmed');
      expect(command.desired.brightness).toBe(55);
    },
  );

  it('recognizes rounded superseded feedback only inside its bounded attribution window', () => {
    const clock = new FakeClock(1000);
    const ledger = new CommandLedger(clock);
    const old = ledger.issue({ ...commandInput, desired: { brightness: 55 } });
    ledger.supersedePending('New brightness');
    ledger.issue({ ...commandInput, desired: { brightness: 80 } });
    expect(
      ledger.recentSupersededMatch(target, 'brightness', 53, clock.now()),
    ).toBe(old);
    clock.advanceBy(10001);
    expect(
      ledger.recentSupersededMatch(target, 'brightness', 53, clock.now()),
    ).toBeUndefined();
  });

  it.each([
    [false, 137],
    [false, 138],
    [true, 137],
    [true, 138],
  ] as const)(
    'confirms actual HA readback %s/enforce, %i/255 without retries or degradation',
    async (enforced, raw) => {
      const { engine, clock, requests, report, device } = setup(
        bright,
        enforced ? enforce : {},
      );
      await engine.activateScene('scene.bright', { type: 'user' });
      expect(requests.at(-1)?.body['brightness_pct']).toBe(55);
      report(raw, 2700);
      await flush(12);
      expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
      expect(device().observed.brightness).toBe(54);
      expect(device().effectiveDesired.brightness).toBe(55);
      clock.advanceBy(90000);
      await flush(12);
      report(raw === 137 ? 138 : 137, 2700);
      await flush(12);
      clock.advanceBy(30000);
      await flush(12);
      expect(requests).toHaveLength(1);
      expect(device().availability).toBe('available');
      expect(device().ownership.brightness?.kind).toBe('scene');
      expect(device().effectiveDesired.brightness).toBe(55);
      expect(
        engine.state.diagnostics.some((d) => d.kind === 'command.retry_limit'),
      ).toBe(false);
    },
  );

  it('preserves manual intent through rounded reports and recognizes drift across the intent boundary', async () => {
    const { engine, clock, requests, reportPct, device } = setup([]);
    await engine.setLighting(
      target,
      { power: true, brightness: 55, colorTemperature: 2700 },
      { actor: { type: 'user' }, source: 'manual-brightness' },
    );
    reportPct(55);
    await flush(12);
    const ownership = structuredClone(device().ownership.brightness);
    clock.advanceBy(61000);
    for (const brightness of [53, 57, 54, 55, 57]) {
      reportPct(brightness);
      await flush(12);
      expect(device().observed.brightness).toBe(brightness);
      expect(device().effectiveDesired.brightness).toBe(55);
      expect(device().ownership.brightness).toEqual(ownership);
    }
    reportPct(58);
    await flush(12);
    expect(device().effectiveDesired.brightness).toBe(58);
    expect(device().ownership.brightness).not.toEqual(ownership);
    expect(requests).toHaveLength(1);
  });

  it('does not turn intermediate or rounded pending HA feedback into a manual override', async () => {
    const { engine, reportPct, device } = setup(bright);
    await engine.activateScene('scene.bright', { type: 'user' });
    reportPct(52);
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('pending');
    expect(device().effectiveDesired.brightness).toBe(55);
    expect(device().ownership.brightness?.kind).toBe('scene');
    reportPct(54);
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
    expect(device().ownership.brightness?.kind).toBe('scene');
  });

  it('accepts genuine outside-tolerance scene changes after the pending window', async () => {
    const { engine, clock, reportPct, device } = setup(bright);
    await engine.activateScene('scene.bright', { type: 'user' });
    reportPct(54);
    await flush(12);
    clock.advanceBy(61000);
    reportPct(52);
    await flush(12);
    expect(device().effectiveDesired.brightness).toBe(52);
    expect(device().ownership.brightness?.kind).toBe('override');
  });

  it('retries a genuine brightness mismatch without changing the command goal', async () => {
    const { engine, clock, requests, reportPct, device } = setup(bright);
    await engine.activateScene('scene.bright', { type: 'user' });
    reportPct(52);
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('pending');
    clock.advanceBy(250);
    await flush(12);
    expect(requests).toHaveLength(2);
    expect(requests.at(-1)?.body['brightness_pct']).toBe(55);
    expect(device().effectiveDesired.brightness).toBe(55);
  });
});

describe('one percent Kelvin feedback tolerance', () => {
  it.each([
    [2700, 2699, true],
    [2700, 2702, true],
    [2700, 2673, true],
    [2700, 2727, true],
    [2700, 2672, false],
    [2700, 2728, false],
    [4000, 3960, true],
    [4000, 4040, true],
    [4000, 4041, false],
    [6500, 6565, true],
    [6500, 6566, false],
  ])(
    'attributes %i K feedback %i K only within tolerance (%s)',
    (wanted, reported, matches) => {
      const ledger = new CommandLedger(new FakeClock(1000));
      const command = ledger.issue({
        ...commandInput,
        desired: { colorTemperature: wanted },
      });
      expect(
        !!ledger.attributeObservation(
          target,
          'colorTemperature',
          reported,
          1000,
        ),
      ).toBe(matches);
      expect(command.status).toBe(matches ? 'confirmed' : 'pending');
      expect(command.desired.colorTemperature).toBe(wanted);
    },
  );

  it('uses tolerance for explicit command feedback and superseded observations, but exact pending intent', () => {
    const clock = new FakeClock(1000);
    const ledger = new CommandLedger(clock);
    const old = ledger.issue({
      ...commandInput,
      desired: { colorTemperature: 2700 },
    });
    expect(
      ledger.latestPending(target, 'colorTemperature', 2720),
    ).toBeUndefined();
    ledger.supersedePending('New scene');
    const current = ledger.issue({
      ...commandInput,
      desired: { colorTemperature: 4000 },
    });
    const superseded = () =>
      ledger.recentSupersededMatch(
        target,
        'colorTemperature',
        2702,
        clock.now(),
      );
    expect(superseded()).toBe(old);
    expect(
      ledger.attributeObservation(
        target,
        'colorTemperature',
        3960,
        clock.now(),
        current.id,
      ),
    ).toBe(current);
    expect(current.status).toBe('confirmed');
    clock.advanceBy(10001);
    expect(superseded()).toBeUndefined();
  });

  it('still requires exact power and rejects out-of-tolerance brightness feedback', () => {
    const ledger = new CommandLedger(new FakeClock(1000));
    const command = ledger.issue({
      ...commandInput,
      desired: { power: true, brightness: 100 },
    });
    expect(
      ledger.attributeObservation(target, 'power', false, 1000),
    ).toBeUndefined();
    expect(
      ledger.attributeObservation(target, 'brightness', 97, 1000),
    ).toBeUndefined();
    expect(command.status).toBe('pending');
  });

  it.each([false, true])(
    'confirms rounded Kelvin, retains actual readback and stops retries/enforcement (%s)',
    async (enforced) => {
      const { engine, clock, requests, reportKelvin, device } = setup(
        kelvins,
        enforced ? enforce : {},
      );
      await engine.activateScene('scene.k2700', { type: 'user' });
      reportKelvin(2699);
      await flush(12);
      expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
      expect(device().observed.colorTemperature).toBe(2699);
      expect(device().effectiveDesired.colorTemperature).toBe(2700);
      expect(device().availability).toBe('available');
      clock.advanceBy(90000);
      await flush(12);
      reportKelvin(2702);
      await flush(12);
      clock.advanceBy(30000);
      await flush(12);
      expect(requests).toHaveLength(1);
      expect(device().ownership.colorTemperature?.kind).toBe('scene');
      expect(
        engine.state.diagnostics.some(
          (d) => d.kind === 'lighting.color_temperature_reasserted',
        ),
      ).toBe(false);
    },
  );

  it('preserves manual Kelvin intent through successive rounded reports', async () => {
    const { engine, clock, requests, reportKelvin, device } = setup([]);
    await engine.setLighting(
      target,
      { power: true, brightness: 3, colorTemperature: 2700 },
      { actor: { type: 'user' }, source: 'manual-kelvin' },
    );
    reportKelvin(2699);
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
    const ownership = structuredClone(device().ownership.colorTemperature);
    clock.advanceBy(61000);
    for (const kelvin of [2702, 2699]) {
      reportKelvin(kelvin);
      await flush(12);
      expect(device().observed.colorTemperature).toBe(kelvin);
      expect(device().effectiveDesired.colorTemperature).toBe(2700);
      expect(device().ownership.colorTemperature).toEqual(ownership);
    }
    expect(requests).toHaveLength(1);
    reportKelvin(2750);
    await flush(12);
    expect(device().effectiveDesired.colorTemperature).toBe(2750);
    expect(device().ownership.colorTemperature).not.toEqual(ownership);
  });

  it('retries genuinely different Kelvin without changing the scene goal', async () => {
    const { engine, clock, requests, reportKelvin } = setup(kelvins);
    await engine.activateScene('scene.k2700', { type: 'user' });
    reportKelvin(2728);
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('pending');
    clock.advanceBy(250);
    await flush(12);
    expect(requests).toHaveLength(2);
    expect(requests.at(-1)?.body['color_temp_kelvin']).toBe(2700);
  });

  it('recognizes rounded delayed feedback for a superseded scene', async () => {
    const { engine, clock, requests, reportKelvin, device } = setup(kelvins);
    await engine.activateScene('scene.k2700', { type: 'user' });
    await engine.activateScene('scene.k4000', { type: 'user' });
    reportKelvin(2702);
    await flush(12);
    clock.advanceBy(250);
    await flush(12);
    expect(requests.at(-1)?.body['color_temp_kelvin']).toBe(4000);
    expect(device().effectiveDesired.colorTemperature).toBe(4000);
    reportKelvin(3960);
    await flush(12);
    expect(engine.state.commands.at(-1)?.status).toBe('confirmed');
  });

  it('finishes prelight timing when rounded Kelvin reaches the goal', async () => {
    const { engine, reportKelvin } = setup(kelvins, {
      prelight: {
        targets: {
          [target]: { power: true, brightness: 3, colorTemperature: 2700 },
        },
        maxDurationMs: 5000,
      },
    });
    await engine.handlePrelight({ type: 'presence.prelight', active: true });
    reportKelvin(2699);
    await flush(12);
    expect(engine.state.timings.at(-1)?.fullConvergenceAt).toBeDefined();
  });
});

describe('dashboard readback status', () => {
  const source = readFileSync(
    new URL('../web/app.js', import.meta.url),
    'utf8',
  );
  const status = source.match(
    /function convergenceStatus\([^)]*\) \{[\s\S]*?\n\}/,
  )![0];
  const summary = source.match(
    /function renderMappingSummary\([^)]*\) \{[\s\S]*?\n\}/,
  )![0];

  it.each([
    ['brightness', 53, 'good'],
    ['brightness', 57, 'good'],
    ['brightness', 52, 'warn'],
    ['brightness', 58, 'warn'],
    ['colorTemperature', 2699, 'good'],
    ['colorTemperature', 2727, 'good'],
    ['colorTemperature', 2728, 'warn'],
  ] as const)(
    'shares the server tolerance for %s at %i in status and summary',
    (property, reported, tone) => {
      const effectiveDesired =
        property === 'brightness'
          ? { power: true, brightness: 55 }
          : { power: true, brightness: 3, colorTemperature: 2700 };
      const device = {
        availability: 'available',
        effectiveDesired,
        observed: { ...effectiveDesired, [property]: reported },
      };
      const context = createContext({
        device,
        mappingSummary: { textContent: '' },
      });
      runInContext(
        lightingFeedbackBrowserScript + status + '\n' + summary,
        context,
      );
      expect(
        runInContext("convergenceStatus(device, 'occupied').tone", context),
      ).toBe(tone);
      runInContext(
        "renderMappingSummary({ bar: device }, 'occupied')",
        context,
      );
      expect(runInContext('mappingSummary.textContent', context)).toContain(
        tone === 'good' ? 'rapporterade värden stämmer' : 'avviker',
      );
    },
  );
});
