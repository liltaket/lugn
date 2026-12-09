import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import {
  RoutineError,
  RoutineDefinitionSchema,
  RoutineDocumentSchema,
  type RoutineDefinition,
  type RoutineDocument,
} from '../core/routines.js';
import {
  readPrivateFile,
  SerialQueue,
  syncDirectory,
  writePrivateFile,
} from './private-file.js';

const MAX_BYTES = 1024 * 1024;

export { RoutineError } from '../core/routines.js';

/** Single-process owner, serialized optimistic edits; corrupt documents are never overwritten. */
export class RoutineStore {
  private document: RoutineDocument;
  private writable = true;
  private loaded = false;
  private readonly queue = new SerialQueue();
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly filePath: string,
    defaults: RoutineDefinition[] = [],
    private readonly onWarning: (message: string) => void = () => undefined,
  ) {
    this.document = RoutineDocumentSchema.parse({
      version: 1,
      generation: randomUUID(),
      definitions: defaults,
    });
  }
  /** Invalidate uncommitted browser requests from an earlier process. The next edit persists this session. */
  beginSession(): void {
    this.document = { ...this.document, generation: randomUUID() };
  }
  /** Wait for this owner's currently queued durable edits. */
  whenIdle(): Promise<void> {
    return this.queue.idle();
  }
  snapshot(): RoutineDocument {
    return structuredClone(this.document);
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async load(): Promise<RoutineDocument> {
    if (this.loaded) return this.snapshot();
    this.loaded = true;
    try {
      const text = await readPrivateFile(this.filePath, MAX_BYTES);
      if (text !== undefined)
        this.document = RoutineDocumentSchema.parse(JSON.parse(text));
    } catch {
      this.writable = false;
      this.onWarning('Saved routines could not be read. Saving is disabled.');
    }
    return this.snapshot();
  }
  save(input: unknown, expectedGeneration: string): Promise<RoutineDocument> {
    const definition = RoutineDefinitionSchema.parse(input);
    return this.edit(expectedGeneration, (definitions) => [
      ...definitions.filter((d) => d.id !== definition.id),
      definition,
    ]);
  }
  delete(id: string, expectedGeneration: string): Promise<RoutineDocument> {
    return this.edit(expectedGeneration, (definitions) => {
      if (!definitions.some((d) => d.id === id))
        throw new RoutineError(404, 'routine_not_found');
      return definitions.filter((d) => d.id !== id);
    });
  }
  /** One durable replacement for paired bedtime definitions and their retry receipt. */
  update(
    expected: string,
    change: (document: RoutineDocument) => RoutineDocument,
    validate: () => void = () => undefined,
  ): Promise<RoutineDocument> {
    return this.edit(expected, (definitions) => definitions, change, validate);
  }
  private edit(
    expected: string,
    change: (definitions: RoutineDefinition[]) => RoutineDefinition[],
    transform?: (document: RoutineDocument) => RoutineDocument,
    validate: () => void = () => undefined,
  ): Promise<RoutineDocument> {
    return this.queue.run(async () => {
      if (!this.loaded || !this.writable)
        throw new RoutineError(503, 'routine_store_unavailable');
      if (expected !== this.document.generation)
        throw new RoutineError(409, 'routines_changed');
      validate();
      const base = this.snapshot();
      const document = RoutineDocumentSchema.parse({
        ...(transform ? transform(base) : base),
        version: 1,
        generation: randomUUID(),
        ...(transform ? {} : { definitions: change(base.definitions) }),
      });
      const serialized = JSON.stringify(document) + '\n';
      if (Buffer.byteLength(serialized) > MAX_BYTES)
        throw new RoutineError(400, 'routine_store_too_large');
      try {
        await writePrivateFile(this.filePath, serialized, {
          beforeRename: validate,
          afterRename: () => {
            this.document = document;
            for (const listener of this.listeners) {
              try {
                listener();
              } catch {
                this.onWarning('Routine subscriber failed.');
              }
            }
          },
        });
      } catch (error) {
        if (error instanceof RoutineError) throw error;
        throw new RoutineError(503, 'routine_save_failed');
      }
      if (!(await syncDirectory(dirname(this.filePath))))
        this.onWarning('Routines saved, but directory sync failed.');
      return this.snapshot();
    });
  }
}
