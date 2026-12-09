import { describe, expect, it } from 'vitest';

import {
  ROOM_DIAL_BRIGHTNESS_INTERVAL_MS,
  ROOM_DIAL_BROWSE_SETTLE_MS,
  ROOM_DIAL_FEEDBACK_QUIET_MS,
  ROOM_DIAL_SCENE_MIN_INTERVAL_MS,
  ROOM_DIAL_SHOWN_WAIT_MS,
  ROOM_DIAL_VOLUME_INTERVAL_MS,
  RoomDialService,
  dialExcludedTargets,
  dialSceneOrder,
  type DialView,
  type RoomDialEvent,
} from '../src/application/room-dial.js';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import { dialTurnReason } from '../src/core/command-reasons.js';
import type { DeviceMusicState, RoomState } from '../src/core/schemas.js';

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

function setup(
  devices: Record<string, Device>,
  currentScene: string | null,
  sceneDetentsPerStep = 2,
  music?: Record<string, DeviceMusicState>,
  computerPlayback?: RoomState['music']['computerPlayback'],
) {
  const clock = new FakeClock(0);
  const lighting = {
    currentScene,
    sceneRevision: 1,
    devices,
  } as RoomState['lighting'];
  const calls: Array<{ name: string; input: unknown; source?: string }> = [];
  const logs: string[] = [];
  const views: DialView[] = [];
  const causes: Array<RoomDialEvent | undefined> = [];
  let holdShown = false;
  const held: Array<() => void> = [];
  /** Capabilities that refuse, for the failure paths. */
  const refusing = new Set<string>();
  const service = new RoomDialService({
    clock,
    config: {
      layout: music ? 'music' : 'lights',
      volumeStep: 2,
      doublePressMs: 300,
      brightnessStep: 5,
      sceneDetentsPerStep,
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
        if (refusing.has(name)) throw new Error(`${name} refused`);
        if (name === 'lighting.activateScene')
          lighting.currentScene = (input as { sceneId: string }).sceneId;
        return {};
      },
    },
    lighting: () => lighting,
    scenes: () => scenes,
    ...(music
      ? {
          music: () => ({
            devices: music,
            ...(computerPlayback ? { computerPlayback } : {}),
          }),
        }
      : {}),
    excludedTargets: () => ['lighting.window'],
    // On its way to the Hubs at once unless a test holds it.
    show: (view, cause, shown) => {
      views.push(view);
      causes.push(cause);
      if (holdShown) held.push(shown!);
      else shown?.();
    },
    log: (message) => logs.push(message),
  });
  return {
    clock,
    lighting,
    calls,
    logs,
    views,
    causes,
    service,
    held,
    refusing,
    holdShown: (hold: boolean) => (holdShown = hold),
  };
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

  it('sends the first click at once and the rest at most every interval', async () => {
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
    const first: RoomDialEvent = { gesture: 'right', arrivedAt: 12.5 };
    s.service.handle(first);
    // The Hub sees the dial's own target at once: (45 + 100) / 2, and hears
    // which event it answers.
    expect(s.views).toEqual([{ kind: 'brightness', percent: 73, lights: 2 }]);
    expect(s.causes).toEqual([first]);
    expect(s.calls).toEqual([
      {
        name: 'lighting.setMany',
        input: {
          changes: [
            { target: 'lighting.desk', values: { brightness: 45 } },
            { target: 'lighting.bed', values: { brightness: 100 } },
          ],
        },
        source: 'lugn.dial',
      },
    ]);
    // Every further click shows at once; the lights follow on the interval.
    s.service.handle({ gesture: 'right' });
    expect(s.views.at(-1)).toEqual({
      kind: 'brightness',
      percent: 75,
      lights: 2,
    });
    s.clock.advanceBy(40);
    s.service.handle({ gesture: 'right' });
    expect(s.views.at(-1)).toEqual({
      kind: 'brightness',
      percent: 78,
      lights: 2,
    });
    expect(s.calls).toHaveLength(1);
    s.clock.advanceBy(ROOM_DIAL_BRIGHTNESS_INTERVAL_MS - 40);
    expect(s.calls.map((call) => call.input)).toEqual([
      expect.anything(),
      // The bed is at 100 % already.
      { changes: [{ target: 'lighting.desk', values: { brightness: 55 } }] },
    ]);
    expect(s.logs).toEqual([
      'lamp15 dial: turn +5 % on 2 lights',
      'lamp15 dial: turn +10 % on 1 light',
    ]);
    // A quiet interval ends the turn: the next click goes at once again.
    s.clock.advanceBy(ROOM_DIAL_BRIGHTNESS_INTERVAL_MS);
    s.calls.length = 0;
    // The next turn starts from what the dial set, before feedback arrives,
    // and never goes below 1 %: the dial does not switch lights off.
    for (let click = 0; click < 12; click++)
      s.service.handle({ gesture: 'left' });
    expect(s.views.at(-1)).toEqual({
      kind: 'brightness',
      percent: 21,
      lights: 2,
    });
    s.clock.advanceBy(ROOM_DIAL_BRIGHTNESS_INTERVAL_MS);
    await s.service.idle();
    expect(s.calls.map((call) => call.input)).toEqual([
      {
        changes: [
          { target: 'lighting.desk', values: { brightness: 50 } },
          { target: 'lighting.bed', values: { brightness: 95 } },
        ],
      },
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
    s.clock.advanceBy(ROOM_DIAL_BRIGHTNESS_INTERVAL_MS);
    await s.service.idle();
    expect(s.calls).toEqual([]);
    expect(s.logs).toEqual(['lamp15 dial: turn +5 %: nothing to change']);
  });

  it('scales a fast turn by its detent count, at most five per event', async () => {
    const s = setup({ 'lighting.desk': on(50) }, 'scene.dynamic');
    s.service.handle({ gesture: 'right', step: 3 });
    s.service.handle({ gesture: 'right', step: 1 });
    s.clock.advanceBy(2 * ROOM_DIAL_BRIGHTNESS_INTERVAL_MS);
    s.service.handle({ gesture: 'left', step: -9 });
    await s.service.idle();
    expect(s.calls.map((call) => call.input)).toEqual([
      { changes: [{ target: 'lighting.desk', values: { brightness: 65 } }] },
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
    expect(s.causes).toEqual([
      { gesture: 'press', step: -1 },
      { gesture: 'press' },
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

  it('browses one scene per two detents and selects once the knob is still', async () => {
    const s = setup({ 'lighting.desk': on(10) }, 'scene.music');
    const strip = dialSceneOrder(scenes);
    const index = () =>
      s.views.map((view) => view.kind === 'scenes' && view.index);
    // One detent shows the strip on the current scene; the second moves.
    s.service.handle({ gesture: 'press_right' });
    s.clock.advanceBy(50);
    s.service.handle({ gesture: 'press_right' });
    expect(index()).toEqual([4, 5]);
    expect(s.views[0]).toEqual({
      kind: 'scenes',
      scenes: strip,
      index: 4,
      state: 'browsing',
    });
    // Too soon after the last move: no second scene, and the extra detents
    // are not kept beyond one short of a step.
    s.clock.advanceBy(ROOM_DIAL_SCENE_MIN_INTERVAL_MS - 50);
    s.service.handle({ gesture: 'press_right', step: 3 });
    s.clock.advanceBy(50);
    s.service.handle({ gesture: 'press_right' });
    expect(index()).toEqual([4, 5, 5, 6]);
    // A turn back starts the count again.
    s.service.handle({ gesture: 'press_left' });
    s.clock.advanceBy(ROOM_DIAL_SCENE_MIN_INTERVAL_MS);
    s.service.handle({ gesture: 'press_left', step: -1 });
    expect(index()).toEqual([4, 5, 5, 6, 6, 5]);
    // Nothing is selected while browsing.
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS - 1);
    await s.service.idle();
    expect(s.calls).toEqual([]);
    s.clock.advanceBy(1);
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.dynamic']);
    expect(s.views.at(-1)).toEqual({
      kind: 'scenes',
      scenes: strip,
      index: 5,
      state: 'selected',
    });
    // The knob's stillness selected it, not an event.
    expect(s.causes.at(-1)).toBeUndefined();
    expect(s.logs.at(-1)).toBe('lamp15 dial: press and turn -> scene.dynamic');
  });

  it('with one detent per step, a fast event still moves one scene', () => {
    const s = setup({ 'lighting.desk': on(10) }, 'scene.music', 1);
    s.service.handle({ gesture: 'press_right', step: 3 });
    s.clock.advanceBy(ROOM_DIAL_SCENE_MIN_INTERVAL_MS);
    s.service.handle({ gesture: 'press_right', step: 3 });
    s.service.handle({ gesture: 'press_right' });
    expect(s.views.map((view) => view.kind === 'scenes' && view.index)).toEqual(
      [5, 6, 6],
    );
  });

  it('wraps, starts from the ends outside the strip, and a press selects at once', async () => {
    const s = setup({ 'lighting.desk': on(10) }, 'scene.all_off');
    // The first event enters the strip at its end.
    s.service.handle({ gesture: 'press_left' });
    expect(s.views.at(-1)).toMatchObject({ index: order.length - 1 });
    s.clock.advanceBy(ROOM_DIAL_SCENE_MIN_INTERVAL_MS);
    s.service.handle({ gesture: 'press_right', step: 2 });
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
    s.service.handle({ gesture: 'press_right', step: 2 });
    s.clock.advanceBy(ROOM_DIAL_SCENE_MIN_INTERVAL_MS);
    s.service.handle({ gesture: 'press_left', step: -2 });
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS);
    await s.service.idle();
    expect(s.calls).toEqual([]);
    expect(s.views.at(-1)).toMatchObject({ index: 4, state: 'selected' });

    s.service.handle({ gesture: 'press_right', step: 2 });
    s.service.handle({ gesture: 'right' });
    s.clock.advanceBy(ROOM_DIAL_BROWSE_SETTLE_MS);
    await s.service.idle();
    expect(s.calls.map((call) => call.name)).toEqual(['lighting.setMany']);
  });

  it("logs each light's feedback time once a turn has been quiet", () => {
    const s = setup(
      {
        'lighting.desk': on(40),
        'lighting.govee_table': on(60),
        'lighting.bed': on(20),
      },
      'scene.dynamic',
    );
    const report = (target: string, brightness: number) =>
      s.service.noteObservation({ target, values: { brightness } });
    s.service.handle({ gesture: 'right' }); // 45, 65, 25 at 0 ms
    s.clock.advanceBy(30);
    report('lighting.desk', 45);
    s.service.handle({ gesture: 'right' });
    s.clock.advanceBy(ROOM_DIAL_BRIGHTNESS_INTERVAL_MS - 30); // 50, 70, 30 at 80 ms
    s.clock.advanceBy(50);
    report('lighting.desk', 50);
    // An old value (a step the lamp skipped) after a newer one counts nothing.
    report('lighting.govee_table', 70);
    report('lighting.govee_table', 65);
    // Other properties and other lights are ignored.
    s.service.noteObservation({ target: 'lighting.desk', values: {} });
    report('lighting.window', 30);
    expect(s.logs.filter((line) => line.includes('feedback'))).toEqual([]);
    s.clock.advanceBy(ROOM_DIAL_FEEDBACK_QUIET_MS);
    expect(s.logs.filter((line) => line.includes('feedback'))).toEqual([
      'lamp15 dial: turn feedback desk 30/50 ms (2/2), govee_table 50/50 ms (1/2); no feedback: bed',
    ]);
    // After the line the turn is over: reports change nothing.
    report('lighting.bed', 30);
    s.clock.advanceBy(ROOM_DIAL_FEEDBACK_QUIET_MS);
    expect(s.logs.filter((line) => line.includes('feedback'))).toHaveLength(1);
  });

  it('lets the Hubs have a view before the lights do their work, but not for long', async () => {
    const s = setup({ 'lighting.desk': on(40) }, 'scene.everyday_light');
    s.holdShown(true);
    s.service.handle({ gesture: 'right' });
    expect(s.views).toHaveLength(1);
    expect(s.calls).toEqual([]);
    // On its way to the Hubs: the click goes to the lights at once.
    s.held.shift()!();
    expect(s.calls).toHaveLength(1);
    // A press waits for its toast to leave, at most ROOM_DIAL_SHOWN_WAIT_MS.
    s.service.handle({ gesture: 'press' });
    await Promise.resolve();
    await Promise.resolve();
    expect(s.views.at(-1)).toEqual({
      kind: 'toast',
      title: 'Helt släckt',
      detail: null,
    });
    expect(s.calls).toHaveLength(1);
    s.clock.advanceBy(ROOM_DIAL_SHOWN_WAIT_MS);
    await s.service.idle();
    expect(scenesSelected(s.calls)).toEqual(['scene.all_off']);
    // A view shown late changes nothing.
    for (const shown of s.held.splice(0)) shown();
    expect(s.calls).toHaveLength(2);
  });

  it('a press sends the clicks waiting for the interval first', async () => {
    const s = setup({ 'lighting.desk': on(40) }, 'scene.dynamic');
    s.service.handle({ gesture: 'right' });
    s.service.handle({ gesture: 'right' });
    s.service.handle({ gesture: 'press' });
    await s.service.idle();
    expect(s.calls.map((call) => call.name)).toEqual([
      'lighting.setMany',
      'lighting.setMany',
      'lighting.activateScene',
    ]);
    // Nothing is left for the timer.
    s.clock.advanceBy(ROOM_DIAL_BRIGHTNESS_INTERVAL_MS);
    await s.service.idle();
    expect(s.calls).toHaveLength(3);
  });

  it('logs a missing scene and a failed action instead of throwing', async () => {
    const s = setup({}, null);
    const failing = new RoomDialService({
      clock: s.clock,
      config: {
        layout: 'lights',
        volumeStep: 2,
        doublePressMs: 300,
        brightnessStep: 5,
        sceneDetentsPerStep: 2,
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

function engineSetup(
  lights: string[],
  options: { dialTurnFadeMs?: number } = {},
) {
  const clock = new FakeClock(Date.parse('2026-12-08T20:00:00+01:00'));
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, {
    ...options,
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

function player(
  observed: Partial<DeviceMusicState['observed']> = {},
  availability: DeviceMusicState['availability'] = 'available',
): DeviceMusicState {
  return {
    observed: {
      playback: 'playing',
      volume: 0.3,
      source: 'Spotify',
      title: 'Låten',
      artist: 'Bandet',
      ...observed,
    },
    requested: {},
    availability,
    observedAt: 0,
    observedProvenance: null,
    allowedSources: [],
  } as unknown as DeviceMusicState;
}

const musicCalls = (calls: Array<{ name: string; input: unknown }>) =>
  calls.filter((call) => call.name.startsWith('music.'));

describe('room dial, music layout', () => {
  it('turns the volume: the first click at once, the rest at most every interval', () => {
    const dial = setup({ 'lighting.desk': on(40) }, 'scene.dynamic', 2, {
      'music.room': player(),
    });
    dial.service.handle({ gesture: 'right' });
    expect(musicCalls(dial.calls)).toEqual([
      {
        name: 'music.setVolume',
        input: { target: 'music.room', volume: 0.32 },
        source: 'lugn.dial',
      },
    ]);
    expect(dial.views.at(-1)).toEqual({
      kind: 'volume',
      percent: 32,
      detail: 'Bandet – Låten',
    });
    // Two more clicks (one fast event of two) wait for the interval, and
    // count from the volume the dial set, not the lagging report.
    dial.service.handle({ gesture: 'right', step: 2 });
    expect(dial.views.at(-1)).toMatchObject({ kind: 'volume', percent: 36 });
    expect(musicCalls(dial.calls)).toHaveLength(1);
    dial.clock.advanceBy(ROOM_DIAL_VOLUME_INTERVAL_MS);
    expect(musicCalls(dial.calls).at(-1)?.input).toEqual({
      target: 'music.room',
      volume: 0.36,
    });
    // A plain turn never touches the lights.
    expect(dial.calls.some((call) => call.name.startsWith('lighting.'))).toBe(
      false,
    );
  });

  it('clamps the volume, and shows a missing or silent player without a command', () => {
    const quiet = setup({}, null, 2, {
      'music.room': player({ volume: 0.99 }),
    });
    quiet.service.handle({ gesture: 'right', step: 3 });
    expect(quiet.views.at(-1)).toMatchObject({ kind: 'volume', percent: 100 });
    expect(musicCalls(quiet.calls).at(-1)?.input).toEqual({
      target: 'music.room',
      volume: 1,
    });

    const none = setup({}, null, 2, {});
    none.service.handle({ gesture: 'left' });
    expect(none.views.at(-1)).toEqual({
      kind: 'volume',
      percent: null,
      detail: 'Ingen musikspelare',
    });
    const away = setup({}, null, 2, {
      'music.room': player({}, 'unavailable'),
    });
    away.service.handle({ gesture: 'left' });
    expect(away.views.at(-1)).toEqual({
      kind: 'volume',
      percent: null,
      detail: 'Musiken svarar inte',
    });
    expect(musicCalls(none.calls)).toEqual([]);
    expect(musicCalls(away.calls)).toEqual([]);
  });

  it('a press waits for a second one, then pauses what plays and plays again', () => {
    const dial = setup({}, null, 2, { 'music.room': player() });
    dial.service.handle({ gesture: 'press' });
    expect(dial.views).toEqual([]);
    dial.clock.advanceBy(299);
    expect(musicCalls(dial.calls)).toEqual([]);
    dial.clock.advanceBy(1);
    expect(dial.views.at(-1)).toEqual({
      kind: 'toast',
      title: 'Paus',
      detail: 'Bandet – Låten',
    });
    expect(musicCalls(dial.calls).map((call) => call.name)).toEqual([
      'music.pause',
    ]);
    // The player has not reported the pause yet: the dial's own last wish
    // decides what the next press does.
    dial.clock.advanceBy(500);
    dial.service.handle({ gesture: 'press' });
    dial.clock.advanceBy(300);
    expect(musicCalls(dial.calls).map((call) => call.name)).toEqual([
      'music.pause',
      'music.play',
    ]);
    expect(dial.views.at(-1)).toMatchObject({ title: 'Spelar' });
  });

  it("on the computer input a press follows the desktop player's playback", () => {
    const route = {
      active: true,
      deviceId: 'kuffe',
      playback: 'paused' as const,
      canPause: true,
      canResume: true,
      pending: false,
      lastCommand: null,
    };
    // The receiver plays its input on, while the desktop player is paused.
    const dial = setup(
      {},
      null,
      2,
      { 'music.room': player({ source: 'PC', title: null }) },
      { 'music.room': route },
    );
    dial.service.handle({ gesture: 'press' });
    dial.clock.advanceBy(300);
    expect(musicCalls(dial.calls).map((call) => call.name)).toEqual([
      'music.play',
    ]);
    expect(dial.views.at(-1)).toEqual({
      kind: 'toast',
      title: 'Spelar',
      detail: 'PC',
    });
  });

  it('a double press skips to the next track and plays or pauses nothing', () => {
    const dial = setup({}, null, 2, { 'music.room': player() });
    dial.service.handle({ gesture: 'press' });
    dial.clock.advanceBy(200);
    dial.service.handle({ gesture: 'press' });
    expect(musicCalls(dial.calls)).toEqual([
      {
        name: 'music.skipTrack',
        input: { target: 'music.room', step: 'next' },
        source: 'lugn.dial',
      },
    ]);
    expect(dial.views.at(-1)).toEqual({
      kind: 'toast',
      title: 'Nästa låt',
      detail: null,
    });
    dial.clock.advanceBy(1_000);
    expect(musicCalls(dial.calls)).toHaveLength(1);
  });

  it('press and turn sets the brightness; a long press drops a waiting press', async () => {
    const dial = setup({ 'lighting.desk': on(40) }, 'scene.focus_light', 2, {
      'music.room': player(),
    });
    dial.service.handle({ gesture: 'press_right' });
    expect(dial.views.at(-1)).toEqual({
      kind: 'brightness',
      percent: 45,
      lights: 1,
    });
    expect(dial.calls.map((call) => call.name)).toEqual(['lighting.setMany']);

    dial.service.handle({ gesture: 'press' });
    dial.service.handle({ gesture: 'long_press' });
    await dial.service.idle();
    dial.clock.advanceBy(1_000);
    expect(scenesSelected(dial.calls)).toEqual(['scene.dynamic']);
    expect(musicCalls(dial.calls)).toEqual([]);
  });

  it('shows a skip the player refuses', async () => {
    const dial = setup({}, null, 2, { 'music.room': player() });
    dial.refusing.add('music.skipTrack');
    dial.service.handle({ gesture: 'press' });
    dial.service.handle({ gesture: 'press' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(dial.views.at(-1)).toEqual({
      kind: 'toast',
      title: 'Går inte att byta låt',
      detail: null,
    });
    expect(dial.logs.at(-1)).toContain('music.skipTrack failed');
  });
});

describe('room dial through the real capability layer', () => {
  it('adjusts as a physical remote and toggles the room', async () => {
    const { clock, engine, capabilities } = engineSetup([
      'lighting.ceiling',
      'lighting.desk',
    ]);
    const service = new RoomDialService({
      clock,
      config: {
        layout: 'lights',
        volumeStep: 2,
        doublePressMs: 300,
        brightnessStep: 5,
        sceneDetentsPerStep: 2,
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
    clock.advanceBy(ROOM_DIAL_BRIGHTNESS_INTERVAL_MS);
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

  it("sends a turn with the dial's short fade and a scene with its usual one", async () => {
    const { clock, adapter, engine, capabilities } = engineSetup([
      'lighting.ceiling',
      'lighting.desk',
    ]);
    const service = new RoomDialService({
      clock,
      config: {
        layout: 'lights',
        volumeStep: 2,
        doublePressMs: 300,
        brightnessStep: 5,
        sceneDetentsPerStep: 2,
        pressScene: 'scene.dynamic',
        longPressScene: 'scene.dynamic',
      },
      capabilities,
      lighting: () => engine.state.lighting,
      scenes: () => Array.from(engine.scenes.values()),
    });
    await engine.activateScene('scene.dynamic', { type: 'user', id: 'test' });
    await flushAll(clock);
    const before = adapter.dispatched.length;
    service.handle({ gesture: 'right' });
    await service.idle();
    await flushAll(clock);
    const turn = adapter.dispatched.slice(before);
    expect(turn.map((command) => command.target)).toEqual(['lighting.desk']);
    expect(
      turn.every(
        (command) => command.transitionMs === 100 && !command.immediate,
      ),
    ).toBe(true);

    const afterTurn = adapter.dispatched.length;
    service.handle({ gesture: 'press' });
    await service.idle();
    await flushAll(clock);
    const scene = adapter.dispatched.slice(afterTurn);
    expect(scene.length).toBeGreaterThan(0);
    expect(
      scene.some(
        (command) =>
          command.immediate === true || command.transitionMs !== undefined,
      ),
    ).toBe(false);
    service.dispose();
    engine.dispose();
  });

  it('sends a turn immediate when its fade is 0', async () => {
    const lights = ['lighting.ceiling', 'lighting.desk'];
    const { clock, adapter, engine, capabilities } = engineSetup(lights, {
      dialTurnFadeMs: 0,
    });
    await engine.activateScene('scene.dynamic', { type: 'user', id: 'test' });
    await flushAll(clock);
    const before = adapter.dispatched.length;
    await capabilities.invoke(
      'lighting.setMany',
      { changes: [{ target: 'lighting.desk', values: { brightness: 60 } }] },
      {
        actor: { type: 'physical_remote', id: 'lamp15-dial' },
        source: 'lugn.dial',
        reason: dialTurnReason,
      },
    );
    const turn = adapter.dispatched.slice(before);
    expect(turn).toHaveLength(1);
    expect(turn[0]).toMatchObject({ immediate: true });
    expect(turn[0]).not.toHaveProperty('transitionMs');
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
