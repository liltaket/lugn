import { describe, expect, it } from 'vitest';
import { cleanupError, runCleanup } from '../src/runtime/cleanup.js';

describe('runCleanup', () => {
  it('runs every step in order, awaiting each, even after a failure', async () => {
    const order: string[] = [];
    const failures = await runCleanup([
      () => order.push('a'),
      async () => {
        await Promise.resolve();
        order.push('b');
        throw new Error('b failed');
      },
      () => {
        order.push('c');
        throw new Error('c failed');
      },
      async () => {
        order.push('d');
      },
    ]);

    expect(order).toEqual(['a', 'b', 'c', 'd']);
    expect(failures.map((f) => (f as Error).message)).toEqual([
      'b failed',
      'c failed',
    ]);
  });
  it('reports nothing when every step succeeds', async () => {
    expect(await runCleanup([() => undefined, async () => undefined])).toEqual(
      [],
    );
  });
});

describe('cleanupError', () => {
  it('returns a single failure unchanged and gathers several', () => {
    const one = new Error('one');
    expect(cleanupError([one])).toBe(one);
    const gathered = cleanupError([one, new Error('two')]);
    expect(gathered).toBeInstanceOf(AggregateError);
    expect((gathered as AggregateError).errors).toHaveLength(2);
  });
});
