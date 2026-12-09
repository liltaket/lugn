import { describe, expect, it } from 'vitest';
import { HomeAssistantBilresaAdapter } from '../src/adapters/home-assistant-bilresa.js';
import { HomeAssistantEnvironmentAdapter } from '../src/adapters/home-assistant-environment.js';
import { HomeAssistantHomePresenceAdapter } from '../src/adapters/home-assistant-home-presence.js';
import { HomeAssistantLightingAdapter } from '../src/adapters/home-assistant-lighting.js';
import { HomeAssistantMusicAdapter } from '../src/adapters/home-assistant-music.js';
import { HomeAssistantPowerSensorAdapter } from '../src/adapters/home-assistant-power-sensor.js';
import { HomeAssistantPrinterAdapter } from '../src/adapters/home-assistant-printer.js';
import { HomeAssistantSwitchAdapter } from '../src/adapters/home-assistant-switch.js';
import { FakeClock } from '../src/core/clock.js';

/**
 * A state and its state_changed forms in which every field but the entity id
 * (and the nesting that leads to it) counts its reads: validating a payload
 * reads them, checking whom it is about does not.
 */
function watched(entityId: string) {
  let reads = 0;
  const counted = (value: unknown): PropertyDescriptor => ({
    enumerable: true,
    get: () => {
      reads += 1;
      return value;
    },
  });
  const state = Object.defineProperties(
    { entity_id: entityId },
    {
      state: counted('on'),
      attributes: counted({}),
      last_updated: counted('2026-12-01T10:00:00.000Z'),
      last_changed: counted('2026-12-01T10:00:00.000Z'),
    },
  );
  const data = Object.defineProperties(
    { entity_id: entityId },
    { new_state: counted(state), old_state: counted(null) },
  );
  const event = Object.defineProperties(
    { data },
    {
      event_type: counted('state_changed'),
      time_fired: counted('2026-12-01T10:00:00.000Z'),
    },
  );
  const frame = Object.defineProperties(
    { event },
    { type: counted('event'), id: counted(1) },
  );
  return { state, data, event, frame, reads: () => reads };
}

const ha = { baseUrl: 'http://ha.local', token: 'token' };

describe('Home Assistant adapters and entities they do not handle', () => {
  it('drop such a state before validating it', () => {
    const clock = new FakeClock();
    const lighting = new HomeAssistantLightingAdapter(
      { ...ha, entities: { 'lighting.desk': 'light.desk' } },
      fetch,
      clock,
    );
    const switches = new HomeAssistantSwitchAdapter(
      { ...ha, entities: { 'switch.desk': 'switch.desk_power' } },
      fetch,
      clock,
    );
    const music = new HomeAssistantMusicAdapter(
      {
        ...ha,
        entities: { 'music.room': { entityId: 'media_player.room' } },
      },
      fetch,
      clock,
    );
    const environment = new HomeAssistantEnvironmentAdapter(
      {
        temperature: 'sensor.room_temperature',
        humidity: 'sensor.room_humidity',
        co2: 'sensor.room_co2',
        pm25: 'sensor.room_pm25',
      },
      clock,
    );
    const presence = new HomeAssistantHomePresenceAdapter(
      { entity: 'device_tracker.phone' },
      clock,
      () => undefined,
    );
    const power = new HomeAssistantPowerSensorAdapter({
      entityId: 'sensor.monitor_power',
      thresholds: { onAboveWatts: 15, standbyBelowWatts: 3, settleMs: 1_000 },
      clock,
    });
    const printer = new HomeAssistantPrinterAdapter(
      { entityPrefix: 'printer', resultVisibleMinutes: 20 },
      clock,
    );
    const bilresa = new HomeAssistantBilresaAdapter(
      { button1Entities: ['event.remote_button_1'] },
      clock,
      () => undefined,
    );

    const other = watched('sensor.somebody_elses');
    const forms = [other.frame, other.event, other.data];
    for (const form of forms) {
      expect(lighting.acceptStateChangedEvent(form)).toBe(false);
      expect(switches.acceptStateChangedEvent(form)).toBe(false);
      expect(music.acceptStateChangedEvent(form)).toBe(false);
      expect(environment.acceptStateChangedEvent(form)).toBe(false);
      expect(presence.acceptStateChangedEvent(form)).toBe(false);
      expect(power.acceptStateChangedEvent(form)).toBe(false);
    }
    expect(bilresa.acceptStateChangedFrame(other.frame)).toBe(false);
    expect(switches.acceptState(other.state)).toBe(false);
    expect(music.acceptState(other.state)).toBe(false);
    expect(environment.acceptState(other.state)).toBe(false);
    expect(presence.acceptState(other.state)).toBe(false);
    expect(power.acceptState(other.state)).toBe(false);
    expect(printer.acceptState(other.state)).toBe(false);
    expect(other.reads()).toBe(0);

    // The probe does see validation: a handled entity is read in full.
    const own = watched('light.desk');
    expect(lighting.acceptStateChangedEvent(own.frame)).toBe(true);
    expect(own.reads()).toBeGreaterThan(0);
  });
});
