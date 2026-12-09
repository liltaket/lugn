/**
 * What a Hub's settings page can change that is Lugn's own: when to suggest
 * airing the room, and whether the dimming rules run. Everything else on that
 * page belongs to the service that already owns it (presence, the computer's
 * display, the cameras); see src/application/hub-settings.ts.
 */
import { z } from 'zod';
import { MUSIC_MODES, type MusicModeName } from './music-light/modes.js';

/** The rules a settings page may switch off (a rule's `switch`). */
export const HUB_RULE_SWITCHES = ['film', 'away'] as const;
export type HubRuleSwitch = (typeof HUB_RULE_SWITCHES)[number];

const beatSetting = z.number().int().min(0).max(MUSIC_MODES.length).default(0);

export const HubSettingsSchema = z
  .object({
    /** CO₂ level (ppm) from which the room needs airing; 0 never says so. */
    airPpm: z.number().int().min(0).max(5000),
    film: z.boolean(),
    away: z.boolean(),
    /** The presence sensor Lugn acts on; the other is only watched. */
    presenceSource: z.enum(['stl27', 'shelly']).default('stl27'),
    /** Seconds the radar's "empty" waits before Lugn acts on it. */
    radarCooldown: z.number().int().min(0).max(600).default(30),
    /** Whether the Hubs draw the radar's own presence bubble. */
    radarBubble: z.boolean().default(true),
    /** Whether the monitor bar's rear light shows the playing artwork. */
    musicLight: z.boolean().default(true),
    /**
     * How the monitor bar's rear and the LB100 follow the music: 0 as the
     * scene and situation say, else 1 + the index in MUSIC_MODES.
     */
    rearBeat: beatSetting,
    underBeat: beatSetting,
    /**
     * Whether the Duolingo reminder runs (docs/DUOLINGO.md). Absent means on;
     * the key is written only once someone switches it, so a file that never
     * did stays readable by builds without the reminder.
     */
    duolingo: z.boolean().optional(),
  })
  .strict();
export type HubSettings = z.output<typeof HubSettingsSchema>;

export const defaultHubSettings: HubSettings = {
  airPpm: 1000,
  film: true,
  away: true,
  presenceSource: 'stl27',
  radarCooldown: 30,
  radarBubble: true,
  musicLight: true,
  rearBeat: 0,
  underBeat: 0,
};

/** The mode a beat setting forces, or null for "as the scene says". */
export function beatSettingProfile(value: number): MusicModeName | null {
  return MUSIC_MODES[value - 1] ?? null;
}

/** One row of the settings page, as a Hub draws it. */
export type HubSettingItem = { id: string; label: string } & (
  | {
      kind: 'choice';
      value: number;
      choices: Array<{ value: number; label: string }>;
    }
  | { kind: 'toggle'; value: boolean }
);
