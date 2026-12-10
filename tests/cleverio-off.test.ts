import { describe, expect, it } from 'vitest';
import { LightingDeliveryUnknownError } from '../src/adapters/simulated-lighting.js';
import { flush } from './support/async.js';
import { withRoomPresets } from '../src/application/dashboard-scenes.js';
import { FakeClock, systemClock } from '../src/core/clock.js';
import { haLightingAdapter, simulatedRoom } from './support/lighting.js';

const target = 'lighting.cleverio_bar';
const off = { id: 'off-cleverio', target, values: { power: false } };

describe('Cleverio off delivery', () => {
  it('dispatches the generated all-off scene even when HA already reports Cleverio off', async () => {
    const { adapter, engine } = simulatedRoom({
      deviceIds: [target],
      scenes: withRoomPresets([], [target]),
    });

    adapter.externalChange(target, { power: false });
    adapter.dispatched.length = 0;

    try {
      await engine.activateScene('scene.all_off', { type: 'user' });

      expect(adapter.dispatched).toContainEqual(
        expect.objectContaining({ target, values: { power: false } }),
      );
    } finally {
      engine.dispose();
    }
  });

  it('sends three Home Assistant turn_off calls to the Cleverio LB100', async () => {
    const { adapter, calls } = haLightingAdapter(systemClock, {
      [target]: 'light.cleverio_lb100',
    });

    await adapter.dispatch(off);

    expect(calls.map(({ url, body }) => [url, body])).toEqual(
      Array.from({ length: 3 }, () => [
        'http://ha.test/api/services/light/turn_off',
        { entity_id: 'light.cleverio_lb100' },
      ]),
    );
  });

  it('finishes after three bounded fire-and-forget attempts when Cleverio transport throws', async () => {
    const { adapter, calls } = haLightingAdapter(
      systemClock,
      { [target]: 'light.cleverio_lb100' },
      () => {
        throw new Error('simulated transport failure');
      },
    );

    await expect(adapter.dispatch(off)).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
  });

  it('sends the three offs 150 ms apart and resolves when every reply is an ambiguous HTTP status', async () => {
    const clock = new FakeClock(0);
    const { adapter, calls } = haLightingAdapter(
      clock,
      { [target]: 'light.cleverio_lb100' },
      () => new Response(null, { status: 503 }),
    );
    let settled = false;
    const dispatching = adapter.dispatch(off).then(() => {
      settled = true;
    });

    await flush();
    expect(calls).toHaveLength(1);
    clock.advanceBy(149);
    await flush();
    expect(calls).toHaveLength(1);
    clock.advanceBy(1);
    await flush();
    expect(calls).toHaveLength(2);
    clock.advanceBy(150);
    await flush();
    await dispatching;

    expect(calls).toHaveLength(3);
    expect(settled).toBe(true);
  });

  it('resends at once, without the 150 ms pause, after a missing reply', async () => {
    const clock = new FakeClock(0);
    const { adapter, calls } = haLightingAdapter(
      clock,
      { [target]: 'light.cleverio_lb100' },
      () => {
        throw new Error('simulated transport failure');
      },
    );

    await adapter.dispatch(off);

    expect(calls).toHaveLength(3);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('does not hide a definite rejection of the Cleverio off', async () => {
    const { adapter, calls } = haLightingAdapter(
      systemClock,
      { [target]: 'light.cleverio_lb100' },
      () => new Response(null, { status: 400 }),
    );

    await expect(adapter.dispatch(off)).rejects.toThrow('HTTP 400');
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['503', () => new Response(null, { status: 503 })],
    [
      'a missing reply',
      () => {
        throw new Error('simulated transport failure');
      },
    ],
  ])(
    'still throws for an ambiguous reply (%s) to any other light off or on',
    async (_name, respond) => {
      const { adapter, calls } = haLightingAdapter(
        systemClock,
        { [target]: 'light.other' },
        respond,
      );

      await expect(adapter.dispatch(off)).rejects.toBeInstanceOf(
        LightingDeliveryUnknownError,
      );
      expect(calls).toHaveLength(1);
    },
  );
});
