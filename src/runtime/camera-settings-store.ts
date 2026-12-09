import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import {
  CameraError,
  CameraSettingsSchema,
  CameraSettingsDocumentSchema,
  type CameraSettings,
  type CameraSettingsDocument,
} from '../core/cameras.js';
import {
  readPrivateFile,
  SerialQueue,
  syncDirectory,
  writePrivateFile,
} from './private-file.js';

const MAX_BYTES = 1024 * 1024;

/** Single-process owner, serialized optimistic edits; corrupt documents are never overwritten. */
export class CameraSettingsStore {
  private document: CameraSettingsDocument;
  private writable = true;
  private loaded = false;
  private loading: Promise<CameraSettingsDocument> | undefined;
  private readonly queue = new SerialQueue();
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly filePath: string,
    defaults: CameraSettings = {
      enabled: false,
      automaticEnabled: false,
      durationSeconds: 30,
      cameras: {},
      triggers: {},
      viewers: ['bed', 'desk', 'web'],
    },
    private readonly onWarning: (message: string) => void = () => undefined,
  ) {
    this.document = CameraSettingsDocumentSchema.parse({
      version: 1,
      generation: randomUUID(),
      settings: defaults,
    });
  }
  snapshot(): CameraSettingsDocument {
    return structuredClone(this.document);
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  load(): Promise<CameraSettingsDocument> {
    if (this.loaded) return Promise.resolve(this.snapshot());
    this.loading ??= this.read();
    return this.loading;
  }
  private async read(): Promise<CameraSettingsDocument> {
    try {
      const text = await readPrivateFile(this.filePath, MAX_BYTES);
      if (text !== undefined)
        this.document = CameraSettingsDocumentSchema.parse(JSON.parse(text));
    } catch {
      this.writable = false;
      this.onWarning('Saved cameras could not be read. Saving is disabled.');
    } finally {
      this.loaded = true;
    }
    return this.snapshot();
  }
  save(
    input: unknown,
    expectedGeneration: string,
  ): Promise<CameraSettingsDocument> {
    const settings = CameraSettingsSchema.parse(input);
    return this.edit(expectedGeneration, settings);
  }
  private edit(
    expected: string,
    settings: CameraSettings,
  ): Promise<CameraSettingsDocument> {
    return this.queue.run(async () => {
      if (!this.loaded || !this.writable)
        throw new CameraError(503, 'camera_store_unavailable');
      if (expected !== this.document.generation)
        throw new CameraError(409, 'cameras_changed');
      const document = CameraSettingsDocumentSchema.parse({
        version: 1,
        generation: randomUUID(),
        settings,
      });
      const serialized = JSON.stringify(document) + '\n';
      if (Buffer.byteLength(serialized) > MAX_BYTES)
        throw new CameraError(400, 'camera_store_too_large');
      try {
        await writePrivateFile(this.filePath, serialized, {
          afterRename: () => {
            this.document = document;
            for (const listener of this.listeners) {
              try {
                listener();
              } catch {
                this.onWarning('Camera subscriber failed.');
              }
            }
          },
        });
      } catch {
        throw new CameraError(503, 'camera_save_failed');
      }
      if (!(await syncDirectory(dirname(this.filePath))))
        this.onWarning('Cameras saved, but directory sync failed.');
      return this.snapshot();
    });
  }
}
