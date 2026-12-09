import { describe, expect, it, vi } from 'vitest';
import { HomeAssistantEnvironmentAdapter } from '../src/adapters/home-assistant-environment.js';
import { HomeAssistantHomePresenceAdapter } from '../src/adapters/home-assistant-home-presence.js';
import { HomeAssistantMusicAdapter } from '../src/adapters/home-assistant-music.js';
import { HomeAssistantSwitchAdapter } from '../src/adapters/home-assistant-switch.js';
import { FakeClock } from '../src/core/clock.js';

const earlier = '2026-09-30T10:00:00.000Z';
const later = '2026-09-30T10:01:00.000Z';

function stateChanged(entityId: string, state: string, lastUpdated: string) {
  return {
    event_type: 'state_changed',
    data: {
      entity_id: entityId,
      new_state: { entity_id: entityId, state, last_updated: lastUpdated },
    },
  };
}

function musicAdapter() {
  const adapter = new HomeAssistantMusicAdapter(
    {
      baseUrl: 'http://ha.local',
      token: 'token',
      entities: {
        'music.room': { entityId: 'media_player.room', sources: [] },
      },
    },
    fetch,
    new FakeClock(),
  );
  const listener = vi.fn();
  adapter.subscribe(listener);
  return { adapter, listener };
}

describe('Home Assistant adapter state ordering', () => {
  it('does not publish a stale switch REST snapshot after a newer event', () => {
    const adapter = new HomeAssistantSwitchAdapter(
      {
        baseUrl: 'http://ha.local',
        token: 'token',
        entities: { 'switch.desk': 'switch.desk_power' },
      },
      fetch,
      new FakeClock(),
    );
    const listener = vi.fn();
    adapter.subscribe(listener);

    expect(
      adapter.acceptStateChangedEvent(
        stateChanged('switch.desk_power', 'on', later),
      ),
    ).toBe(true);
    expect(
      adapter.acceptState({
        entity_id: 'switch.desk_power',
        state: 'off',
        last_updated: earlier,
      }),
    ).toBe(true);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: true, available: true }),
    );
  });

  it('does not publish a stale music event after a newer REST snapshot', () => {
    const { adapter, listener } = musicAdapter();
    expect(
      adapter.acceptState({
        entity_id: 'media_player.room',
        state: 'playing',
        last_updated: later,
      }),
    ).toBe(true);
    expect(
      adapter.acceptStateChangedEvent(
        stateChanged('media_player.room', 'paused', earlier),
      ),
    ).toBe(true);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({
        values: expect.objectContaining({ playback: 'playing' }),
      }),
    );
  });

  it('uses last_updated for ordering and exposes last_changed separately', () => {
    const changedAt = '2026-09-30T10:00:00.000Z';
    const resumedAt = '2026-09-30T10:01:00.000Z';
    const updatedAt = '2026-09-30T10:02:00.000Z';
    const { adapter, listener } = musicAdapter();

    expect(
      adapter.acceptState({
        entity_id: 'media_player.room',
        state: 'playing',
        last_updated: resumedAt,
        last_changed: resumedAt,
      }),
    ).toBe(true);
    expect(
      adapter.acceptState({
        entity_id: 'media_player.room',
        state: 'paused',
        last_updated: updatedAt,
        last_changed: changedAt,
      }),
    ).toBe(true);

    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceUpdatedAt: Date.parse(updatedAt),
        playbackChangedAt: Date.parse(changedAt),
        values: expect.objectContaining({ playback: 'paused' }),
      }),
    );
  });

  it('ignores malformed music timestamps independently', () => {
    const { adapter, listener } = musicAdapter();
    expect(
      adapter.acceptState({
        entity_id: 'media_player.room',
        state: 'paused',
        last_updated: later,
        last_changed: 'not-a-timestamp',
      }),
    ).toBe(true);

    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceUpdatedAt: Date.parse(later) }),
    );
    expect(listener.mock.calls[0]?.[0]).not.toHaveProperty('playbackChangedAt');
  });

  it('keeps the newest environmental sensor value when an older snapshot arrives', () => {
    const temperature = 'sensor.alpstuga_air_quality_monitor_temperatur';
    const adapter = new HomeAssistantEnvironmentAdapter(
      {
        temperature,
        humidity: 'sensor.alpstuga_air_quality_monitor_luftfuktighet',
        co2: 'sensor.alpstuga_air_quality_monitor_koldioxid',
        pm25: 'sensor.alpstuga_air_quality_monitor_pm25',
      },
      new FakeClock(),
    );

    expect(
      adapter.acceptStateChangedEvent(stateChanged(temperature, '22', later)),
    ).toBe(true);
    expect(
      adapter.acceptState({
        entity_id: temperature,
        state: '18',
        last_updated: earlier,
      }),
    ).toBe(true);

    expect(adapter.snapshot().temperature).toMatchObject({ value: 22 });
  });

  it('does not let an older presence event overwrite a newer REST snapshot', () => {
    const onChange = vi.fn();
    const tracker = 'device_tracker.lustigkurre';
    const adapter = new HomeAssistantHomePresenceAdapter(
      { entity: tracker },
      new FakeClock(),
      onChange,
    );

    expect(
      adapter.acceptState({
        entity_id: tracker,
        state: 'home',
        last_updated: later,
      }),
    ).toBe(true);
    expect(
      adapter.acceptStateChangedEvent(
        stateChanged(tracker, 'not_home', earlier),
      ),
    ).toBe(true);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(adapter.snapshot().state).toBe('home');
  });
});
