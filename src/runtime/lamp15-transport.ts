import { createSocket } from 'node:dgram';
import type { Lamp15Transport } from '../adapters/lamp15.js';

/**
 * UDP and HTTP to the lamp15 bar at an IPv4 address. Replies are accepted
 * only from that address. The socket does not keep the process alive.
 */
export function createLamp15Transport(
  host: string,
  fetcher: typeof fetch = fetch,
): Lamp15Transport {
  const socket = createSocket('udp4');
  const listeners = new Set<(bytes: Uint8Array) => void>();
  let closed = false;
  socket.on('message', (message, remote) => {
    if (remote.address !== host) return;
    for (const listener of listeners) listener(message);
  });
  // A send to an unreachable lamp must not crash Lugn; a missing reply is
  // how the controller learns about it.
  socket.on('error', () => undefined);
  socket.bind(0, () => socket.unref());
  return {
    send(port, bytes) {
      if (closed) return;
      socket.send(bytes, port, host, () => undefined);
    },
    onReply(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async post(path) {
      try {
        const response = await fetcher(`http://${host}${path}`, {
          method: 'POST',
          signal: AbortSignal.timeout(3_000),
        });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    },
  };
}
