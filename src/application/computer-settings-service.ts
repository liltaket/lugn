import type { ComputerSettingsRepository } from '../core/computer-settings.js';

export type ComputerSettingsSnapshot<T> = {
  version: 1;
  generation: string;
  computers: Record<
    string,
    {
      settings: T;
      defaults: T;
      /** Saved values differ from the configured defaults. */
      customized: boolean;
    }
  >;
};

/**
 * Effective per-computer settings: configured defaults, overridden by what the
 * user saved in the control panel. Only computers with defaults exist here.
 */
export class ComputerSettingsService<T> {
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly options: {
      repository: ComputerSettingsRepository<T>;
      defaults: Readonly<Record<string, T>>;
    },
    /** Thrown by `update` for a computer without defaults. */
    private readonly unknownComputer: () => Error,
  ) {}

  /** Current settings for a configured computer, or undefined. */
  effective(deviceId: string): T | undefined {
    const defaults = this.options.defaults[deviceId];
    if (!defaults) return undefined;
    return (
      this.options.repository.snapshot().computers[deviceId] ??
      structuredClone(defaults)
    );
  }

  /** Generation of the saved document; every change publishes a new one. */
  generation(): string {
    return this.options.repository.snapshot().generation;
  }

  deviceIds(): string[] {
    return Object.keys(this.options.defaults);
  }

  snapshot(): ComputerSettingsSnapshot<T> {
    const stored = this.options.repository.snapshot();
    return {
      version: 1,
      generation: stored.generation,
      computers: Object.fromEntries(
        Object.entries(this.options.defaults).map(([deviceId, defaults]) => {
          const settings = stored.computers[deviceId] ?? defaults;
          return [
            deviceId,
            {
              settings: structuredClone(settings),
              defaults: structuredClone(defaults),
              customized: JSON.stringify(settings) !== JSON.stringify(defaults),
            },
          ];
        }),
      ),
    };
  }

  /** Saves new settings, or `null` to return to the configured defaults. */
  async update(
    deviceId: string,
    settings: T | null,
    expectedGeneration: string,
  ): Promise<ComputerSettingsSnapshot<T>> {
    if (!Object.hasOwn(this.options.defaults, deviceId))
      throw this.unknownComputer();
    await this.options.repository.save(deviceId, settings, expectedGeneration);
    for (const listener of [...this.listeners]) listener();
    return this.snapshot();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
