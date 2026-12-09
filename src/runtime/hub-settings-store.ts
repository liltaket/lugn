import { HubSettingsSchema, type HubSettings } from '../core/hub-settings.js';
import { SettingsFileStore } from './settings-file-store.js';

export class HubSettingsStoreError extends Error {
  constructor() {
    super('hub_settings_save_failed');
  }
}

export class HubSettingsStore extends SettingsFileStore<HubSettings> {
  constructor(
    filePath: string,
    onWarning: (message: string) => void = () => undefined,
  ) {
    super(
      filePath,
      HubSettingsSchema,
      { name: 'Hub settings', error: () => new HubSettingsStoreError() },
      onWarning,
    );
  }
}
