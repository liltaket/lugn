import { describe, expect, it } from 'vitest';
import { withRoomPresets } from '../src/application/dashboard-scenes.js';
import { systemClock } from '../src/core/clock.js';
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
});
