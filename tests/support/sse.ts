/**
 * Reads server-sent-event frames from a fetch response body. One streaming
 * decoder serves the whole response, so a multibyte character split across
 * chunks decodes intact, and each `next()` returns exactly one frame even when
 * a chunk holds several.
 */
export function sseReader(reader: {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
}) {
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    /** The next frame's `data:` payload, parsed as JSON. */
    next: async <T>(): Promise<T> => {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Stream ended');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const end = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      if (data === undefined)
        throw new Error(`Event frame without a data line: ${frame}`);
      return JSON.parse(data.slice(6)) as T;
    },
  };
}
