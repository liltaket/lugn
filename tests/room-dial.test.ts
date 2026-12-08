import { describe, expect, it } from 'vitest';

import {
  ROOM_DIAL_BROWSE_SETTLE_MS,
  ROOM_DIAL_COALESCE_MS,
  RoomDialService,
  dialExcludedTargets,
  dialSceneOrder,
  type DialView,
} from '../src/application/room-dial.js';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import type { RoomState } from '../src/core/schemas.js';

type Device = RoomState['lighting']['devices'][string];

function device(
  observed: Device['observed'],
  desired: Device['effectiveDesired'] = {},
  availability: Device['availability'] = 'available',
): Device {
  return {
    observed,
    baselineDesired: {},
    effectiveDesired: desired,
    ownership: {},
    availability,
  };
}

const on = (brightness: number) =>
  device({ power: true, brightness }, { power: true });

const scenes = [
  { id: 'scene.dynamic', name: 'Dynamisk' },
  { id: 'scene.all_off', name: 'Helt släckt' },
  { id: 'scene.focus_light', name: 'Fokus' },
  { id: 'scene.soft_light', name: 'Mysljus' },
  { id: 'scene.everyday_light', name: 'Vardagsljus' },
  { id: 'scene.custom_b', name: 'Bio' },
  { id: 'scene.movie_light', name: 'Filmkväll' },
  { id: 'scene.music', name: 'Musik' },
  { id: 'scene.custom_a', name: 'Arbete' },
];
const order = [
  'scene.soft_light',
  'scene.everyday_light',
  'scene.movie_light',
  'scene.focus_light',
  'scene.music',
  'scene.dynamic',
  'scene.custom_a',
  'scene.custom_b',
];

function setup(devices: Record<string, Device>, currentScene: string | null) {
  const clock = new FakeClock(0);
  const lighting = {
    currentScene,
    sceneRevision: 1,
    devices,
  } as RoomState['lighting'];
  const calls: Array<{ name: string; input: unknown; source?: string }> = [];
  const logs: string[] = [];
  const views: DialView[] = [];
  const service = new RoomDialService({
    clock,
    config: {
      brightnessStep: 5,
      pressScene: 'scene.dynamic',
      longPressScene: 'scene.dynamic',
    },
    capabilities: {
      async invoke(name, input, invocation) {
        expect(invocation.actor).toEqual({
          type: 'physical_remote',
          id: 'lamp15-dial',
        });
        calls.push({
          name,
          input,
          ...(invocation.source === undefined
            ? {}
            : { source: invocation.source }),
        });
        if (name === 'lighting.activateScene')
          lighting.currentScene = (input as { sceneId: string }).sceneId;
        return {};
      },
    },
    lighting: () => lighting,
    scenes: () => scenes,
    excludedTargets: () => ['lighting.window'],
    show: (view) => views.push(view),
    log: (message) => logs.push(message),
  });
  return { clock, lighting, calls, logs, views, service };
}

const scenesSelected = (calls: Array<{ name: string; input: unknown }>) =>
  calls
    .filter((call) => call.name === 'lighting.activateScene')
    .map((call) => (call.input as { sceneId: string }).sceneId);

describe('room dial', () => {
  it('orders scenes like the Hub, without the off scenes', () => {
    expect(dialSceneOrder(scenes).map((scene) => scene.id)).toEqual(order);
    expect(dialSceneOrder(scenes)[0]).toEqual({
      id: 'scene.soft_light',
      name: 'Mysljus',
    });
  });

  it('leaves the window light alone, and the rear while something streams on it', () => {
    const base = { windowTarget: 'w', rearTarget: 'r' };
    expect(
      dialExcludedTargets({ ...base, ambilight: 'off', rearLook: 'solid' }),
    ).toEqual(['w']);
    expect(
      dialExcludedTargets({ ...base, ambilight: 'off', rearLook: 'accent' }),
    ).toEqual(['w']);
    expect(
      dialExcludedTargets({ ...base, ambilight: 'off', rearLook: 'music' }),
    ).toEqual(['w', 'r']);
    expect(
      dialExcludedTargets({ ...base, ambilight: 'cinema', rearLook: 'solid' }),
    ).toEqual(['w', 'r']);
    expect(
      dialExcludedTargets({
        windowTarget: undefined,
        rearTarget: undefined,
        ambilight: 'gaming',
        rearLook: undefined,
      }),
    ).toEqual([]);
  });

  it('turns a burst of clicks into one batched brightness change, shown at once', async () => {
    const s = setup(
      {
        'lighting.desk': on(40),
        'lighting.bed': on(98),
        // Off, unavailable and the window light are left alone.
        'lighting.ceiling': device({ power: false }, { power: false }),
        'lighting.strip': device(
          { power: true, brightness: 50 },
          { power: true },
          'unavailable',
        ),
        'lighting.window': on(30),
      },
      'scene.dynamic',
    );
    s.service.handle({ gesture: 'right' });
    // The Hub sees the dial's own target at once: (45 + 100) / 2.
    expect(s.views).toEqual([{ kind: 'brightness', percent: 73, lights: 2 }]);
    s.service.handle({ gesture: 'right' });
    s.clock.advanceBy(100);
    s.service.handle({ gesture: 'right' });
    expect(s.views.at(-1)).toEqual({
      kind: 'brightness',
      percent: 78,
      lights: 2,
    });
    expect(s.calls).toEqual([]);
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS - 100);
    await s.service.idle();
    expect(s.calls).toEqual([
      {
        name: 'lighting.setMany',
        input: {
          changes: [
            { target: 'lighting.desk', values: { brightness: 55 } },
            { target: 'lighting.bed', values: { brightness: 100 } },
          ],
        },
        source: 'lugn.dial',
      },
    ]);
    expect(s.logs).toEqual(['lamp15 dial: turn +15 % on 2 lights']);

    // The next burst starts from what the dial set, before feedback arrives,
    // and never goes below 1 %: the dial does not switch lights off.
    s.calls.length = 0;
    for (let click = 0; click < 12; click++)
      s.service.handle({ gesture: 'left' });
    expect(s.views.at(-1)).toEqual({
      kind: 'brightness',
      percent: 21,
      lights: 2,
    });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(s.calls.map((call) => call.input)).toEqual([
      {
        changes: [
          { target: 'lighting.desk', values: { brightness: 1 } },
          { target: 'lighting.bed', values: { brightness: 40 } },
        ],
      },
    ]);
  });

  it('shows a dark room when no light is on to turn', async () => {
    const s = setup({}, 'scene.all_off');
    s.service.handle({ gesture: 'right' });
    expect(s.views).toEqual([{ kind: 'brightness', percent: null, lights: 0 }]);
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(s.calls).toEqual([]);
    expect(s.logs).toEqual(['lamp15 dial: turn +5 %: nothing to change']);
  });

  it('scales a fast turn by its detent count, at most five per event', async () => {
    const s = setup({ 'lighting.desk': on(50) }, 'scene.dynamic');
    s.service.handle({ gesture: 'right', step: 3 });
    s.service.handle({ gesture: 'right', step: 1 });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    s.service.handle({ gesture: 'left', step: -9 });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(s.calls.map((call) => call.input)).toEqual([
      { changes: [{ target: 'lighting.desk', values: { brightness: 70 } }] },
      { changes: [{ target: 'lighting.desk', values: { brightness: 45 } }] },
    ]);
  });

  it('presses the room off when anything is on, and on when it is dark', async () => {
    const s = setup(
      {
        'lighting.desk': on(40),
        // The window light alone does not count as the room being lit.
        'lighting.window': device({ power: true }, { power: true }),
      },
      'scene.everyday_light',
    );
    s.service.handle({ gesture: 'press', step: -1 });
    await s.service.idle();
    // Helt släckt is wanted at once, even before the lamps report off.
    s.lighting.devices['lighting.desk']!.effectiveDesired.power = false;
    s.service.handle({ gesture: 'press' });
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.all_off', 'scene.dynamic']);
    expect(s.calls.every((call) => call.source === 'lugn.dial')).toBe(true);
    expect(s.views).toEqual([
      { kind: 'toast', title: 'Helt släckt', detail: null },
      { kind: 'toast', title: 'Dynamisk', detail: null },
    ]);
    expect(s.logs).toEqual([
      'lamp15 dial: press, 1 light on -> scene.all_off',
      'lamp15 dial: press, room dark -> scene.dynamic',
    ]);
  });

  it('long press selects Dynamisk again, also when it is the scene', async () => {
    const s = setup({ 'lighting.desk': on(10) }, 'scene.dynamic');
    s.service.handle({ gesture: 'long_press', step: 0 });
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.dynamic']);
    expect(s.views).toEqual([
      {
        kind: 'toast',
        title: 'Dynamisk',
        detail: 'Tar tillbaka alla lampor',
      },
    ]);
  });

  it('browses scenes with press and turn and selects once the knob is still', async () => {
    const s = setup({ 'lighting.desk': on(10) }, 'scene.music');
    const strip = dialSceneOrder(scenes);
    // A fast press-and-turn still moves one scene per event.
    s.service.handle({ gesture: 'press_right', step: 3 });
    s.service.handle({ gesture: 'press_right' });
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS - 1);
    s.service.handle({ gesture: 'press_right' });
    s.service.handle({ gesture: 'press_left' });
    expect(s.views.map((view) => view.kind === 'scenes' && view.index)).toEqual(
      [5, 6, 7, 6],
    );
    expect(s.views[0]).toEqual({
      kind: 'scenes',
      scenes: strip,
      index: 5,
      state: 'browsing',
    });
    // Nothing is selected while browsing.
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS - 1);
    await s.service.idle();
    expect(s.calls).toEqual([]);
    s.clock.advanceBy(1);
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.custom_a']);
    expect(s.views.at(-1)).toEqual({
      kind: 'scenes',
      scenes: strip,
      index: 6,
      state: 'selected',
    });
    expect(s.logs.at(-1)).toBe('lamp15 dial: press and turn -> scene.custom_a');
  });

  it('wraps, starts from the ends outside the strip, and a press selects at once', async () => {
    const s = setup({ 'lighting.desk': on(10) }, 'scene.all_off');
    s.service.handle({ gesture: 'press_left' });
    expect(s.views.at(-1)).toMatchObject({ index: order.length - 1 });
    s.service.handle({ gesture: 'press_right' });
    expect(s.views.at(-1)).toMatchObject({ index: 0 });
    s.service.handle({ gesture: 'press' });
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.soft_light']);
    expect(s.views.at(-1)).toMatchObject({ index: 0, state: 'selected' });
    // The settle timer was cancelled: nothing more happens.
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS);
    await s.service.idle();
    expect(s.calls).toHaveLength(1);
  });

  it('a browse ending where it began selects nothing, and a plain turn drops it', async () => {
    const s = setup({ 'lighting.desk': on(40) }, 'scene.music');
    s.service.handle({ gesture: 'press_right' });
    s.service.handle({ gesture: 'press_left' });
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS);
    await s.service.idle();
    expect(s.calls).toEqual([]);
    expect(s.views.at(-1)).toMatchObject({ index: 4, state: 'selected' });

    s.service.handle({ gesture: 'press_right' });
    s.service.handle({ gesture: 'right' });
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS);
    await s.service.idle();
    expect(s.calls.map((call) => call.name)).toEqual(['lighting.setMany']);
  });

  it('a press runs after the turn before it', async () => {
    const s = setup({ 'lighting.desk': on(40) }, 'scene.dynamic');
    s.service.handle({ gesture: 'right' });
    s.service.handle({ gesture: 'press' });
    await s.service.idle();
    expect(s.calls.map((call) => call.name)).toEqual([
      'lighting.setMany',
      'lighting.activateScene',
    ]);
    // Nothing is left for the timer.
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(s.calls).toHaveLength(2);
  });

  it('logs a missing scene and a failed action instead of throwing', async () => {
    const s = setup({}, null);
    const failing = new RoomDialService({
      clock: s.clock,
      config: {
        brightnessStep: 5,
        pressScene: 'scene.missing',
        longPressScene: 'scene.dynamic',
      },
      capabilities: {
        invoke: () => Promise.reject(new Error('engine said no')),
      },
      lighting: () => s.lighting,
      scenes: () => scenes,
      show: () => {
        throw new Error('no Hub');
      },
      log: (message) => s.logs.push(message),
    });
    failing.handle({ gesture: 'press' });
    failing.handle({ gesture: 'long_press' });
    await failing.idle();
    expect(s.logs).toEqual([
      'lamp15 dial: press, room dark: no scene scene.missing',
      'lamp15 dial: display failed: no Hub',
      'lamp15 dial: long press -> scene.dynamic',
      'lamp15 dial: action failed: engine said no',
    ]);
    failing.dispose();
    failing.handle({ gesture: 'press' });
    await failing.idle();
    expect(s.logs).toHaveLength(4);
  });
});

function engineSetup(lights: string[]) {
  const clock = new FakeClock(Date.parse('2026-12-08T20:00:00+01:00'));
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: lights,
    scenes: [
      {
        id: 'scene.all_off',
        name: 'Helt släckt',
        lighting: Object.fromEntries(
          lights.map((light) => [light, { power: false, brightness: 0 }]),
        ),
      },
      {
        id: 'scene.dynamic',
        name: 'Dynamisk',
        lighting: Object.fromEntries(
          lights.map((light, index) => [
            light,
            index === 0
              ? { power: false, brightness: 0 }
              : { power: true, brightness: 40 },
          ]),
        ),
      },
    ],
  });
  return {
    clock,
    adapter,
    engine,
    capabilities: new CapabilityRegistry(engine),
  };
}

async function flushAll(clock: FakeClock): Promise<void> {
  for (let step = 0; step < 20; step++) {
    clock.advanceBy(50);
    for (let tick = 0; tick < 20; tick++) await Promise.resolve();
  }
}

describe('room dial through the real capability layer', () => {
  it('adjusts as a physical remote and toggles the room', async () => {
    const { clock, engine, capabilities } = engineSetup([
      'lighting.ceiling',
      'lighting.desk',
    ]);
    const service = new RoomDialService({
      clock,
      config: {
        brightnessStep: 5,
        pressScene: 'scene.dynamic',
        longPressScene: 'scene.dynamic',
      },
      capabilities,
      lighting: () => engine.state.lighting,
      scenes: () => Array.from(engine.scenes.values()),
    });
    await engine.activateScene('scene.dynamic', { type: 'user', id: 'test' });
    await flushAll(clock);
    service.handle({ gesture: 'right' });
    service.handle({ gesture: 'right' });
    clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await service.idle();
    await flushAll(clock);
    const desk = engine.state.lighting.devices['lighting.desk']!;
    expect(desk.observed.brightness).toBe(50);
    expect(desk.ownership.brightness).toMatchObject({
      kind: 'override',
      actor: { type: 'physical_remote', id: 'lamp15-dial' },
      source: 'lugn.dial',
    });
    // The ceiling was off and stays off.
    expect(
      engine.state.lighting.devices['lighting.ceiling']!.observed.power,
    ).toBe(false);

    service.handle({ gesture: 'press' });
    await service.idle();
    expect(engine.state.lighting.currentScene).toBe('scene.all_off');
    await flushAll(clock);
    service.handle({ gesture: 'press' });
    await service.idle();
    expect(engine.state.lighting.currentScene).toBe('scene.dynamic');
    service.dispose();
    engine.dispose();
  });

  it('commits a turn over seven lights in one publication instead of fourteen', async () => {
    const lights = Array.from(
      { length: 8 },
      (_, index) => `lighting.l${index}`,
    );
    const { clock, adapter, engine, capabilities } = engineSetup(lights);
    await engine.activateScene('scene.dynamic', { type: 'user', id: 'test' });
    await flushAll(clock);
    // Lamps answer later, as real ones do.
    adapter.feedbackDelayMs = 50;
    let publications = 0;
    const unsubscribe = engine.stream.subscribe(() => (publications += 1));
    const lit = lights.slice(1);
    const provenance = {
      actor: { type: 'physical_remote' as const, id: 'lamp15-dial' },
      source: 'lugn.dial',
    };
    // Before: one lighting.set per light.
    const single = Promise.all(
      lit.map((target) =>
        capabilities.invoke(
          'lighting.set',
          { target, values: { brightness: 45 } },
          provenance,
        ),
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    const perLight = publications;
    await flushAll(clock);
    await single;
    // After: one lighting.setMany.
    publications = 0;
    const batched = capabilities.invoke(
      'lighting.setMany',
      {
        changes: lit.map((target) => ({ target, values: { brightness: 50 } })),
      },
      provenance,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const together = publications;
    await flushAll(clock);
    await batched;
    expect({ perLight, together }).toEqual({ perLight: 14, together: 1 });
    for (const target of lit)
      expect(engine.state.lighting.devices[target]).toMatchObject({
        observed: { brightness: 50 },
        ownership: {
          brightness: { kind: 'override', source: 'lugn.dial' },
        },
      });
    expect(engine.state.lighting.devices['lighting.l0']!.observed.power).toBe(
      false,
    );
    unsubscribe();
    engine.dispose();
  });

  it('rejects a batch with an unknown light before changing anything', async () => {
    const { clock, engine, capabilities } = engineSetup([
      'lighting.ceiling',
      'lighting.desk',
    ]);
    await engine.activateScene('scene.dynamic', { type: 'user', id: 'test' });
    await flushAll(clock);
    await expect(
      capabilities.invoke(
        'lighting.setMany',
        {
          changes: [
            { target: 'lighting.desk', values: { brightness: 70 } },
            { target: 'lighting.nope', values: { brightness: 70 } },
          ],
        },
        { actor: { type: 'user' } },
      ),
    ).rejects.toMatchObject({ code: 'target_not_configured' });
    expect(
      engine.state.lighting.devices['lighting.desk']!.ownership.brightness,
    ).not.toMatchObject({ kind: 'override' });
    engine.dispose();
  });
});
