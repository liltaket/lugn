import { z } from 'zod';
import type { DynamicFront } from './dynamic-context.js';

const workPageCategories = ['assistant', 'mail', 'docs', 'code'] as const;

/**
 * Full screen and hands off is watching, whatever is playing it.
 *
 * Some players say nothing Dynamisk can read as video (a TV app, a stream on an
 * unknown site), so a full-screen window left alone for a few seconds counts as
 * a cinema by itself. Work is the exception: a terminal, an editor or a mail
 * page filling the screen is being read, not watched.
 *
 * Once it counts, a touch of the mouse or a volume key does not end it. Leaving
 * full screen does, and so does using the computer without a pause for
 * `releaseMs`.
 *
 * It needs the age of the last input from the desktop agent (the device block of
 * computer state v1); without that nothing here ever applies.
 */
export const FullscreenStillConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** No keyboard or pointer input for this long, in full screen. */
    afterMs: z.number().int().min(2_000).max(600_000).default(5_000),
    /** Use without a pause for this long hands the room back to the desk. */
    releaseMs: z.number().int().min(5_000).max(600_000).default(30_000),
    /**
     * Applications that are never watched. A name matches a whole part of the
     * application id or window class (`konsole` matches `org.kde.konsole`).
     */
    workApps: z
      .array(z.string().regex(/^[a-z0-9]{1,32}$/))
      .max(64)
      .default(() => [
        'konsole',
        'kitty',
        'alacritty',
        'wezterm',
        'ghostty',
        'foot',
        'terminal',
        'code',
        'codium',
        'cursor',
        'zed',
        'kate',
        'kwrite',
        'jetbrains',
        'libreoffice',
        'okular',
        'obsidian',
        'thunderbird',
        'dolphin',
        'plasmashell',
      ]),
    /** Browser page categories that are read, not watched. */
    workPages: z
      .array(z.enum(workPageCategories))
      .default(() => [...workPageCategories]),
  })
  .strict();
export type FullscreenStillConfig = z.output<
  typeof FullscreenStillConfigSchema
>;

export function isWorkInFront(
  app: { id: string | null; resourceClass: string | null } | null,
  front: DynamicFront | null | undefined,
  config: Pick<FullscreenStillConfig, 'workApps' | 'workPages'>,
): boolean {
  if (
    front?.kind === 'other_page' &&
    (config.workPages as readonly string[]).includes(front.category)
  )
    return true;
  const parts = `${app?.id ?? ''} ${app?.resourceClass ?? ''}`
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return parts.some((part) => config.workApps.includes(part));
}

export type FullscreenStillMemory = {
  /** The room is dark because of this rule. */
  watching: boolean;
  /** When use without a pause began, while watching. */
  busySince: number | null;
};

export const emptyFullscreenStillMemory = (): FullscreenStillMemory => ({
  watching: false,
  busySince: null,
});

export type FullscreenStillComputer = {
  fullscreen: boolean | null;
  locked: boolean | null;
  /** 0 while there is input; absent when the agent cannot tell. */
  quietMs?: number;
  workInFront?: boolean;
};

/** Pure: `now` is a monotonic time and the memory carries everything else. */
export function stepFullscreenStill(
  memory: FullscreenStillMemory,
  now: number,
  computer: FullscreenStillComputer | null,
  config: FullscreenStillConfig,
): { memory: FullscreenStillMemory; recheckInMs: number | null } {
  const none = {
    memory: emptyFullscreenStillMemory(),
    recheckInMs: null,
  };
  if (
    !config.enabled ||
    !computer ||
    computer.quietMs === undefined ||
    computer.fullscreen !== true ||
    computer.locked === true ||
    computer.workInFront === true
  )
    return none;
  const { quietMs } = computer;
  if (quietMs >= config.afterMs)
    return {
      memory: { watching: true, busySince: null },
      recheckInMs: null,
    };
  // Quiet again, but not for long enough yet to count from the start.
  const settling = quietMs > 0 ? config.afterMs - quietMs : null;
  if (!memory.watching) return { ...none, recheckInMs: settling };
  if (settling !== null)
    return {
      memory: { watching: true, busySince: null },
      recheckInMs: settling,
    };
  const busySince = memory.busySince ?? now;
  const left = busySince + config.releaseMs - now;
  if (left <= 0) return none;
  return { memory: { watching: true, busySince }, recheckInMs: left };
}
