import { createSocket } from 'node:dgram';
import type { AudioFeaturesTransport } from '../adapters/audio-features.js';

/**
 * The UDP port the computer's music measurements arrive on. A taken port only
 * costs the beat (logged once); the socket does not keep the process alive.
 */
export function createAudioFeaturesTransport(
  onError: (message: string) => void = () => undefined,
): AudioFeaturesTransport {
  return {
    listen(port, listener) {
      const socket = createSocket('udp4');
      let closed = false;
      socket.on('message', (message, remote) =>
        listener(message, remote.address),
      );
      socket.on('error', (error) => {
        onError(`music measurements: UDP ${port}: ${error.message}`);
      });
      socket.bind(port, () => socket.unref());
      return () => {
        if (closed) return;
        closed = true;
        try {
          socket.close();
        } catch {
          // already closed
        }
      };
    },
  };
}
