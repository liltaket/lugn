import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LugnEngine } from '../src/application/lugn-engine.js';
import type { GoveeControlServerOptions } from '../src/runtime/govee-control-server.js';
import { deferred } from './support/async.js';
import { goveeSocketEngine, presence } from './support/govee-engine.js';

const user = { type: 'user' as const };
const lamp = (engine: LugnEngine, id: string) =>
  engine.state.lighting.devices[id];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('Govee effects through the real socket', () => {
  const target = 'lighting.govee_ceiling';
  const capabilities = {
    [target]: {
      effects: ['Aurora', 'Forest'],
      zones: true,
      colorTemperature: { min: 2700, max: 6500 },
    },
  };

  it('rotates through the real socket without repeating baseline and drains an in-flight tick before white/OFF', async () => {
    const effects: string[] = [];
    const controlIds: string[] = [];
    const modeOnlyFlags: Array<true | undefined> = [];
    const entered = deferred();
    const blocked = deferred();
    let blockNext = false;
    const { clock, ordinary, engine } = await goveeSocketEngine({
      capabilities,
      cleanups,
      scenes: [
        {
          id: 'scene.party',
          name: 'Party',
          lighting: { [target]: { power: true, brightness: 25 } },
          govee: {
            [target]: {
              rotation: { effects: ['Aurora', 'Forest'], intervalSeconds: 15 },
            },
          },
        },
      ],
      apply: async (request, guard) => {
        if (blockNext) {
          blockNext = false;
          entered.resolve();
          await blocked.promise;
        }
        await guard();
        effects.push(request.effect!);
        controlIds.push(request.controlId);
        modeOnlyFlags.push(request.modeOnly);
        return { transport: 'lan', effect: 'udp_sent' };
      },
    });
    await engine.activateScene('scene.party', user);
    const baselineCount = ordinary.dispatched.length;
    clock.advanceBy(15_000);
    await vi.waitFor(() => {
      expect(effects).toEqual(['Aurora', 'Forest']);
      expect(lamp(engine, target)?.govee?.status).toBe('sent');
    });
    clock.advanceBy(15_000);
    await vi.waitFor(() => {
      expect(effects).toEqual(['Aurora', 'Forest', 'Aurora']);
      expect(lamp(engine, target)?.govee?.status).toBe('sent');
    });
    expect(new Set(controlIds).size).toBe(3);
    expect(modeOnlyFlags).toEqual([undefined, true, true]);
    expect(ordinary.dispatched).toHaveLength(baselineCount);

    blockNext = true;
    clock.advanceBy(15_000);
    await entered.promise;
    const white = engine.setLighting(
      target,
      { power: true, colorTemperature: 4000 },
      { actor: user, reason: 'Manual white wins over a pending rotation' },
    );
    blocked.resolve();
    await white;
    clock.advanceBy(120_000);
    expect(effects).toEqual(['Aurora', 'Forest', 'Aurora']);
    expect(ordinary.observed.get(target)?.colorTemperature).toBe(4000);

    await engine.activateScene('scene.party', user);
    expect(effects.at(-1)).toBe('Aurora');
    const count = effects.length;
    await engine.setLighting(target, { power: false }, { actor: user });
    clock.advanceBy(120_000);
    expect(effects).toHaveLength(count);
    expect(ordinary.observed.get(target)?.power).toBe(false);
    expect(lamp(engine, target)?.govee).toBeUndefined();
  });

  it('runs engine -> actual socket client/server -> fake device, including rapid effect/white/effect and drained OFF', async () => {
    const events: string[] = [];
    const blocked = deferred();
    const entered = deferred();
    let blockNext = false;
    const { ordinary, engine } = await goveeSocketEngine({
      capabilities,
      cleanups,
      scenes: [
        {
          id: 'scene.ring',
          name: 'Ring',
          lighting: { [target]: { power: true, brightness: 20 } },
          govee: {
            [target]: { effect: 'Aurora', zones: { main: false, ring: true } },
          },
        },
        {
          id: 'scene.white',
          name: 'White',
          lighting: {
            [target]: { power: true, brightness: 30, colorTemperature: 4000 },
          },
        },
        {
          id: 'scene.both',
          name: 'Both',
          lighting: { [target]: { power: true, brightness: 30 } },
          govee: {
            [target]: { effect: 'Forest', zones: { main: true, ring: true } },
          },
        },
      ],
      apply: async (request, guard) => {
        await guard();
        events.push(`effect:${request.effect ?? 'static'}`);
        if (blockNext) {
          blockNext = false;
          entered.resolve();
          await blocked.promise;
        }
        if (request.zones) {
          // Fake device mirrors the required transport ordering, with guard before every write.
          for (const value of [true, false])
            for (const zone of ['main', 'ring'] as const)
              if (request.zones[zone] === value) {
                await guard();
                events.push(`${zone}:${value}`);
              }
        }
        return {
          transport: 'mixed',
          ...(request.effect ? { effect: 'udp_sent' } : {}),
          ...(request.zones ? { zones: 'cloud_accepted' } : {}),
        };
      },
    });
    const dispatch = ordinary.dispatch.bind(ordinary);
    ordinary.dispatch = async (command) => {
      events.push(
        `ordinary:${command.values.power === false ? 'off' : (command.values.colorTemperature ?? 'baseline')}`,
      );
      await dispatch(command);
    };
    await engine.activateScene('scene.ring', user);
    expect(events.slice(-4)).toEqual([
      'ordinary:baseline',
      'effect:Aurora',
      'ring:true',
      'main:false',
    ]);
    await engine.activateScene('scene.white', user);
    expect(events.at(-1)).toBe('ordinary:4000');
    await engine.activateScene('scene.both', user);
    expect(events.slice(-4)).toEqual([
      'ordinary:baseline',
      'effect:Forest',
      'main:true',
      'ring:true',
    ]);
    blockNext = true;
    const old = engine.activateScene('scene.ring', user);
    await entered.promise;
    const cut = events.length;
    const off = presence(engine, 'confirmed_empty');
    expect(lamp(engine, target)?.govee?.controlId).toBeUndefined();
    blocked.resolve();
    await Promise.all([old, off]);
    expect(events.slice(cut)).toContain('ordinary:off');
    expect(
      events
        .slice(cut)
        .some((event) => event === 'ring:true' || event === 'main:true'),
    ).toBe(false);
    expect(ordinary.observed.get(target)?.power).toBe(false);
  });
});

describe('Govee static reset through the real socket', () => {
  const target = 'lighting.desk';

  async function fixture() {
    // Reproduce H600D: Matter reports white correctly but leaves the vendor scene running.
    const physical = { mode: 'Party' };
    const requests: unknown[] = [];
    const entered = deferred(),
      blocked = deferred();
    let blockNext = false;
    const apply: GoveeControlServerOptions['apply'] = async (
      request,
      guard,
    ) => {
      requests.push(request);
      if (request.staticColor && blockNext) {
        blockNext = false;
        entered.resolve();
        await blocked.promise;
      }
      await guard();
      if (request.effect) physical.mode = request.effect;
      if (request.staticColor)
        physical.mode = request.staticColor.rgb
          ? 'rgb:' + request.staticColor.rgb.join(',')
          : 'white:' + request.staticColor.colorTemperature;
      return {
        transport: 'platform',
        ...(request.effect ? { effect: 'cloud_accepted' } : {}),
        ...(request.staticColor ? { staticColor: 'cloud_accepted' } : {}),
      };
    };
    const { engine, ordinary } = await goveeSocketEngine({
      capabilities: {
        [target]: {
          effects: ['Party'],
          zones: false,
          staticColor: true,
          colorTemperature: { min: 2700, max: 6500 },
        },
      },
      cleanups,
      apply,
      scenes: [
        {
          id: 'scene.party',
          name: 'Party',
          lighting: { [target]: { power: true, brightness: 35 } },
          govee: { [target]: { effect: 'Party' } },
        },
        {
          id: 'scene.focus',
          name: 'Focus',
          lighting: {
            [target]: { power: true, brightness: 100, colorTemperature: 4000 },
          },
        },
        {
          id: 'scene.off',
          name: 'Off',
          lighting: { [target]: { power: false } },
        },
      ],
    });
    return {
      engine,
      ordinary,
      physical,
      requests,
      entered,
      blocked,
      block: () => {
        blockNext = true;
      },
    };
  }

  it('clears the vendor scene through the real socket on Party -> Focus, after Matter baseline', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.party', user);
    expect(f.physical.mode).toBe('Party');
    await f.engine.activateScene('scene.focus', user);
    expect(f.ordinary.observed.get(target)).toMatchObject({
      power: true,
      brightness: 100,
      colorTemperature: 4000,
    });
    expect(f.physical.mode).toBe('white:4000');
    expect(f.requests.at(-1)).toMatchObject({
      staticColor: { colorTemperature: 4000 },
    });
    expect(lamp(f.engine, target)?.govee).toBeUndefined();
    const id = lamp(f.engine, target)?.goveeStaticControlId;
    expect(id).toBeTruthy();
    expect(JSON.stringify(f.engine.getLightingIntentSnapshot())).not.toContain(
      id!,
    );
  });

  it('resets retained firmware scenes with no in-memory history, including OFF -> Focus and RGB', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.off', user);
    expect(f.requests).toHaveLength(0);
    // A fresh process/adapter has never sent Party, but the bulb still remembers it.
    expect(f.physical.mode).toBe('Party');
    await f.engine.activateScene('scene.focus', user);
    expect(f.physical.mode).toBe('white:4000');
    await f.engine.setLighting(target, { rgb: [1, 2, 3] }, { actor: user });
    expect(f.physical.mode).toBe('rgb:1,2,3');
    await f.engine.setLighting(target, { brightness: 50 }, { actor: user });
    expect(f.physical.mode).toBe('rgb:1,2,3');
  });

  it('resets an explicit Focus selection even when Matter already claims all requested values', async () => {
    const f = await fixture();
    f.ordinary.externalChange(target, {
      power: true,
      brightness: 100,
      colorTemperature: 4000,
    });
    expect(f.physical.mode).toBe('Party');
    await f.engine.activateScene('scene.focus', user);
    expect(f.physical.mode).toBe('white:4000');
    f.physical.mode = 'Party';
    await f.engine.reapplyScene(user);
    expect(f.physical.mode).toBe('white:4000');
  });

  it('does not apply old white after a genuine external RGB takeover', async () => {
    const f = await fixture();
    f.block();
    const white = f.engine.activateScene('scene.focus', user);
    await f.entered.promise;
    f.physical.mode = 'rgb:1,2,3';
    f.ordinary.externalChange(target, { rgb: [1, 2, 3] });
    expect(lamp(f.engine, target)?.goveeStaticControlId).toBeUndefined();
    expect(lamp(f.engine, target)?.effectiveDesired.rgb).toEqual([1, 2, 3]);
    f.blocked.resolve();
    await white;
    expect(f.physical.mode).toBe('rgb:1,2,3');
  });

  it.each(['off', 'exit'] as const)(
    'revokes a blocked static reset synchronously on %s and drains before OFF',
    async (kind) => {
      const f = await fixture();
      await f.engine.activateScene('scene.party', user);
      f.block();
      const white = f.engine.activateScene('scene.focus', user);
      await f.entered.promise;
      expect(lamp(f.engine, target)?.goveeStaticControlId).toBeTruthy();
      const off =
        kind === 'off'
          ? f.engine.setLighting(target, { power: false }, { actor: user })
          : presence(f.engine, 'confirmed_empty');
      expect(lamp(f.engine, target)?.goveeStaticControlId).toBeUndefined();
      f.blocked.resolve();
      await Promise.all([white, off]);
      expect(f.physical.mode).toBe('Party');
      expect(f.ordinary.observed.get(target)?.power).toBe(false);
    },
  );

  it('sends the vendor reset once per colour, not with every brightness change', async () => {
    const f = await fixture();
    const resets = () =>
      f.requests.filter((request) =>
        Object.hasOwn(request as object, 'staticColor'),
      ).length;
    await f.engine.activateScene('scene.focus', user);
    expect(resets()).toBe(1);
    // A dial turn: brightness only, the delivered white stays.
    for (const brightness of [90, 80, 70])
      await f.engine.setLighting(target, { brightness }, { actor: user });
    expect(resets()).toBe(1);
    expect(f.ordinary.observed.get(target)?.brightness).toBe(70);
    // A new colour resets the vendor mode again.
    await f.engine.setLighting(
      target,
      { colorTemperature: 3000 },
      { actor: user },
    );
    expect(resets()).toBe(2);
    expect(f.physical.mode).toBe('white:3000');
    // An explicit scene always resets, even with the same white.
    f.physical.mode = 'Party';
    await f.engine.activateScene('scene.focus', user);
    expect(resets()).toBe(3);
    expect(f.physical.mode).toBe('white:4000');
  });

  it('resets again after a report shows another colour', async () => {
    const f = await fixture();
    await f.engine.activateScene('scene.focus', user);
    await f.engine.setLighting(target, { brightness: 80 }, { actor: user });
    const before = f.requests.length;
    // Another app changes the colour and leaves a vendor scene running.
    f.ordinary.externalChange(target, { colorTemperature: 6000 });
    f.physical.mode = 'Party';
    await f.engine.setLighting(
      target,
      { colorTemperature: 4000 },
      { actor: user },
    );
    expect(f.requests.length).toBe(before + 1);
    expect(f.physical.mode).toBe('white:4000');
    // Reports of the delivered white itself keep it.
    f.ordinary.externalChange(target, { colorTemperature: 4020 });
    await f.engine.setLighting(target, { brightness: 60 }, { actor: user });
    expect(f.requests.length).toBe(before + 1);
  });
});
