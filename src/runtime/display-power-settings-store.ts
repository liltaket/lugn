import {
  DisplayPowerSettingsError,
  DisplayPowerSettingsFileSchema,
  DisplayPowerSettingsSchema,
  type DisplayPowerSettings,
} from '../core/display-power-settings.js';
import { ComputerSettingsStore } from './settings-file-store.js';

/** Saved display power overrides; see ComputerSettingsStore. */
export class DisplayPowerSettingsStore extends ComputerSettingsStore<DisplayPowerSettings> {
  constructor(
    filePath: string,
    onWarning: (message: string) => void = () => undefined,
  ) {
    super(
      filePath,
      {
        file: DisplayPowerSettingsFileSchema,
        settings: DisplayPowerSettingsSchema,
      },
      {
        name: 'display power settings',
        code: 'display_settings',
        error: (status, code) => new DisplayPowerSettingsError(status, code),
      },
      onWarning,
    );
  }
}
