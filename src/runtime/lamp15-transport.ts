import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import type { Lamp15Transport } from '../adapters/lamp15.js';

/**
 * The directed broadcast address of every IPv4 interface that is up, plus
 * the limited broadcast, for finding the lamp when its address is unknown.
 *
 * Listing interfaces needs a netlink socket, which the hardened service
 * (`RestrictAddressFamilies`) does not have: `networkInterfaces()` then
 * throws, and the limited broadcast alone has to do.
 */
export function ipv4BroadcastAddresses(
  read: typeof networkInterfaces = networkInterfaces,
): string[] {
  const addresses = new Set<string>(['255.255.255.255']);
  let interfaces: ReturnType<typeof networkInterfaces>;
  try {
    interfaces = read();
  } catch {
    return [...addresses];
  }
  for (const entries of Object.values(interfaces))
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const address = entry.address.split('.').map(Number);
      const mask = entry.netmask.split('.').map(Number);
      if (address.length !== 4 || mask.length !== 4) continue;
      addresses.add(
        address
          .map((part, index) => (part | (~mask[index]! & 255)) & 255)
          .join('.'),
      );
    }
  return [...addresses];
}

/**
 * UDP and HTTP to the lamp15 bar. Replies carry the sender's address so the
 * controller can match them; the socket may broadcast (for discovery) and
 * does not keep the process alive.
 */
export function createLamp15Transport(
  fetcher: typeof fetch = fetch,
): Lamp15Transport {
  const udp = createReplySocket();
  return {
    send: udp.send,
    onReply: udp.onReply,
    async post(address, path) {
      try {
        const response = await fetcher(`http://${address}${path}`, {
          method: 'POST',
          signal: AbortSignal.timeout(3_000),
        });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    },
    broadcastAddresses: () => ipv4BroadcastAddresses(),
    close() {
      udp.close();
    },
  };
}

/**
 * A UDP socket that may broadcast (for discovery) and does not keep the
 * process alive. Replies go to every listener with the sender's address, so a
 * controller can match them.
 */
export function createReplySocket() {
  const socket = createSocket('udp4');
  const listeners = new Set<(bytes: Uint8Array, address: string) => void>();
  let closed = false;
  socket.on('message', (message, remote) => {
    for (const listener of listeners) listener(message, remote.address);
  });
  // A send to an unreachable device must not crash Lugn; a missing reply is
  // how the controller learns about it.
  socket.on('error', () => undefined);
  socket.bind(0, () => {
    socket.setBroadcast(true);
    socket.unref();
  });
  return {
    get closed() {
      return closed;
    },
    send(address: string, port: number, bytes: Uint8Array): void {
      if (!closed) socket.send(bytes, port, address, () => undefined);
    },
    onReply(
      listener: (bytes: Uint8Array, address: string) => void,
    ): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close(): void {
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
