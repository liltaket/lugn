import { Socket } from 'node:net';

/** How long a stopped runtime gets to end on its own. */
const exitGraceMs = 5_000;

type LingeringHost = Pick<NodeJS.Process, 'exit' | 'getActiveResourcesInfo'> & {
  /** Node's undocumented list of open handles; used only to name peers. */
  _getActiveHandles?: () => unknown[];
};

/**
 * Ends a process that is still running after the runtime has stopped and saved
 * its state. A WebSocket whose peer never answers the close (Node cannot
 * terminate it), or a handle that was missed, would otherwise keep the process
 * until the service manager kills it, with room control down meanwhile. The
 * warning names what was left, and the peer of every open TCP socket, so it
 * can be fixed.
 */
export function exitWhenLingering(
  graceMs = exitGraceMs,
  host: LingeringHost = globalThis.process as LingeringHost,
): void {
  setTimeout(() => {
    const peers = openPeers(host);
    console.warn(
      `[lugn] still running ${graceMs / 1000} s after stopping (${host.getActiveResourcesInfo().join(', ')})${peers.length > 0 ? `; open connections to ${peers.join(', ')}` : ''}; exiting`,
    );
    host.exit();
  }, graceMs).unref();
}

function openPeers(host: LingeringHost): string[] {
  try {
    return (host._getActiveHandles?.() ?? []).flatMap((handle) =>
      handle instanceof Socket && handle.remoteAddress
        ? [
            handle.remoteAddress.includes(':')
              ? `[${handle.remoteAddress}]:${handle.remotePort}`
              : `${handle.remoteAddress}:${handle.remotePort}`,
          ]
        : [],
    );
  } catch {
    return [];
  }
}
