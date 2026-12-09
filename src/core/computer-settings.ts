import { z } from 'zod';
import { ComputerDeviceIdSchema } from './computer.js';

/** The saved document of per-computer settings that override configured defaults. */
export function computerSettingsFileSchema<T extends z.ZodType>(settings: T) {
  return z
    .object({
      version: z.literal(1),
      generation: z.uuid(),
      computers: z.record(ComputerDeviceIdSchema, settings),
    })
    .strict();
}

/** The part of the file the settings service needs; implemented by the runtime store. */
export interface ComputerSettingsRepository<T> {
  snapshot(): {
    generation: string;
    computers: Record<string, T>;
  };
  save(
    deviceId: string,
    settings: T | null,
    expectedGeneration: string,
  ): Promise<{ generation: string }>;
}
