import { afterEach, describe, expect, it } from 'vitest';
import {
  SimulatedLightingAdapter,
  type LightingCommand,
} from '../src/adapters/simulated-lighting.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import type { LightingScene, LightingValues } from '../src/core/schemas.js';
import { flush } from './support/async.js';
import { presenceChanged } from './support/lighting.js';

/**
 * Randomised room visits against the real engine: presence that is occupied,
 * confirmed empty or unknown, scenes, hand adjustments from Lugn and from the
 * lamps themselves, slow lamps and lost feedback. The checks are the
 * continuity rules of docs/BEHAVIOR.md and docs/PRESENCE.md: an empty room is
 * dark, unknown presence never darkens it, the remembered look survives every
 * absence, and an occupied room converges on it.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const SEC = 1000;
const MIN = 60 * SEC;
const targets = ['lighting.desk', 'lighting.front', 'lighting.strip'];
const scenes: LightingScene[] = [
  {
    id: 'scene.cozy',
    name: 'Cozy',
    lighting: {
      'lighting.desk': { power: true, brightness: 30, colorTemperature: 2700 },
      'lighting.front': { power: true, brightness: 50, colorTemperature: 2700 },
      'lighting.strip': { power: false },
    },
  },
  {
    id: 'scene.work',
    name: 'Work',
    lighting: {
      'lighting.desk': { power: true, brightness: 90, colorTemperature: 4000 },
      'lighting.front': { power: true, brightness: 70, colorTemperature: 4000 },
      'lighting.strip': { power: true, brightness: 20, colorTemperature: 4000 },
    },
  },
];

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)]!,
  };
}

class SlowLamps extends SimulatedLightingAdapter {
  latency: Record<string, number> = {};
  override dispatch(command: LightingCommand): Promise<void> {
    this.feedbackDelayMs = this.latency[command.target] ?? 0;
    return super.dispatch(command);
  }
}

type Presence = 'occupied' | 'confirmed_empty' | 'unknown';

async function visit(seed: number, steps: number) {
  const random = rng(seed);
  const clock = new FakeClock(Date.parse('2026-11-22T18:00:00Z'));
  const adapter = new SlowLamps(clock);
  for (const target of targets)
    adapter.latency[target] = seed % 2 === 0 ? random.int(1200) : 0;
  const engine = new LugnEngine(clock, {
    deviceIds: targets,
    adapter,
    scenes,
    continuityMs: 10 * MIN,
  });
  cleanups.push(() => engine.dispose());
  const fire = async (call: () => Promise<unknown>) => {
    void call().catch(() => undefined);
    await flush(40);
  };
  const advance = async (ms: number) => {
    for (let left = ms; left > 0; left -= Math.min(left, 250)) {
      clock.advanceBy(Math.min(left, 250));
      await flush(40);
    }
  };
  const user = { type: 'user' as const, id: 'bruno' };
  const problems: string[] = [];
  let step = 'setup';
  let presence: Presence = 'occupied';
  /** Lamps a person switched on while the room was empty may stay on. */
  const litWhileEmpty = new Set<string>();
  /** Whether the room was ever confirmed empty since the last occupied. */
  let emptiedSinceOccupied = false;
  // Lamps are only ever switched off by the engine while the room is empty.
  const dispatch = adapter.dispatch.bind(adapter);
  adapter.dispatch = (command) => {
    if (
      presence === 'unknown' &&
      !emptiedSinceOccupied &&
      command.values.power === false &&
      engine.state.lighting.devices[command.target]!.effectiveDesired.power !==
        false
    )
      problems.push(`${step}: ${command.target} switched off while unknown`);
    return dispatch(command);
  };

  const setPresence = async (next: Presence) => {
    presence = next;
    if (next === 'occupied') {
      emptiedSinceOccupied = false;
      litWhileEmpty.clear();
    }
    if (next === 'confirmed_empty') emptiedSinceOccupied = true;
    await fire(() =>
      engine.handlePresence(
        presenceChanged(
          next,
          next === 'occupied' ? 1 : next === 'unknown' ? null : 0,
        ),
      ),
    );
  };

  await setPresence('occupied');
  await fire(() => engine.activateScene('scene.cozy', user));
  await advance(5 * SEC);

  const remembered = () =>
    JSON.stringify(
      targets.map((target) => [
        engine.state.lighting.currentScene,
        engine.state.lighting.devices[target]!.effectiveDesired,
      ]),
    );

  const actions: Array<[number, () => Promise<void>, string]> = [
    [
      12,
      () =>
        setPresence(
          random.pick(['occupied', 'occupied', 'confirmed_empty', 'unknown']),
        ),
      'presence',
    ],
    [
      5,
      () =>
        fire(() =>
          engine.activateScene(random.pick(['scene.cozy', 'scene.work']), user),
        ),
      'scene',
    ],
    [
      6,
      async () => {
        const target = random.pick(targets);
        const values: LightingValues =
          random.next() < 0.3
            ? { power: false }
            : { power: true, brightness: 5 + random.int(90) };
        if (presence !== 'occupied' && values.power === true)
          litWhileEmpty.add(target);
        if (values.power === false) litWhileEmpty.delete(target);
        await fire(() => engine.setLighting(target, values, { actor: user }));
      },
      'hand',
    ],
    [
      3,
      async () => {
        // A change made on the lamp itself (an app or a wall remote).
        const target = random.pick(targets);
        if (adapter.observed.get(target)?.power !== true) return;
        adapter.externalChange(target, { brightness: 5 + random.int(90) });
        await flush(40);
      },
      'lamp',
    ],
    [
      3,
      async () => {
        // The next command to a lamp is accepted but never reported back.
        adapter.ignoreNextForTargets.add(random.pick(targets));
      },
      'lost feedback',
    ],
    [
      30,
      () =>
        advance(random.pick([200, 900, 3 * SEC, 20 * SEC, 2 * MIN, 15 * MIN])),
      'time',
    ],
  ];
  const total = actions.reduce((sum, [weight]) => sum + weight, 0);

  for (let i = 0; i < steps; i++) {
    let roll = random.int(total);
    for (const [weight, act, name] of actions) {
      if (roll < weight) {
        step = `${i}:${name}`;
        const before = remembered();
        const wasPresence = presence;
        await act();
        // Presence alone never changes the remembered scene or adjustments.
        if (name === 'presence' && remembered() !== before)
          problems.push(
            `${step}: ${wasPresence} -> ${presence} changed the remembered look`,
          );
        break;
      }
      roll -= weight;
    }
  }

  // Leave the room and check it is dark, then come back and check it converges.
  step = 'leave';
  const before = remembered();
  if (presence !== 'occupied') await setPresence('occupied');
  await advance(2 * MIN);
  await setPresence('confirmed_empty');
  await advance(2 * MIN);
  for (const target of targets)
    if (
      adapter.observed.get(target)?.power === true &&
      !litWhileEmpty.has(target)
    )
      problems.push(`${target} is lit in the empty room`);
  step = 'return';
  await setPresence('occupied');
  await advance(3 * MIN);
  if (remembered() !== before)
    problems.push('the visit changed the remembered look');
  for (const target of targets) {
    const device = engine.state.lighting.devices[target]!;
    const desired = device.effectiveDesired;
    const observed = adapter.observed.get(target) ?? {};
    if (device.availability === 'unavailable') continue;
    if (desired.power === false) {
      if (observed.power !== false)
        problems.push(`${target} should be off: ${JSON.stringify(observed)}`);
      continue;
    }
    for (const key of ['power', 'brightness', 'colorTemperature'] as const)
      if (
        desired[key] !== undefined &&
        JSON.stringify(desired[key]) !== JSON.stringify(observed[key])
      )
        problems.push(
          `${target}.${key} desired ${JSON.stringify(desired[key])} observed ${JSON.stringify(observed[key])}`,
        );
  }
  return problems;
}

describe('room presence randomised visits', () => {
  const count = Number(process.env['LUGN_FUZZ_SEEDS'] ?? 12);
  const base = Number(process.env['LUGN_FUZZ_BASE'] ?? 1);
  const seeds = Array.from({ length: count }, (_, i) => base + i);
  it.each(seeds)(
    'seed %i keeps continuity and converges',
    async (seed) => {
      expect(await visit(seed, 120)).toEqual([]);
    },
    60_000,
  );
});
