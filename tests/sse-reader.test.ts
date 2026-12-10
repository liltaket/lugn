import { describe, expect, it } from 'vitest';
import { sseReader } from './support/sse.js';

/** A reader that yields the given chunks, then reports the end of the stream. */
function chunks(...parts: Uint8Array[]) {
  const queue = [...parts];
  return {
    read: async () =>
      queue.length > 0
        ? { done: false, value: queue.shift()! }
        : { done: true as const, value: undefined },
  };
}
const bytes = (text: string) => new TextEncoder().encode(text);

describe('SSE test reader', () => {
  it('keeps a multibyte character that is split across chunks', async () => {
    const all = bytes('data: {"title":"Sömn å ä"}\n\n');
    const split = all.indexOf(0xc3) + 1; // between the two bytes of "ö"
    const events = sseReader(chunks(all.slice(0, split), all.slice(split)));
    expect(await events.next()).toEqual({ title: 'Sömn å ä' });
  });

  it('returns one frame per call when a chunk holds several', async () => {
    const events = sseReader(
      chunks(
        bytes('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n"'),
        bytes(':3}\n\n'),
      ),
    );
    expect(await events.next()).toEqual({ n: 1 });
    expect(await events.next()).toEqual({ n: 2 });
    expect(await events.next()).toEqual({ n: 3 });
    await expect(events.next()).rejects.toThrow('Stream ended');
  });

  it('rejects a frame without a data line', async () => {
    const events = sseReader(chunks(bytes(': heartbeat\n\n')));
    await expect(events.next()).rejects.toThrow('without a data line');
  });
});
