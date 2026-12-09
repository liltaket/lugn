import {
  ComputerSettingsService,
  type ComputerSettingsSnapshot,
} from './computer-settings-service.js';
import {
  DisplayPowerSettingsError,
  type DisplayPowerSettings,
  type DisplayPowerSettingsRepository,
} from '../core/display-power-settings.js';

/** Configured defaults for a computer's display power settings. */
export function settingsFromConfig(display: {
  offAfterEmptyMs: number;
  ensureOffWhenAway: boolean;
  wakeOnEntry: boolean;
  wakeInQuietHours: boolean;
  quietWakeMaxAbsenceMs: number;
  inhibitOnActivity: boolean;
  activeInhibitMaxMs: number;
  idleSleepAfterMs: number | null;
  ignoreIdleBlockers: readonly string[];
}): DisplayPowerSettings {
  return {
    enabled: true,
    offAfterEmptyMs: display.offAfterEmptyMs,
    ensureOffWhenAway: display.ensureOffWhenAway,
    wakeOnEntry: display.wakeOnEntry,
    wakeInQuietHours: display.wakeInQuietHours,
    quietWakeMaxAbsenceMs: display.quietWakeMaxAbsenceMs,
    inhibitOnActivity: display.inhibitOnActivity,
    activeInhibitMaxMs: display.activeInhibitMaxMs,
    idleSleepAfterMs: display.idleSleepAfterMs,
    ignoreIdleBlockers: [...display.ignoreIdleBlockers],
  };
}

export type DisplayPowerSettingsSnapshot =
  ComputerSettingsSnapshot<DisplayPowerSettings>;

/**
 * Effective display power settings. Only computers that have a `display` entry
 * in the runtime configuration exist here.
 */
export class DisplayPowerSettingsService extends ComputerSettingsService<DisplayPowerSettings> {
  constructor(options: {
    repository: DisplayPowerSettingsRepository;
    defaults: Readonly<Record<string, DisplayPowerSettings>>;
  }) {
    super(
      options,
      () => new DisplayPowerSettingsError(404, 'display_computer_unknown'),
    );
  }
}
