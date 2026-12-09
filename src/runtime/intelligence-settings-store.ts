import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  defaultIntelligenceSettings,
  IntelligenceError,
  IntelligenceSettingsSchema,
  type IntelligenceSettings,
  type IntelligenceSettingsDocument,
  type IntelligenceSettingsRepository,
} from '../core/intelligence.js';
import {
  readPrivateFile,
  SerialQueue,
  syncDirectory,
  writePrivateFile,
} from './private-file.js';

const StoreSchema = z
  .object({
    version: z.literal(1),
    generation: z.uuid(),
    settings: IntelligenceSettingsSchema,
  })
  .strict();
const MAX_BYTES = 64 * 1024;
/** Call load before wiring the service. Invalid existing preferences fail closed, never overwritten. */
export class IntelligenceSettingsStore implements IntelligenceSettingsRepository {
  private document: IntelligenceSettingsDocument = {
    settings: defaultIntelligenceSettings(),
    generation: randomUUID(),
  };
  private loaded = false;
  private writable = true;
  private readonly queue = new SerialQueue();
  constructor(
    private readonly filePath: string,
    private readonly onWarning: (message: string) => void = () => undefined,
  ) {}
  snapshot(): IntelligenceSettingsDocument {
    return structuredClone(this.document);
  }
  load(): Promise<IntelligenceSettingsDocument> {
    return this.queue.run(async () => {
      if (this.loaded) return this.snapshot();
      try {
        const text = await readPrivateFile(this.filePath, MAX_BYTES);
        if (text !== undefined) {
          const { settings, generation } = StoreSchema.parse(JSON.parse(text));
          this.document = { settings, generation };
        }
      } catch {
        this.writable = false;
        this.onWarning(
          'Saved intelligence settings could not be read; disabled defaults are active and saving is blocked.',
        );
      } finally {
        this.loaded = true;
      }
      return this.snapshot();
    });
  }
  save(
    input: IntelligenceSettings,
    expectedGeneration: string,
  ): Promise<IntelligenceSettingsDocument> {
    // Capture input before enqueueing so a caller cannot mutate a pending save.
    const settings = IntelligenceSettingsSchema.parse(input);
    return this.queue.run(async () => {
      if (!this.loaded || !this.writable)
        throw new IntelligenceError(503, 'intelligence_settings_save_failed');
      if (this.document.generation !== expectedGeneration)
        throw new IntelligenceError(409, 'intelligence_settings_changed');
      const generation = randomUUID();
      const text =
        JSON.stringify(
          StoreSchema.parse({ version: 1, settings, generation }),
        ) + '\n';
      if (Buffer.byteLength(text) > MAX_BYTES)
        throw new IntelligenceError(400, 'intelligence_settings_too_large');
      try {
        await writePrivateFile(this.filePath, text, {
          afterRename: () => {
            this.document = { settings, generation };
          },
        });
        if (!(await syncDirectory(dirname(this.filePath))))
          this.onWarning(
            'Intelligence settings saved, but directory sync failed.',
          );
      } catch {
        throw new IntelligenceError(503, 'intelligence_settings_save_failed');
      }
      return this.snapshot();
    });
  }
}
