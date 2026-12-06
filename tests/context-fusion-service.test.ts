import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedLightingAdapter } from '../src/adapters/simulated-lighting.js';
import { ContextFusionService } from '../src/application/context-fusion-service.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock, type Clock, type TimerHandle } from '../src/core/clock.js';
import {
  ContextFusionConfigSchema,
  type Evidence,
  type ExternalEvidenceSource,
} from '../src/core/context-fusion.js';
import { applyStateUpdate } from '../src/core/event-stream.js';
import { displayState } from '../src/runtime/display-state.js';
import {
  RoomStateSchema,
  StateUpdateSchema,
  type StateUpdate,
} from '../src/core/schemas.js';
import {
  config,
  observation,
  SECOND,
  type DeviceSpec,
} from './support/context-fusion.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const targets = ['lighting.ceiling', 'lighting.desk'];

/** Counts the timers the service itself holds, apart from the engine's own. */
class TrackedClock implements Clock {
  readonly live = new Set<TimerHandle>();
  constructor(private readonly inner: FakeClock) {}
  now = () => this.inner.now();
  monotonicNow = () => this.inner.monotonicNow();
  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const handle = this.inner.setTimeout(() => {
      this.live.delete(handle);
      callback();
    }, delayMs);
    this.live.add(handle);
    return handle;
  }
  clearTimeout(handle: TimerHandle): void {
    this.live.delete(handle);
    this.inner.clearTimeout(handle);
  }
}

async function fixture(
  over: {
    mode?: 'shadow' | 'active' | 'off';
    external?: ExternalEvidenceSource[];
    onError?: (line: string) => void;
  } = {},
) {
  const clock = new FakeClock(Date.parse('2026-12-06T12:00:00Z'));
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, {
    deviceIds: targets,
    adapter,
    scenes: [],
  });
  cleanups.push(() => engine.dispose());
  await engine.handleHomePresence('home');
  const updates: StateUpdate[] = [];
  engine.stream.subscribe((update) => updates.push(update));
  const tracked = new TrackedClock(clock);
  const lines: string[] = [];
  const service = new ContextFusionService({
    clock: tracked,
    engine,
    config: config({ mode: over.mode ?? 'shadow' }),
    ...(over.external ? { external: over.external } : {}),
    onChange: (line) => lines.push(line),
    ...(over.onError ? { onError: over.onError } : {}),
  });
  cleanups.push(() => service.dispose());
  await flush();
  const computer = (id: 'desktop' | 'laptop', spec: DeviceSpec) =>
    engine.acceptComputerObservation(observation(id, spec, clock.now()));
  const presence = (value: 'occupied' | 'confirmed_empty') =>
    engine.handlePresence({
      type: 'presence.changed',
      presence: value,
      ...(value === 'occupied' ? { personCount: 1 } : {}),
    });
  const advance = async (ms: number) => {
    clock.advanceBy(ms);
    await flush();
  };
  return {
    clock,
    adapter,
    engine,
    service,
    updates,
    lines,
    computer,
    presence,
    advance,
    timers: () => tracked.live.size,
  };
}

describe('context fusion service', () => {
  it('publishes an initial context and then follows computer and presence events', async () => {
    const f = await fixture();
    expect(f.engine.state.context.mode).toBe('shadow');
    expect(f.engine.state.context.estimate?.inRoom.level).toBe('unknown');

    await f.presence('occupied');
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    await f.advance(3 * SECOND);
    const estimate = f.engine.state.context.estimate!;
    expect(estimate.inRoom.level).toBe('present');
    expect(estimate.primaryDeviceId).toBe('desktop');
    expect(estimate.devices['desktop']?.state).toBe('active');
    expect(f.service.current()).toEqual(estimate);
    expect(RoomStateSchema.safeParse(f.engine.state).success).toBe(true);
  });

  it('keeps current() equal to state.context when publishing throws, and retries', async () => {
    const errors: string[] = [];
    const f = await fixture({ onError: (line) => errors.push(line) });
    const accept = vi.spyOn(f.engine, 'acceptContext');
    accept.mockImplementationOnce(() => {
      throw new Error('schema rejected');
    });
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    expect(errors.join(' ')).toContain('schema rejected');
    // What the service reports is what the room state holds, not the estimate
    // it failed to publish.
    expect(f.service.current()).toEqual(f.engine.state.context.estimate);
    expect(f.service.current()?.devices['desktop']?.state).not.toBe('active');
    // The next event is not mistaken for "nothing changed since the last
    // publication": the estimate is published then.
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    expect(f.engine.state.context.estimate?.devices['desktop']?.state).toBe(
      'active',
    );
    expect(f.service.current()).toEqual(f.engine.state.context.estimate);
  });

  it('reaches the Hub payload and the state snapshot unchanged', async () => {
    const f = await fixture();
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    expect(displayState(f.engine.state).context).toEqual(
      f.engine.state.context,
    );
    expect(f.engine.stream.resume(null, f.engine.state)).toMatchObject({
      kind: 'snapshot',
      state: { context: f.engine.state.context },
    });
  });

  it('publishes a context patch that replays like computer patches', async () => {
    const f = await fixture();
    const before = structuredClone(f.engine.state);
    f.updates.length = 0;
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    const patches = f.updates.filter((u) => u.domains.includes('context'));
    expect(patches).toHaveLength(1);
    expect(patches[0]!.domains).toEqual(['context']);
    expect(Object.keys(patches[0]!.patch)).toEqual(['context']);
    expect(StateUpdateSchema.safeParse(patches[0]).success).toBe(true);
    // The previous state plus the stream's patches is the engine's state.
    let replayed = before;
    for (const update of f.updates)
      replayed = applyStateUpdate(replayed, update);
    expect(replayed.context).toEqual(f.engine.state.context);
    expect(replayed.computer).toEqual(f.engine.state.computer);
    expect(
      f.engine.stream.resume(before.revision, f.engine.state),
    ).toMatchObject({
      kind: 'updates',
    });
  });

  it('sends no command and changes no presence, lighting or music state', async () => {
    const f = await fixture();
    await f.presence('occupied');
    const presence = structuredClone(f.engine.state.presence);
    const lighting = structuredClone(f.engine.state.lighting);
    const music = structuredClone(f.engine.state.music);
    const sent = f.adapter.dispatched.length;
    f.computer('desktop', {
      inputAgeMs: 500,
      activity: 'gaming',
      fullscreen: true,
    });
    f.computer('laptop', { inputAgeMs: 500 });
    await f.advance(2 * 60 * SECOND);
    f.computer('desktop', { locked: true });
    await f.advance(2 * 60 * SECOND);
    expect(f.engine.state.context.estimate).not.toBeNull();
    expect(f.engine.state.presence).toEqual(presence);
    expect(f.engine.state.lighting).toEqual(lighting);
    expect(f.engine.state.music).toEqual(music);
    expect(f.adapter.dispatched.length).toBe(sent);
    expect(f.engine.state.commands).toEqual([]);
  });

  it('keeps the sensor authoritative: an empty room stays empty for the engine whatever the computers say', async () => {
    const f = await fixture();
    await f.presence('occupied');
    await f.presence('confirmed_empty');
    f.computer('desktop', { inputAgeMs: 100 });
    await f.advance(10 * SECOND);
    expect(f.engine.state.presence.state).toBe('confirmed_empty');
    expect(f.engine.state.context.estimate?.inRoom.conflicts).toContain(
      'sensor_empty_desk_input',
    );
  });

  it('makes one publication for a burst of events in one turn', async () => {
    const f = await fixture();
    f.updates.length = 0;
    f.computer('desktop', { inputAgeMs: 500 });
    f.computer('desktop', { inputAgeMs: 400 });
    f.computer('laptop', { inputAgeMs: 400 });
    await f.presence('occupied');
    await flush();
    expect(f.updates.filter((u) => u.domains.includes('context'))).toHaveLength(
      1,
    );
  });

  it('does not republish while nothing structural changes', async () => {
    const f = await fixture();
    await f.presence('occupied');
    f.computer('desktop', { inputAgeMs: 500 });
    await f.advance(5 * SECOND);
    const revision = f.engine.state.revision;
    // Heartbeats of the same facts, every five seconds for a minute.
    for (let i = 0; i < 12; i++) {
      f.computer('desktop', { inputAgeMs: 500 });
      await f.advance(5 * SECOND);
    }
    const contextPatches = f.updates.filter(
      (u) => u.revision > revision && u.domains.includes('context'),
    );
    expect(contextPatches).toHaveLength(0);
  });

  it('arms one timer for a dwell in progress and none when nothing depends on time', async () => {
    const f = await fixture();
    // Nothing known: the model has nothing to wait for.
    expect(f.timers()).toBe(0);
    await f.presence('occupied');
    await flush();
    // The arrive dwell is running: exactly one timer.
    expect(f.timers()).toBe(1);
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    expect(f.timers()).toBe(1);
    await f.advance(3 * SECOND);
    expect(f.engine.state.context.estimate?.inRoom.level).toBe('present');
    // The desktop goes quiet and its reading ages out (after 150 s the model
    // stops using it); with only the sensor left nothing depends on time.
    await f.advance(20 * 60 * SECOND);
    expect(f.engine.state.context.estimate?.devices['desktop']?.state).toBe(
      'unavailable',
    );
    expect(f.engine.state.context.estimate?.primaryDeviceId).toBeNull();
    expect(f.timers()).toBe(0);
  });

  it('never leaves more than one timer however many events arrive', async () => {
    const f = await fixture();
    for (let i = 0; i < 20; i++) {
      f.computer(i % 2 ? 'desktop' : 'laptop', { inputAgeMs: 100 * i });
      await f.presence(i % 3 ? 'occupied' : 'confirmed_empty');
      await flush();
      expect(f.timers()).toBeLessThanOrEqual(1);
    }
  });

  it('logs only changes of the in-room level or primary device', async () => {
    const f = await fixture();
    expect(f.lines).toEqual([
      'context fusion (shadow): in room unknown, primary none',
    ]);
    await f.presence('occupied');
    f.computer('desktop', { inputAgeMs: 500 });
    await f.advance(5 * SECOND);
    expect(f.lines.at(-1)).toBe(
      'context fusion (shadow): in room present, primary desktop',
    );
    const count = f.lines.length;
    f.computer('desktop', { inputAgeMs: 100 });
    await f.advance(5 * SECOND);
    expect(f.lines).toHaveLength(count);
    // No personal content: only the level, a device id and conflict ids.
    for (const line of f.lines)
      expect(line).toMatch(/^context fusion \(shadow\): /);
  });

  it('uses evidence from an external source and listens to it', async () => {
    class Source implements ExternalEvidenceSource {
      readonly id = 'fake';
      items: Evidence[] = [];
      private readonly listeners = new Set<() => void>();
      current() {
        return this.items;
      }
      subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      }
      set(items: Evidence[]) {
        this.items = items;
        for (const listener of this.listeners) listener();
      }
    }
    const source = new Source();
    const f = await fixture({ external: [source] });
    expect(f.service.current()!.activities).toEqual([]);
    source.set([
      {
        id: 'fake:tv',
        source: 'external',
        deviceId: 'fake:tv',
        kind: 'playback',
        polarity: 1,
        strength: 1.8,
        observedAt: f.clock.now(),
        activity: 'video',
      },
    ]);
    await flush();
    expect(f.engine.state.context.estimate?.activities).toContainEqual(
      expect.objectContaining({ kind: 'video', deviceId: 'fake:tv' }),
    );
    f.service.dispose();
    source.set([]);
    await flush();
    expect(f.engine.state.context.estimate?.activities).toHaveLength(1);
  });

  it('survives hostile external evidence and reports a failed step instead of throwing', async () => {
    const source: ExternalEvidenceSource = {
      id: 'bad',
      current: () => [
        {
          id: 'x'.repeat(500),
          source: 'external',
          deviceId: 'y'.repeat(500),
          kind: 'playback',
          polarity: 1,
          strength: Number.NaN,
          observedAt: Number.NaN,
          activity: 'video',
        },
        {
          id: '',
          source: 'external',
          deviceId: 'tv',
          kind: 'playback',
          polarity: 1,
          strength: 1e9,
          observedAt: Number.MAX_SAFE_INTEGER,
          activity: 'video',
        },
      ],
      subscribe: () => () => undefined,
    };
    const f = await fixture({ external: [source] });
    const estimate = f.engine.state.context.estimate!;
    // The NaN item is ignored; the other is clamped, shortened and still valid.
    expect(estimate.inRoom.evidence).toContain('external');
    expect(estimate.inRoom.score).toBeLessThanOrEqual(2);

    const errors: string[] = [];
    const clock = new FakeClock(0);
    const engine = new LugnEngine(clock, { scenes: [] });
    cleanups.push(() => engine.dispose());
    const failing = new ContextFusionService({
      clock,
      engine,
      config: config({ mode: 'shadow' }),
      onError: (message) => errors.push(message),
    });
    cleanups.push(() => failing.dispose());
    engine.acceptContext = () => {
      throw new Error('boom');
    };
    engine.acceptComputerObservation(observation('desktop', {}, 0));
    await flush();
    expect(errors).toEqual(['context fusion step failed: boom']);
  });

  it('lets subscribers know about each publication until they unsubscribe', async () => {
    const f = await fixture();
    let calls = 0;
    const stop = f.service.subscribe(() => (calls += 1));
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    expect(calls).toBe(1);
    stop();
    f.computer('desktop', { locked: true });
    await flush();
    expect(calls).toBe(1);
  });

  it('stops cleanly: no timer, no subscription', async () => {
    const f = await fixture();
    await f.presence('occupied');
    await flush();
    expect(f.timers()).toBe(1);
    f.service.dispose();
    expect(f.timers()).toBe(0);
    const revision = f.engine.state.revision;
    f.computer('desktop', { inputAgeMs: 500 });
    await flush();
    await f.advance(60 * SECOND);
    expect(
      f.updates.filter(
        (u) => u.revision > revision && u.domains.includes('context'),
      ),
    ).toHaveLength(0);
  });

  it('is inert in mode off: nothing is published and no timer is armed', async () => {
    const clock = new FakeClock(0);
    const engine = new LugnEngine(clock, { scenes: [] });
    cleanups.push(() => engine.dispose());
    const service = new ContextFusionService({
      clock,
      engine,
      config: ContextFusionConfigSchema.parse({ mode: 'off' }),
    });
    engine.acceptComputerObservation(
      observation('desktop', { inputAgeMs: 0 }, 0),
    );
    await flush();
    expect(engine.state.context).toEqual({ mode: 'off', estimate: null });
    expect(service.current()).toBeNull();
    expect(clock.pendingTimers()).toBe(0);
  });
});
