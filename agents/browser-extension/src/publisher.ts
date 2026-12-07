import {
  buildSnapshot,
  snapshotKey,
  type MediaReport,
  type TabInput,
  type WindowInput,
} from './model.js';
import {
  COALESCE_MS,
  KEEPALIVE_MS,
  type HelloWire,
  type SnapshotWire,
  type WindowState,
} from './protocol.js';

export type NativePort = {
  postMessage(message: unknown): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
  disconnect(): void;
};

/** One browser window with its tabs, as the browser reports it. */
export type WindowSnapshot = {
  id: number;
  focused: boolean;
  state: WindowState;
  tabs: ReadonlyArray<{
    id: number;
    active: boolean;
    audible: boolean;
    url: string | undefined;
  }>;
};

export type PublisherEnv = {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  connect(): NativePort;
  queryWindows(): Promise<readonly WindowSnapshot[]>;
  extensionVersion: string;
  browserName: string;
};

const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;

/**
 * Keeps the native host connected and sends it a complete snapshot after every
 * change (coalesced) and every few seconds as a keepalive. It is the only thing
 * that talks to the host; everything it knows about pages stays in memory here.
 */
export class BrowserContextPublisher {
  private port: NativePort | null = null;
  private seq = 0;
  private lastKey = '';
  private lastSentAt = 0;
  /** When a snapshot that differed from the one before was last posted. */
  private lastChangeAt = -Infinity;
  private pending: unknown = null;
  private keepalive: unknown = null;
  private reconnect: unknown = null;
  private backoff = RECONNECT_MIN_MS;
  private disposed = false;
  private sending = false;
  private again = false;
  private readonly pageAt = new Map<number, number>();
  private readonly activatedAt = new Map<number, number>();
  private readonly focusedAt = new Map<number, number>();
  private readonly media = new Map<number, MediaReport>();

  constructor(private readonly env: PublisherEnv) {}

  start(): void {
    this.connect();
  }

  dispose(): void {
    this.disposed = true;
    for (const handle of [this.pending, this.keepalive, this.reconnect])
      if (handle !== null) this.env.clearTimeout(handle);
    this.pending = this.keepalive = this.reconnect = null;
    this.port?.disconnect();
    this.port = null;
  }

  noteTabActivated(tabId: number): void {
    this.activatedAt.set(tabId, this.env.now());
    this.schedule();
  }
  noteUrl(tabId: number): void {
    this.pageAt.set(tabId, this.env.now());
    this.schedule();
  }
  noteFocus(windowId: number): void {
    // WINDOW_ID_NONE (-1) means no browser window has focus.
    if (windowId >= 0) this.focusedAt.set(windowId, this.env.now());
    this.schedule();
  }
  noteMedia(tabId: number, report: MediaReport | null): void {
    if (report) this.media.set(tabId, report);
    else this.media.delete(tabId);
    this.schedule();
  }
  noteTabRemoved(tabId: number): void {
    this.pageAt.delete(tabId);
    this.activatedAt.delete(tabId);
    this.media.delete(tabId);
    this.schedule();
  }
  /** Anything else that may have changed: audible, window state, new tab. */
  noteChange(): void {
    this.schedule();
  }

  private connect(): void {
    if (this.disposed || this.port) return;
    let port: NativePort;
    try {
      port = this.env.connect();
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.port = port;
    this.seq = 0;
    this.lastKey = '';
    port.onMessage.addListener((message) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        (message as { type?: unknown }).type === 'welcome'
      )
        this.backoff = RECONNECT_MIN_MS;
    });
    port.onDisconnect.addListener(() => {
      if (this.port === port) this.port = null;
      if (this.keepalive !== null) this.env.clearTimeout(this.keepalive);
      this.keepalive = null;
      this.scheduleReconnect();
    });
    const hello: HelloWire = {
      type: 'hello',
      protocol: 1,
      extension_version: this.env.extensionVersion,
      browser: this.env.browserName,
    };
    port.postMessage(hello);
    void this.send(true);
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnect !== null) return;
    this.reconnect = this.env.setTimeout(() => {
      this.reconnect = null;
      this.connect();
    }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
  }

  /**
   * Leading and trailing: the first change after a quiet spell is sent at once;
   * further changes within `COALESCE_MS` of a posted change wait for the end of
   * that window and go out as one snapshot of the final state.
   */
  private schedule(): void {
    if (this.disposed || !this.port || this.pending !== null) return;
    const wait = Math.min(
      COALESCE_MS,
      this.lastChangeAt + COALESCE_MS - this.env.now(),
    );
    if (wait <= 0) {
      void this.send(false);
      return;
    }
    this.pending = this.env.setTimeout(() => {
      this.pending = null;
      void this.send(false);
    }, wait);
  }

  private async send(force: boolean): Promise<void> {
    if (this.sending) {
      this.again = true;
      return;
    }
    this.sending = true;
    try {
      const port = this.port;
      if (!port || this.disposed) return;
      const snapshot = await this.snapshot();
      if (this.port !== port || this.disposed) return;
      const key = snapshotKey(snapshot);
      const now = this.env.now();
      if (
        !force &&
        key === this.lastKey &&
        now - this.lastSentAt < KEEPALIVE_MS
      )
        return;
      // A keepalive of an unchanged world does not open a window.
      if (key !== this.lastKey) this.lastChangeAt = now;
      this.lastKey = key;
      this.lastSentAt = now;
      this.seq += 1;
      port.postMessage({ ...snapshot, seq: this.seq });
      if (this.keepalive !== null) this.env.clearTimeout(this.keepalive);
      this.keepalive = null;
      this.armKeepalive();
    } catch {
      // The browser refused a query or the port closed; the next change or
      // the keepalive below retries.
    } finally {
      this.sending = false;
      // Whatever happened, a connected publisher always has a keepalive, so
      // one refused query never silences the feed until the next browser event.
      this.armKeepalive();
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    }
  }

  private armKeepalive(): void {
    if (this.disposed || !this.port || this.keepalive !== null) return;
    this.keepalive = this.env.setTimeout(() => {
      this.keepalive = null;
      void this.send(true);
    }, KEEPALIVE_MS);
  }

  private async snapshot(): Promise<SnapshotWire> {
    const windows = await this.env.queryWindows();
    const windowInputs: WindowInput[] = [];
    const tabInputs: TabInput[] = [];
    const seen = new Set<number>();
    for (const window of windows) {
      windowInputs.push({
        id: window.id,
        focused: window.focused,
        focusedAt: this.focusedAt.get(window.id) ?? null,
        state: window.state,
      });
      for (const tab of window.tabs) {
        seen.add(tab.id);
        tabInputs.push({
          id: tab.id,
          windowId: window.id,
          active: tab.active,
          audible: tab.audible,
          url: tab.url,
          pageAt: this.pageAt.get(tab.id) ?? null,
          activatedAt: this.activatedAt.get(tab.id) ?? null,
          media: this.media.get(tab.id) ?? null,
        });
      }
    }
    // Forget tabs that no longer exist so the maps stay as small as the tab list.
    for (const map of [this.pageAt, this.activatedAt, this.media])
      for (const id of map.keys()) if (!seen.has(id)) map.delete(id);
    return buildSnapshot({
      now: this.env.now(),
      seq: 0,
      windows: windowInputs,
      tabs: tabInputs,
    });
  }
}
