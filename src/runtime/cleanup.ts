/** One shutdown action; a returned promise is awaited before the next step. */
export type CleanupStep = () => unknown;

/**
 * Runs every step in order, even after one throws or rejects, and returns the
 * failures in the order they happened. Order matters to the caller: producers
 * stop before persistence is flushed, and the engine is disposed last.
 */
export async function runCleanup(
  steps: readonly CleanupStep[],
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

/** The single failure itself, or all of them gathered into one error. */
export function cleanupError(failures: readonly unknown[]): unknown {
  return failures.length === 1
    ? failures[0]
    : new AggregateError(failures, 'runtime cleanup failed');
}
