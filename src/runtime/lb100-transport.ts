import { createSocket, type Socket } from 'node:dgram';
import type { Lb100Transport } from '../adapters/lb100.js';
import {
  createReplySocket,
  ipv4BroadcastAddresses,
} from './lamp15-transport.js';

/**
 * UDP and HTTP to the LB100 strip. Replies carry the sender's address so the
 * controller can match them; the socket may broadcast (for discovery) and
 * does not keep the process alive. `listen` opens a second socket on a fixed
 * port for the strips' announces.
 */
export function createLb100Transport(
  fetcher: typeof fetch = fetch,
): Lb100Transport {
  const udp = createReplySocket();
  const listening = new Set<Socket>();
  return {
    send: udp.send,
    onReply: udp.onReply,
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
    listen(port, listener) {
      if (udp.closed) return () => undefined;
      // Shared with any other listener on the port (a second Lugn, a probe).
      const announces = createSocket({ type: 'udp4', reuseAddr: true });
      announces.on('message', (message, remote) =>
        listener(message, remote.address),
      );
      // A taken or refused port only costs the announces; polls still work.
      announces.on('error', () => undefined);
      announces.bind(port, () => announces.unref());
      listening.add(announces);
      return () => {
        if (!listening.delete(announces)) return;
        try {
          announces.close();
        } catch {
          // Already closed.
        }
      };
    },
    close() {
      if (udp.closed) return;
      for (const announces of listening)
        try {
          announces.close();
        } catch {
          // Already closed.
        }
      listening.clear();
      udp.close();
    },
  };
}
