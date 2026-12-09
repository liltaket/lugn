import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

/** True for the error a missing file or directory raises. */
export function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/**
 * Reads a regular file of at most `maxBytes` without following symbolic
 * links. Resolves undefined when it does not exist; anything else wrong with
 * it throws.
 */
export async function readPrivateFile(
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const entry = await lstat(filePath);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > maxBytes)
      throw new Error('Invalid file');
    handle = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes)
      throw new Error('Invalid file');
    const text = await handle.readFile('utf8');
    if (Buffer.byteLength(text) > maxBytes) throw new Error('Invalid file');
    return text;
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Replaces `filePath` with `text` atomically: a private (0600) temporary file
 * in a private (0700) directory is synced, then renamed over the target. The
 * rename is refused when the directory was swapped meanwhile or the target is
 * not a regular file. `beforeRename` may veto the commit by throwing;
 * `afterRename` runs once it is committed, before the temporary file cleanup.
 * Any failure throws; the caller maps it to its own error.
 */
export async function writePrivateFile(
  filePath: string,
  text: string,
  hooks: {
    temporaryPath?: string;
    beforeRename?: () => void;
    afterRename?: () => void;
  } = {},
): Promise<void> {
  const directory = dirname(filePath);
  const temporaryPath =
    hooks.temporaryPath ?? `${filePath}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('Invalid directory');
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    const current = await lstat(directory);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== info.dev ||
      current.ino !== info.ino
    )
      throw new Error('Directory changed');
    try {
      const target = await lstat(filePath);
      if (!target.isFile() || target.isSymbolicLink())
        throw new Error('Invalid target');
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    hooks.beforeRename?.();
    await rename(temporaryPath, filePath);
    hooks.afterRename?.();
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
  }
}

/** Flushes a directory entry for power-loss durability; false when that failed. */
export async function syncDirectory(directory: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      directory,
      constants.O_RDONLY |
        (constants.O_DIRECTORY ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Runs `operation` after every earlier one on `queue`, whatever their outcome. */
export class SerialQueue {
  private pending: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation);
    this.pending = next.catch(() => undefined);
    return next;
  }

  /** Resolves once everything queued so far has settled. */
  async idle(): Promise<void> {
    await this.pending;
  }
}
