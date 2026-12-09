import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  readPrivateFile,
  SerialQueue,
  writePrivateFile,
} from './private-file.js';

/**
 * One atomic, serialized `{ version: 1, settings }` file; an unreadable one is
 * never overwritten.
 */
export class SettingsFileStore<T> {
  private writable = true;
  private readonly queue = new SerialQueue();
  private readonly fileSchema;

  constructor(
    private readonly filePath: string,
    private readonly schema: z.ZodType<T>,
    private readonly failure: {
      /** Name in the "Saved … could not be read" warning. */
      name: string;
      error: () => Error;
    },
    private readonly onWarning: (message: string) => void,
  ) {
    this.fileSchema = z
      .object({ version: z.literal(1), settings: schema })
      .strict();
  }

  async load(): Promise<T | undefined> {
    try {
      const text = await readPrivateFile(this.filePath, 16 * 1024);
      return text === undefined
        ? undefined
        : this.fileSchema.parse(JSON.parse(text)).settings;
    } catch {
      this.writable = false;
      this.onWarning(
        `Saved ${this.failure.name} could not be read; defaults are active and saving is blocked.`,
      );
      return undefined;
    }
  }

  save(input: T): Promise<T> {
    // Parse before queueing so a caller cannot mutate a pending save.
    const settings = this.schema.parse(input);
    return this.queue.run(async () => {
      if (!this.writable) throw this.failure.error();
      try {
        await writePrivateFile(
          this.filePath,
          JSON.stringify(this.fileSchema.parse({ version: 1, settings })) +
            '\n',
        );
      } catch {
        throw this.failure.error();
      }
      return settings;
    });
  }
}

type ComputerSettingsFile<T> = {
  version: 1;
  generation: string;
  computers: Record<string, T>;
};

const MAX_COMPUTER_SETTINGS_BYTES = 64 * 1024;

/**
 * Saved per-computer overrides, one JSON file with a generation for
 * optimistic edits. Call `load` before use. An unreadable existing file fails
 * closed: defaults stay active, saving is blocked and the file is never
 * overwritten.
 */
export class ComputerSettingsStore<T> {
  private document: ComputerSettingsFile<T> = {
    version: 1,
    generation: randomUUID(),
    computers: {},
  };
  private loaded = false;
  private writable = true;
  private readonly queue = new SerialQueue();

  constructor(
    private readonly filePath: string,
    private readonly schemas: {
      file: z.ZodType<ComputerSettingsFile<T>>;
      settings: z.ZodType<T>;
    },
    private readonly failure: {
      /** Name in the "Saved … could not be read" warning. */
      name: string;
      /** Error code prefix, e.g. `display_settings`. */
      code: string;
      error: (status: number, code: string) => Error;
    },
    private readonly onWarning: (message: string) => void,
  ) {}

  snapshot(): ComputerSettingsFile<T> {
    return structuredClone(this.document);
  }

  load(): Promise<ComputerSettingsFile<T>> {
    return this.queue.run(async () => {
      if (this.loaded) return this.snapshot();
      try {
        const text = await readPrivateFile(
          this.filePath,
          MAX_COMPUTER_SETTINGS_BYTES,
        );
        if (text !== undefined)
          this.document = this.schemas.file.parse(JSON.parse(text));
      } catch {
        this.writable = false;
        this.onWarning(
          `Saved ${this.failure.name} could not be read; configured defaults are active and saving is blocked.`,
        );
      } finally {
        this.loaded = true;
      }
      return this.snapshot();
    });
  }

  /** Saves one computer's settings, or removes them (null) to return to defaults. */
  save(
    deviceId: string,
    input: T | null,
    expectedGeneration: string,
  ): Promise<{ generation: string }> {
    // Capture input before queueing so a caller cannot mutate a pending save.
    const settings = input === null ? null : this.schemas.settings.parse(input);
    const { code, error } = this.failure;
    return this.queue.run(async () => {
      if (!this.loaded || !this.writable)
        throw error(503, `${code}_unavailable`);
      if (this.document.generation !== expectedGeneration)
        throw error(409, `${code}_changed`);
      const computers = { ...this.document.computers };
      if (settings === null) delete computers[deviceId];
      else computers[deviceId] = settings;
      const generation = randomUUID();
      const next = this.schemas.file.parse({
        version: 1,
        generation,
        computers,
      });
      const text = JSON.stringify(next) + '\n';
      if (Buffer.byteLength(text) > MAX_COMPUTER_SETTINGS_BYTES)
        throw error(400, `${code}_too_large`);
      try {
        await writePrivateFile(this.filePath, text);
      } catch {
        throw error(503, `${code}_save_failed`);
      }
      this.document = next;
      return { generation };
    });
  }
}
