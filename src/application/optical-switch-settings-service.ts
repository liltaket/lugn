import {
  OpticalSwitchSettingsError,
  type OpticalSwitchSettings,
  type OpticalSwitchSettingsRepository,
} from '../core/optical-switch-settings.js';
import {
  ComputerSettingsService,
  type ComputerSettingsSnapshot,
} from './computer-settings-service.js';

export type OpticalSwitchSettingsSnapshot =
  ComputerSettingsSnapshot<OpticalSwitchSettings>;

/** Effective optical switch settings. Every configured computer exists here. */
export class OpticalSwitchSettingsService extends ComputerSettingsService<OpticalSwitchSettings> {
  constructor(options: {
    repository: OpticalSwitchSettingsRepository;
    defaults: Readonly<Record<string, OpticalSwitchSettings>>;
  }) {
    super(
      options,
      () => new OpticalSwitchSettingsError(404, 'optical_computer_unknown'),
    );
  }
}
