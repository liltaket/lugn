import { describe, expect, it } from 'vitest';
import { HubSettingsService } from '../src/application/hub-settings.js';
import {
  HubSettingsSchema,
  type HubSettings,
} from '../src/core/hub-settings.js';

describe('rear music light setting on a Hub', () => {
  it('offers the switch only when configured and reports changes', async () => {
    const changes: HubSettings[] = [];
    const settings = new HubSettingsService({
      rules: [],
      save: async (value) => value,
      musicLight: true,
      onOwnChange: (value) => changes.push(value),
    });
    expect(settings.list().find((i) => i.id === 'musicLight')).toMatchObject({
      kind: 'toggle',
      value: true,
    });
    await settings.set('musicLight', false);
    expect(changes.at(-1)?.musicLight).toBe(false);
    expect(
      new HubSettingsService({ rules: [], save: async (value) => value })
        .list()
        .map((i) => i.id),
    ).not.toContain('musicLight');
  });

  it('reads settings saved before the switch existed', () => {
    expect(
      HubSettingsSchema.parse({ airPpm: 1000, film: true, away: true })
        .musicLight,
    ).toBe(true);
  });
});
