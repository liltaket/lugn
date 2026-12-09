import { describe, expect, it } from 'vitest';
import { HubSettingsService } from '../src/application/hub-settings.js';
import {
  beatSettingProfile,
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

  it('lists the music modes for the lamps that follow the beat', async () => {
    const changes: HubSettings[] = [];
    const settings = new HubSettingsService({
      rules: [],
      save: async (value) => value,
      beat: { rear: true, under: false },
      onOwnChange: (value) => changes.push(value),
    });
    const rear = settings.list().find((i) => i.id === 'rearBeat');
    expect(rear).toMatchObject({
      kind: 'choice',
      label: 'Bakljuset i takt med musiken',
      value: 0,
    });
    expect(rear?.kind === 'choice' && rear.choices.map((c) => c.label)).toEqual(
      [
        'Som scenen',
        'Albumfärger',
        'Andas i takt',
        'Mjuk puls',
        'Trummor',
        'Snurr',
        'Fest',
        'Hi-hat',
        'Spektrum',
        'Nivå',
      ],
    );
    expect(settings.list().map((i) => i.id)).not.toContain('underBeat');
    await settings.set('rearBeat', 6);
    expect(beatSettingProfile(changes.at(-1)!.rearBeat)).toBe('fest');
    expect(beatSettingProfile(0)).toBeNull();
    await settings.set('rearBeat', 9);
    expect(beatSettingProfile(changes.at(-1)!.rearBeat)).toBe('niva');
    await expect(settings.set('rearBeat', 10)).rejects.toThrow();
  });
});
