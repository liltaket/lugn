import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The consumer fixtures under tests/fixtures/computer-* are independent copies
 * of the agent's wire examples and schemas, so the consumer tests run without
 * the agent. The agent directory owns the contract; this keeps the copies from
 * drifting.
 */
const protocol = new URL('../agents/linux/protocol/', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);
const directories = readdirSync(fixtures, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith('computer-'))
  .map((entry) => entry.name)
  .sort();

describe('computer protocol fixtures', () => {
  it('finds the consumer fixture directories', () => {
    expect(directories).toEqual([
      'computer-control',
      'computer-display',
      'computer-mqtt',
    ]);
  });

  describe.each(directories)('%s', (directory) => {
    const dir = new URL(`${directory}/`, fixtures);
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'));

    it('has fixtures', () => {
      expect(files.length).toBeGreaterThan(0);
    });

    it.each(files)(
      '%s is byte-identical to the agent protocol copy',
      (name) => {
        const canonical = new URL(name, protocol);
        const expected = readFileSync(canonical, 'utf8');
        expect(readFileSync(new URL(name, dir), 'utf8')).toBe(expected);
      },
    );
  });
});
