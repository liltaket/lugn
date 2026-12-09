import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  MusicVolumeSettingsSchema,
  type MusicVolumeSettings,
} from '../core/music-volume-settings.js';
import type { LugnEngine } from '../application/lugn-engine.js';
import {
  readPrivateFile,
  SerialQueue,
  syncDirectory,
  writePrivateFile,
} from './private-file.js';

const StoreSchema = z
  .object({
    version: z.literal(1),
    settings: MusicVolumeSettingsSchema,
    generation: z.uuid().optional(),
  })
  .strict();
export class MusicVolumeSettingsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

/** One atomic, serialized settings document; unreadable preferences are never overwritten. */
export class MusicVolumeSettingsStore {
  private writable = true;
  private savedGeneration: string | undefined;

  get generation(): string | undefined {
    return this.savedGeneration;
  }
  private readonly queue = new SerialQueue();
  constructor(
    private readonly filePath: string,
    private readonly onWarning: (message: string) => void = () => undefined,
  ) {}

  async load(): Promise<MusicVolumeSettings | undefined> {
    try {
      const text = await readPrivateFile(this.filePath, 64 * 1024);
      if (text === undefined) return undefined;
      const document = StoreSchema.parse(JSON.parse(text));
      this.savedGeneration = document.generation;
      return document.settings;
    } catch {
      this.writable = false;
      this.onWarning(
        'Saved volume settings could not be read; using existing defaults. Saving is disabled.',
      );
      return undefined;
    }
  }

  save(
    engine: LugnEngine,
    input: MusicVolumeSettings,
    expectedSettings: MusicVolumeSettings,
  ): Promise<MusicVolumeSettings> {
    return this.queue.run(async () => {
      const settings = MusicVolumeSettingsSchema.parse(input);
      const expected = MusicVolumeSettingsSchema.parse(expectedSettings);
      try {
        engine.validateMusicVolumeSettings(settings);
      } catch {
        throw new MusicVolumeSettingsError(
          400,
          'invalid_optical_offset_source',
        );
      }
      if (
        JSON.stringify(engine.getMusicVolumeSettings()) !==
        JSON.stringify(expected)
      )
        throw new MusicVolumeSettingsError(409, 'volume_settings_changed');
      if (!this.writable)
        throw new MusicVolumeSettingsError(503, 'volume_settings_save_failed');
      const enableIntentRevision = engine.getMusicVolumeEnableIntentRevision();
      const generation = randomUUID();
      try {
        const text =
          JSON.stringify(
            StoreSchema.parse({ version: 1, settings, generation }),
          ) + '\n';
        await writePrivateFile(this.filePath, text, {
          // A remote press during preparation invalidates the proposed write,
          // even if multiple presses have returned enabled to its original value.
          beforeRename: () => {
            if (
              engine.getMusicVolumeEnableIntentRevision() !==
                enableIntentRevision ||
              JSON.stringify(engine.getMusicVolumeSettings()) !==
                JSON.stringify(expected)
            )
              throw new MusicVolumeSettingsError(
                409,
                'volume_settings_changed',
              );
          },
          // Rename commits the preferences. Publish their generation before any
          // cleanup/directory-sync awaits; a press during rename keeps authority.
          afterRename: () => {
            this.savedGeneration = generation;
            engine.applyMusicVolumeSettings(
              settings,
              generation,
              enableIntentRevision,
            );
          },
        });
      } catch (error) {
        if (error instanceof MusicVolumeSettingsError) throw error;
        throw new MusicVolumeSettingsError(503, 'volume_settings_save_failed');
      }
      if (!(await syncDirectory(dirname(this.filePath))))
        this.onWarning('Volume settings saved, but directory sync failed.');
      return engine.getMusicVolumeSettings();
    });
  }
}
