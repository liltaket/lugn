import { createSocket } from 'node:dgram';
import type { Lb100Transport } from '../adapters/lb100.js';
import { ipv4BroadcastAddresses } from './lamp15-transport.js';

/**
 * UDP and HTTP to the LB100 strip. Replies carry the sender's address so the
 * controller can match them; the socket may broadcast (for discovery) and
 * does not keep the process alive.
 */
export function createLb100Transport(
  fetcher: typeof fetch = fetch,
): Lb100Transport {
  const socket = createSocket('udp4');
  const listeners = new Set<(bytes: Uint8Array, address: string) => void>();
  let closed = false;
  socket.on('message', (message, remote) => {
    for (const listener of listeners) listener(message, remote.address);
  });
  // A send to an unreachable strip must not crash Lugn; a missing reply is
  // how the controller learns about it.
  socket.on('error', () => undefined);
  socket.bind(0, () => {
    socket.setBroadcast(true);
    socket.unref();
  });
  return {
    send(address, port, bytes) {
      if (closed) return;
      socket.send(bytes, port, address, () => undefined);
    },
    onReply(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async getJson(url, timeoutMs) {
      try {
        const response = await fetcher(url, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return null;
        }
        return (await response.json()) as unknown;
      } catch {
        return null;
      }
    },
    async post(url, timeoutMs) {
      try {
        const response = await fetcher(url, {
          method: 'POST',
          signal: AbortSignal.timeout(timeoutMs),
        });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    },
    broadcastAddresses: () => ipv4BroadcastAddresses(),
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
