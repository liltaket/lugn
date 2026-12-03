import { describe, expect, it } from 'vitest';
import {
  HomeAssistantShellyPresenceAdapter,
  type ShellyPresenceReading,
} from '../src/adapters/home-assistant-shelly-presence.js';
import { FakeClock } from '../src/core/clock.js';

const OCC = 'binary_sensor.shellypresence_e8f60a795c5c_room_belaggning';
const OBJ = 'sensor.shellypresence_e8f60a795c5c_room_upptackta_objekt';

function fixture() {
  const clock = new FakeClock(5_000);
  const readings: ShellyPresenceReading[] = [];
  const adapter = new HomeAssistantShellyPresenceAdapter(
    { occupancyEntity: OCC, objectsEntity: OBJ },
    clock,
    (reading) => readings.push(reading),
  );
  return { adapter, readings };
}
const state = (entity_id: string, value: string, last_updated?: string) => ({
  entity_id,
  state: value,
  ...(last_updated ? { last_updated } : {}),
});

describe('Shelly presence adapter', () => {
  it('reads occupancy and the object count from Home Assistant', () => {
    const { adapter, readings } = fixture();
    adapter.acceptState(state(OBJ, '0'));
    adapter.acceptState(state(OCC, 'off'));
    adapter.acceptStateChangedEvent({
      entity_id: OBJ,
      new_state: state(OBJ, '2'),
    });
    adapter.acceptStateChangedEvent({
      entity_id: OCC,
      new_state: state(OCC, 'on'),
    });
    expect(readings.map(({ state: s, count }) => [s, count])).toEqual([
      ['confirmed_empty', null],
      ['occupied', 2],
    ]);
  });

  it('reports unavailable as unknown and ignores other entities', () => {
    const { adapter, readings } = fixture();
    expect(adapter.acceptState(state('light.desk', 'on'))).toBe(false);
    adapter.acceptState(state(OCC, 'on'));
    adapter.acceptState(state(OCC, 'unavailable'));
    expect(readings.map((r) => r.state)).toEqual(['occupied', 'unknown']);
  });

  it('does not repeat a reading that changed nothing, nor accept an older one', () => {
    const { adapter, readings } = fixture();
    adapter.acceptState(state(OCC, 'on', '2026-12-01T10:00:10Z'));
    adapter.acceptState(state(OCC, 'on', '2026-12-01T10:00:20Z'));
    adapter.acceptState(state(OCC, 'off', '2026-12-01T10:00:05Z'));
    expect(readings).toHaveLength(1);
    expect(adapter.snapshot().state).toBe('occupied');
  });

  it('works without an objects entity', () => {
    const clock = new FakeClock(1);
    const seen: ShellyPresenceReading[] = [];
    const adapter = new HomeAssistantShellyPresenceAdapter(
      { occupancyEntity: OCC },
      clock,
      (reading) => seen.push(reading),
    );
    adapter.acceptState(state(OCC, 'on'));
    expect(seen[0]).toMatchObject({ state: 'occupied', count: null });
  });
});
