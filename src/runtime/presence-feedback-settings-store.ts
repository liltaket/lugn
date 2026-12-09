import {
  PresenceFeedbackSettingsSchema,
  type PresenceFeedbackSettings,
} from '../core/presence-feedback.js';
import { SettingsFileStore } from './settings-file-store.js';

export class PresenceFeedbackSettingsError extends Error {
  constructor() {
    super('presence_feedback_save_failed');
  }
}

export class PresenceFeedbackSettingsStore extends SettingsFileStore<PresenceFeedbackSettings> {
  constructor(
    filePath: string,
    onWarning: (message: string) => void = () => undefined,
  ) {
    super(
      filePath,
      PresenceFeedbackSettingsSchema,
      {
        name: 'presence feedback settings',
        error: () => new PresenceFeedbackSettingsError(),
      },
      onWarning,
    );
  }
}
