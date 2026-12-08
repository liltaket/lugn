import { describe, expect, it } from 'vitest';

import {
  ROOM_DIAL_COALESCE_MS,
  RoomDialService,
  dialSceneOrder,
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

function setup(devices: Record<string, Device>, currentScene: string | null) {
  const clock = new FakeClock(0);
  const lighting = {
    currentScene,
    sceneRevision: 1,
    devices,
  } as RoomState['lighting'];
  const calls: Array<{ name: string; input: unknown; source?: string }> = [];
  const logs: string[] = [];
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
    log: (message) => logs.push(message),
  });
  return { clock, lighting, calls, logs, service };
}

const scenesSelected = (calls: Array<{ name: string; input: unknown }>) =>
  calls
    .filter((call) => call.name === 'lighting.activateScene')
    .map((call) => (call.input as { sceneId: string }).sceneId);

describe('room dial', () => {
  it('orders scenes like the Hub, without the off scenes', () => {
    expect(dialSceneOrder(scenes)).toEqual([
      'scene.soft_light',
      'scene.everyday_light',
      'scene.movie_light',
      'scene.focus_light',
      'scene.music',
      'scene.dynamic',
      'scene.custom_a',
      'scene.custom_b',
    ]);
  });

  it('turns a burst of clicks into one brightness change on the lit lights', async () => {
    const s = setup(
      {
        'lighting.desk': device(
          { power: true, brightness: 40 },
          { power: true },
        ),
        'lighting.bed': device(
          { power: true, brightness: 98 },
          { power: true },
        ),
        // Off, unavailable and the window light are left alone.
        'lighting.ceiling': device({ power: false }, { power: false }),
        'lighting.strip': device(
          { power: true, brightness: 50 },
          { power: true },
          'unavailable',
        ),
        'lighting.window': device(
          { power: true, brightness: 30 },
          { power: true },
        ),
      },
      'scene.dynamic',
    );
    s.service.handle({ gesture: 'right' });
    s.service.handle({ gesture: 'right' });
    s.clock.advanceBy(100);
    s.service.handle({ gesture: 'right' });
    expect(s.calls).toEqual([]);
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS - 100);
    await s.service.idle();
    expect(s.calls).toEqual([
      {
        name: 'lighting.set',
        input: { target: 'lighting.desk', values: { brightness: 55 } },
        source: 'lugn.dial',
      },
      {
        name: 'lighting.set',
        input: { target: 'lighting.bed', values: { brightness: 100 } },
        source: 'lugn.dial',
      },
    ]);
    expect(s.logs).toEqual(['lamp15 dial: turn +15 % on 2 lights']);

    // The next burst starts from what the dial set, before feedback arrives,
    // and never goes below 1 %: the dial does not switch lights off.
    s.calls.length = 0;
    for (let click = 0; click < 12; click++)
      s.service.handle({ gesture: 'left' });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(s.calls.map((call) => call.input)).toEqual([
      { target: 'lighting.desk', values: { brightness: 1 } },
      { target: 'lighting.bed', values: { brightness: 40 } },
    ]);
  });

  it('presses the room off when anything is on, and on when it is dark', async () => {
    const s = setup(
      {
        'lighting.desk': device(
          { power: true, brightness: 40 },
          { power: true },
        ),
        // The window light alone does not count as the room being lit.
        'lighting.window': device({ power: true }, { power: true }),
      },
      'scene.everyday_light',
    );
    s.service.handle({ gesture: 'press' });
    await s.service.idle();
    // Helt släckt is wanted at once, even before the lamps report off.
    s.lighting.devices['lighting.desk']!.effectiveDesired.power = false;
    s.service.handle({ gesture: 'press' });
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.all_off', 'scene.dynamic']);
    expect(s.calls.every((call) => call.source === 'lugn.dial')).toBe(true);
    expect(s.logs).toEqual([
      'lamp15 dial: press, 1 light on -> scene.all_off',
      'lamp15 dial: press, room dark -> scene.dynamic',
    ]);
  });

  it('long press selects Dynamisk again, also when it is the scene', async () => {
    const s = setup(
      {
        'lighting.desk': device(
          { power: true, brightness: 10 },
          { power: true },
        ),
      },
      'scene.dynamic',
    );
    s.service.handle({ gesture: 'long_press' });
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.dynamic']);
  });

  it('steps through the Hub order with press and turn, wrapping', async () => {
    const s = setup(
      {
        'lighting.desk': device(
          { power: true, brightness: 10 },
          { power: true },
        ),
      },
      'scene.music',
    );
    s.service.handle({ gesture: 'press_right' });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    s.service.handle({ gesture: 'press_right' });
    s.service.handle({ gesture: 'press_right' });
    s.service.handle({ gesture: 'press_right' });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    s.service.handle({ gesture: 'press_left' });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual([
      'scene.dynamic',
      // Three clicks at once are one step of three: past the end, round.
      'scene.soft_light',
      'scene.custom_b',
    ]);
    // From Helt släckt, right starts at the first scene and left at the last.
    s.lighting.currentScene = 'scene.all_off';
    s.service.handle({ gesture: 'press_left' });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(scenesSelected(s.calls).at(-1)).toBe('scene.custom_b');
  });

  it('scales a fast turn by its detent count, at most five per event', async () => {
    const s = setup(
      {
        'lighting.desk': device(
          { power: true, brightness: 50 },
          { power: true },
        ),
      },
      'scene.dynamic',
    );
    // A fast turn right: +3 detents, then +1; a step of 9 counts as 5.
    s.service.handle({ gesture: 'right', step: 3 });
    s.service.handle({ gesture: 'right', step: 1 });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    s.service.handle({ gesture: 'left', step: -9 });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    // A press-and-turn moves one scene per event, however fast.
    s.service.handle({ gesture: 'press_right', step: 3 });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(s.calls.map((call) => call.input)).toEqual([
      { target: 'lighting.desk', values: { brightness: 70 } },
      { target: 'lighting.desk', values: { brightness: 45 } },
      { sceneId: 'scene.custom_a' },
    ]);
  });

  it('takes a press with a step as a press', async () => {
    const s = setup(
      {
        'lighting.desk': device(
          { power: true, brightness: 50 },
          { power: true },
        ),
      },
      'scene.dynamic',
    );
    s.service.handle({ gesture: 'press', step: -1 });
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.all_off']);
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await s.service.idle();
    expect(s.calls).toHaveLength(1);
  });

  it('a press runs after the turn before it', async () => {
    const s = setup(
      {
        'lighting.desk': device(
          { power: true, brightness: 40 },
          { power: true },
        ),
      },
      'scene.dynamic',
    );
    s.service.handle({ gesture: 'right' });
    s.service.handle({ gesture: 'press' });
    await s.service.idle();
    expect(s.calls.map((call) => call.name)).toEqual([
      'lighting.set',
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
      log: (message) => s.logs.push(message),
    });
    failing.handle({ gesture: 'press' });
    failing.handle({ gesture: 'long_press' });
    await failing.idle();
    expect(s.logs).toEqual([
      'lamp15 dial: press, room dark: no scene scene.missing',
      'lamp15 dial: long press -> scene.dynamic',
      'lamp15 dial: action failed: engine said no',
    ]);
    // Turning a dark room changes nothing.
    failing.handle({ gesture: 'right' });
    s.clock.advanceBy(ROOM_DIAL_COALESCE_MS);
    await failing.idle();
    expect(s.logs.at(-1)).toBe('lamp15 dial: turn +5 %: nothing to change');
    failing.dispose();
    failing.handle({ gesture: 'press' });
    await failing.idle();
    expect(s.logs).toHaveLength(4);
  });
});

describe('room dial through the real capability layer', () => {
  it('adjusts as a physical remote and toggles the room', async () => {
    const clock = new FakeClock(Date.parse('2026-12-08T20:00:00+01:00'));
    const adapter = new SimulatedLightingAdapter(clock);
    const lights = ['lighting.desk', 'lighting.ceiling'];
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
          lighting: {
            'lighting.desk': { power: true, brightness: 40 },
            'lighting.ceiling': { power: false, brightness: 0 },
          },
        },
      ],
    });
    const capabilities = new CapabilityRegistry(engine);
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
    expect(
      engine.state.lighting.devices['lighting.desk']!.observed,
    ).toMatchObject({ power: true, brightness: 40 });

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
});

async function flushAll(clock: FakeClock): Promise<void> {
  for (let step = 0; step < 20; step++) {
    clock.advanceBy(50);
    for (let tick = 0; tick < 20; tick++) await Promise.resolve();
  }
}
