import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { ContextFusionService } from '../src/application/context-fusion-service.js';
import {
  DynamicLightingController,
  type PaletteSource,
} from '../src/application/dynamic-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import { DynamicLightingConfigSchema } from '../src/core/dynamic-lighting.js';
import type { ContextSource } from '../src/core/context-fusion.js';
import type { LightingScene } from '../src/core/schemas.js';
import { config, observation, SECOND } from './support/context-fusion.js';
import type { DeviceSpec } from './support/context-fusion.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const flush = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};

const targets = ['lighting.ceiling', 'lighting.desk', 'lighting.strip'];
const adaptive: LightingScene = {
  id: 'scene.adaptive',
  name: 'Dynamisk',
  dynamic: 'adaptive',
  lighting: Object.fromEntries(
    targets.map((target) => [
      target,
      { power: true, brightness: 40, colorTemperature: 2700 },
    ]),
  ),
};
const idlePalette: PaletteSource = {
  current: () => ({ playing: false, palette: [] }),
  subscribe: () => () => undefined,
};
const user = { type: 'user' as const, id: 'tester' };

type Mode = 'none' | 'shadow' | 'active';

/**
 * `none` is a runtime without `contextFusion`: no service, no option. The
 * dynamic lighting config always names the laptop, so the legacy choice and the
 * fused choice differ and can be told apart.
 */
async function fixture(mode: Mode, dynamic: Record<string, unknown> = {}) {
  const clock = new FakeClock(Date.parse('2026-12-06T12:00:00Z'));
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, {
    deviceIds: targets,
    adapter,
    scenes: [adaptive],
  });
  cleanups.push(() => engine.dispose());
  await engine.handleHomePresence('home');
  await engine.handlePresence({
    type: 'presence.changed',
    presence: 'occupied',
    personCount: 1,
  });
  const service =
    mode === 'none'
      ? undefined
      : new ContextFusionService({
          clock,
          engine,
          config: config({ mode }),
        });
  if (service) cleanups.push(() => service.dispose());
  const controller = new DynamicLightingController({
    clock,
    engine,
    palette: idlePalette,
    config: DynamicLightingConfigSchema.parse({
      targets: {
        'lighting.ceiling': 'main',
        'lighting.desk': 'desk',
        'lighting.strip': 'accent',
      },
      computerDeviceId: 'laptop',
      settleMs: 4000,
      minChangeIntervalMs: 1000,
      glide: { enabled: false },
      ...dynamic,
    }),
    ...(service && mode === 'active' ? { context: service } : {}),
  });
  cleanups.push(() => controller.dispose());
  const computer = (id: 'desktop' | 'laptop', spec: DeviceSpec) =>
    engine.acceptComputerObservation(observation(id, spec, clock.now()));
  // Step a second at a time so the controller's asynchronous evaluations run
  // between the clock's timers, as they do in the real process.
  const advance = async (ms: number) => {
    for (let left = ms; left > 0; left -= SECOND) {
      clock.advanceBy(Math.min(SECOND, left));
      await flush();
    }
  };
  const desired = (target: string) =>
    engine.state.lighting.devices[target]!.effectiveDesired;
  return {
    clock,
    adapter,
    engine,
    service,
    controller,
    computer,
    advance,
    desired,
  };
}

/** The desktop watches a full-screen film while the laptop is used for work. */
const filmOnDesktop: DeviceSpec = {
  activity: 'video',
  fullscreen: true,
  inputAgeMs: 1000,
  media: 'video',
  audio: true,
};
const workOnLaptop: DeviceSpec = { activity: 'desktop', inputAgeMs: 1000 };

describe('Dynamisk with fused context', () => {
  it('without fusion follows the configured computer exactly as before', async () => {
    const f = await fixture('none');
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(10 * SECOND);
    // The laptop is configured, so the film on the desktop is not what drives.
    expect(f.controller.snapshot().situation).toBe('desk');
    expect(f.desired('lighting.desk').power).toBe(true);
  });

  it('is indistinguishable from a runtime without fusion while in shadow mode', async () => {
    const run = async (mode: Mode) => {
      const f = await fixture(mode);
      f.computer('desktop', filmOnDesktop);
      f.computer('laptop', workOnLaptop);
      await f.engine.activateScene('scene.adaptive', user);
      await f.advance(10 * SECOND);
      f.computer('laptop', {
        ...workOnLaptop,
        idle: true,
        inputAgeMs: 600_000,
      });
      await f.advance(30 * SECOND);
      f.computer('laptop', { ...workOnLaptop, locked: true });
      await f.advance(30 * SECOND);
      return {
        commands: f.adapter.dispatched.map(({ target, values }) => ({
          target,
          values,
        })),
        status: f.controller.snapshot(),
        lamps: targets.map((target) => f.desired(target)),
      };
    };
    const none = await run('none');
    expect(none.commands.length).toBeGreaterThan(0);
    expect(await run('shadow')).toEqual(none);
  });

  it('never reads published context unless it is given a context source', async () => {
    const f = await fixture('none');
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    // Someone publishes a context naming the desktop as primary.
    f.engine.acceptContext({
      mode: 'active',
      estimate: {
        at: f.clock.now(),
        inRoom: { level: 'present', score: 3, evidence: [], conflicts: [] },
        activities: [],
        primaryDeviceId: 'desktop',
        devices: {},
        reasons: [],
      },
    });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(10 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('in shadow mode publishes context but still follows the configured computer', async () => {
    const f = await fixture('shadow');
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(15 * SECOND);
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('desktop');
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('in active mode picks the desktop over the laptop', async () => {
    const f = await fixture('active');
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(15 * SECOND);
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('desktop');
    expect(f.controller.snapshot().situation).toBe('cinema');
    expect(f.desired('lighting.desk').power).toBe(false);
  });

  it('falls back to the configured computer while the fused context names nobody', async () => {
    const f = await fixture('active');
    f.computer('laptop', { ...workOnLaptop, locked: true });
    f.computer('desktop', { ...filmOnDesktop, locked: true });
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(15 * SECOND);
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBeNull();
    // The legacy choice is the locked laptop: the lounge look.
    expect(f.controller.snapshot().situation).toBe('lounge');
  });

  it('keeps the primary for a grace period when it goes offline, then falls back', async () => {
    const f = await fixture('active');
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(15 * SECOND);
    expect(f.controller.snapshot().situation).toBe('cinema');
    f.computer('desktop', { availability: 'offline', freshness: 'stale' });
    await f.advance(6 * SECOND);
    // The fused context still names the desktop for a while...
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('desktop');
    // ...and the controller keeps it as the driver instead of handing the
    // lamps to the laptop: there is no fresh reading, so nothing is claimed.
    expect(f.controller.snapshot().situation).toBe('unknown');
    await f.advance(30 * SECOND);
    f.computer('laptop', workOnLaptop);
    await f.advance(6 * SECOND);
    expect(f.controller.snapshot().situation).toBe('desk');
  });

  it('never hands the lamps to the fallback computer while the primary flaps', async () => {
    const f = await fixture('active');
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(15 * SECOND);
    const seen = new Set<string | null>();
    for (let round = 0; round < 4; round += 1) {
      f.computer('desktop', { availability: 'offline', freshness: 'stale' });
      await f.advance(8 * SECOND);
      seen.add(f.controller.snapshot().situation);
      f.computer('desktop', filmOnDesktop);
      f.computer('laptop', workOnLaptop);
      await f.advance(8 * SECOND);
      seen.add(f.controller.snapshot().situation);
    }
    expect(seen).not.toContain('desk');
    expect(f.controller.snapshot().situation).toBe('cinema');
  });

  it('keeps the idle clock of the primary across a short drop-out', async () => {
    // A television-like desktop: music keeps it the primary while it is idle.
    const idleMusic: DeviceSpec = {
      activity: 'music',
      media: 'music',
      idle: true,
    };
    const f = await fixture('active', { idleAfterMs: 30_000 });
    const refresh = () => f.computer('desktop', idleMusic);
    refresh();
    await f.engine.activateScene('scene.adaptive', user);
    for (let i = 0; i < 20; i += 1) {
      refresh();
      await f.advance(SECOND);
    }
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('desktop');
    f.computer('desktop', { availability: 'offline', freshness: 'stale' });
    await f.advance(10 * SECOND);
    // The desktop has now been idle for 30 s in all, one way or the other.
    for (let i = 0; i < 15; i += 1) {
      refresh();
      await f.advance(SECOND);
    }
    expect(f.controller.snapshot().reason).toBe('computer_idle');
  });

  it('follows the primary device when it changes, after the fusion dwell', async () => {
    const f = await fixture('active');
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(10 * SECOND);
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('laptop');
    f.computer('laptop', workOnLaptop);
    f.computer('desktop', filmOnDesktop);
    await f.advance(5 * SECOND);
    // A new challenger must lead for 12 s before it drives.
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('laptop');
    expect(f.controller.snapshot().situation).toBe('desk');
    await f.advance(10 * SECOND);
    f.computer('laptop', workOnLaptop);
    f.computer('desktop', filmOnDesktop);
    await f.advance(10 * SECOND);
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('desktop');
    expect(f.controller.snapshot().situation).toBe('cinema');
  });

  it('keeps respecting a hand adjustment while the primary device changes', async () => {
    const f = await fixture('active');
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(10 * SECOND);
    await f.engine.setLighting(
      'lighting.desk',
      { power: true, brightness: 90 },
      { actor: user },
    );
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    await f.advance(20 * SECOND);
    f.computer('desktop', filmOnDesktop);
    f.computer('laptop', workOnLaptop);
    await f.advance(20 * SECOND);
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBe('desktop');
    expect(f.controller.snapshot().situation).toBe('cinema');
    // Cinema would switch the desk lamp off; the hand adjustment wins.
    expect(f.desired('lighting.desk')).toMatchObject({
      power: true,
      brightness: 90,
    });
    expect(f.controller.snapshot().heldByUser).toContain('lighting.desk');
  });

  it('wakes the controller when the context changes without any other event', async () => {
    const f = await fixture('active');
    const source = f.service as ContextSource;
    let notified = 0;
    source.subscribe(() => (notified += 1));
    f.computer('laptop', workOnLaptop);
    await f.engine.activateScene('scene.adaptive', user);
    await f.advance(10 * SECOND);
    expect(notified).toBeGreaterThan(0);
  });
});
