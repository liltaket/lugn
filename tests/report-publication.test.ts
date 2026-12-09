import { describe, expect, it } from 'vitest';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import type { StateUpdate } from '../src/core/schemas.js';

const targets = ['lighting.a', 'lighting.b', 'lighting.c'];

async function fixture(reportPublicationIntervalMs: number) {
  const clock = new FakeClock(1_000);
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, {
    adapter,
    deviceIds: targets,
    reportPublicationIntervalMs,
    scenes: [
      {
        id: 'scene.on',
        name: 'On',
        lighting: Object.fromEntries(
          targets.map((target) => [target, { power: true, brightness: 50 }]),
        ),
      },
    ],
  });
  await engine.handlePresence({
    type: 'presence.changed',
    presence: 'occupied',
  });
  await engine.activateScene('scene.on', { type: 'user' });
  clock.advanceBy(1_000);
  const updates: Array<Readonly<StateUpdate>> = [];
  engine.stream.subscribe((update) => updates.push(update));
  return { clock, adapter, engine, updates };
}

describe('lamp report publications', () => {
  it('publish each report at once without an interval', async () => {
    const f = await fixture(0);
    for (const target of targets)
      f.adapter.externalChange(target, { brightness: 20 });
    expect(f.updates).toHaveLength(3);
  });

  it('share one publication per interval, with every report in it', async () => {
    const f = await fixture(100);
    // Nothing published for a while: the first report goes out at once.
    f.adapter.externalChange('lighting.a', { brightness: 20 });
    expect(f.updates).toHaveLength(1);
    f.clock.advanceBy(10);
    f.adapter.externalChange('lighting.b', { brightness: 30 });
    f.clock.advanceBy(10);
    f.adapter.externalChange('lighting.c', { brightness: 40 });
    // The engine has acted on both; only their publication waits.
    expect(f.engine.state.lighting.devices['lighting.c']?.observed).toEqual(
      expect.objectContaining({ brightness: 40 }),
    );
    expect(f.updates).toHaveLength(1);
    f.clock.advanceBy(79);
    expect(f.updates).toHaveLength(1);
    f.clock.advanceBy(1);
    expect(f.updates).toHaveLength(2);
    const devices = f.updates[1]!.patch.lighting!.devices;
    expect(devices['lighting.b']?.observed.brightness).toBe(30);
    expect(devices['lighting.c']?.observed.brightness).toBe(40);
    // Revisions stay contiguous for clients that resume.
    expect(f.updates[1]!.revision).toBe(f.updates[0]!.revision + 1);
  });

  it('go out with any other publication that comes first', async () => {
    const f = await fixture(100);
    f.adapter.externalChange('lighting.a', { brightness: 20 });
    f.adapter.externalChange('lighting.b', { brightness: 30 });
    expect(f.updates).toHaveLength(1);
    await f.engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 2,
    });
    const carried = f.updates.find(
      (update) =>
        update.patch.lighting?.devices['lighting.b']?.observed.brightness ===
        30,
    );
    expect(carried).toBeDefined();
    expect(carried!.domains).toContain('presence');
    const count = f.updates.length;
    f.clock.advanceBy(200);
    // Nothing was left for the interval's end.
    expect(f.updates).toHaveLength(count);
  });

  it('are dropped with the engine', async () => {
    const f = await fixture(100);
    f.adapter.externalChange('lighting.a', { brightness: 20 });
    f.adapter.externalChange('lighting.b', { brightness: 30 });
    f.engine.dispose();
    f.clock.advanceBy(200);
    expect(f.updates).toHaveLength(1);
  });
});
