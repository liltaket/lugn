import {
  OpticalSwitchSettingsError,
  OpticalSwitchSettingsFileSchema,
  OpticalSwitchSettingsSchema,
  type OpticalSwitchSettings,
} from '../core/optical-switch-settings.js';
import { ComputerSettingsStore } from './settings-file-store.js';

/** Saved optical switch overrides; see ComputerSettingsStore. */
export class OpticalSwitchSettingsStore extends ComputerSettingsStore<OpticalSwitchSettings> {
  constructor(
    filePath: string,
    onWarning: (message: string) => void = () => undefined,
  ) {
    super(
      filePath,
      {
        file: OpticalSwitchSettingsFileSchema,
        settings: OpticalSwitchSettingsSchema,
      },
      {
        name: 'optical switch settings',
        code: 'optical_settings',
        error: (status, code) => new OpticalSwitchSettingsError(status, code),
      },
      onWarning,
    );
  }
}
