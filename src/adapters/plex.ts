import { WebSocket as WsWebSocket, type RawData } from 'ws';
import { systemClock, type Clock, type TimerHandle } from '../core/clock.js';
import {
  PLEX_MAX_SESSIONS,
  parsePlexNotifications,
  parsePlexSessions,
  resolveAttribution,
  resolvePlacement,
  unknownPlexObservation,
  type PlexConfig,
  type PlexNotification,
  type PlexObservation,
  type PlexPlaybackSource,
  type PlexSession,
  type RawPlexSession,
} from '../core/plex.js';

/** Plex pushes a change within a second; bursts are read once. */
const DEBOUNCE_MS = 200;
/** A healthy websocket still gets its list re-read now and then. */
const SAFETY_RECONCILE_MS = 5 * 60_000;
const POLL_BUSY_MS = 15_000;
const POLL_QUIET_MS = 60_000;
/** After this long without any session the fallback poll slows down. */
const QUIET_AFTER_MS = 10 * 60_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** A socket that lived this long was healthy: its next loss starts over at 1 s. */
const STABLE_CONNECTION_MS = 30_000;
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FRAME_BYTES = 256 * 1024;
/** How long a `stopped` session stays visible so an end differs from unknown. */
const STOP_EVENT_MS = 10_000;
/** A position this far from where playback should be counts as a seek. */
const SEEK_TOLERANCE_MS = 5_000;

export type PlexSocketHandlers = {
  onOpen(): void;
  onMessage(text: string): void;
  onPong(): void;
  onClose(code: number): void;
  onError(): void;
};

export interface PlexSocket {
  ping(): void;
  close(): void;
  terminate(): void;
}

export type PlexSocketFactory = (
  url: string,
  init: {
    headers: Record<string, string>;
    handshakeTimeoutMs: number;
    maxPayloadBytes: number;
  },
  handlers: PlexSocketHandlers,
) => PlexSocket;

/** The production socket: `ws`, for request headers and real ping frames. */
export const createPlexWebSocket: PlexSocketFactory = (url, init, handlers) => {
  const socket = new WsWebSocket(url, {
    headers: init.headers,
    handshakeTimeout: init.handshakeTimeoutMs,
    maxPayload: init.maxPayloadBytes,
    perMessageDeflate: false,
    followRedirects: false,
  });
  socket.on('open', () => handlers.onOpen());
  socket.on('message', (data: RawData, isBinary: boolean) => {
    if (!isBinary) handlers.onMessage(rawToText(data));
  });
  socket.on('pong', () => handlers.onPong());
  socket.on('close', (code: number) => handlers.onClose(code));
  // Error text may name the URL; only the fact reaches the adapter.
  socket.on('error', () => handlers.onError());
  return {
    ping: () => socket.ping(),
    close: () => socket.close(),
    terminate: () => socket.terminate(),
  };
};

function rawToText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

export type PlexAdapterOptions = {
  config: Pick<
    PlexConfig,
    'baseUrl' | 'maxAgeMs' | 'users' | 'devices' | 'ignoreMediaTypes'
  > & {
    clientIdentifier: string;
    /** Keep titles and names of sessions that are not Lugn's own; default off. */
    publishOtherDetails?: boolean;
  };
  /** The credential itself, from the environment; never logged or put in a URL. */
  token: string;
  transport?: typeof fetch;
  createSocket?: PlexSocketFactory;
  clock?: Clock;
  /** Receives every observation change; counts and reason codes only. */
  onObservation?: (observation: PlexObservation) => void;
  /** Operator log lines. They never carry titles, names, URLs or the token. */
  log?: (message: string) => void;
};

type Failure = 'unreachable' | 'unauthorized' | 'malformed';
type ReadResult =
  | { ok: true; sessions: RawPlexSession[] }
  | { ok: false; failure: Failure; code: string };
type Connection = {
  id: number;
  socket: PlexSocket | undefined;
  open: boolean;
  /** Monotonic time the socket opened. */
  openedMono: number | null;
  /** The list was read on this connection: notifications keep it current. */
  reconciled: boolean;
};

const TIMERS = [
  'debounce',
  'safety',
  'poll',
  'reconnect',
  'ping',
  'pong',
  'freshness',
] as const;
type TimerName = (typeof TIMERS)[number];

/**
 * Read-only Plex Media Server playback observer.
 *
 * Plex notifications over a websocket say *when* to look; what is playing is
 * always read from `/status/sessions`. While the websocket is healthy nothing
 * else is polled beyond a slow safety read; when it is down the same endpoint
 * is polled instead. A reading that cannot be refreshed turns stale and then
 * unknown, never "nothing is playing".
 */
export class PlexAdapter implements PlexPlaybackSource {
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly clock: Clock;
  private readonly transport: typeof fetch;
  private readonly createSocket: PlexSocketFactory;
  private readonly token: string;
  private readonly clientIdentifier: string;
  private readonly maxAgeMs: number;
  private readonly config: PlexAdapterOptions['config'];
  private readonly ignored: ReadonlySet<string>;
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Map<TimerName, TimerHandle>();
  private readonly stopTimers = new Map<string, TimerHandle>();

  private running = false;
  private disposed = false;
  private connection: Connection | undefined;
  private connectionSeq = 0;
  private backoffMs = BACKOFF_START_MS;
  private inFlight: Promise<void> | undefined;
  private requestAbort: AbortController | undefined;
  private queued = false;
  private awaitingPong = false;
  /** Until the first socket opens or fails, the socket alone decides. */
  private firstSocketPending = false;

  private sessions = new Map<string, PlexSession>();
  private stopEvents = new Map<string, PlexSession>();
  private confirmedMono: number | null = null;
  private observedAt: number | null = null;
  private lastSessionSeenMono: number | null = null;
  private failure: Failure | null = null;
  /** The server or the socket went away since the last read. */
  private interrupted = false;
  private lastEmitted: string | undefined;
  private lastReason: PlexObservation['reason'] | undefined;

  constructor(private readonly options: PlexAdapterOptions) {
    if (options.token.length < 8) throw new Error('A Plex token is required');
    this.config = options.config;
    this.clock = options.clock ?? systemClock;
    this.transport = options.transport ?? fetch;
    this.createSocket = options.createSocket ?? createPlexWebSocket;
    this.token = options.token;
    this.clientIdentifier = options.config.clientIdentifier;
    this.maxAgeMs = options.config.maxAgeMs;
    this.ignored = new Set(options.config.ignoreMediaTypes);
    const url = new URL(options.config.baseUrl);
    this.baseUrl = `${url.protocol}//${url.host}`;
    this.wsUrl = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}/:/websockets/notifications`;
  }

  current(): PlexObservation {
    return structuredClone(this.observation());
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    this.firstSocketPending = true;
    this.emit();
    this.connect();
  }

  stop(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    for (const name of TIMERS) this.disarm(name);
    for (const timer of this.stopTimers.values())
      this.clock.clearTimeout(timer);
    this.stopTimers.clear();
    this.requestAbort?.abort();
    this.dropConnection();
    this.emit();
    this.listeners.clear();
  }

  /**
   * Reads the session list once. Also what the websocket, the fallback poll and
   * the safety read all call; a one-shot tool uses it without `start()`.
   */
  reconcile(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlight) {
      this.queued = true;
      return this.inFlight;
    }
    const run = this.readAndApply()
      .catch(() => this.log('read failed (INTERNAL)'))
      .finally(() => {
        this.inFlight = undefined;
        const again = this.queued;
        this.queued = false;
        if (again && this.running) void this.reconcile();
      });
    this.inFlight = run;
    return run;
  }

  // --- Reading ---------------------------------------------------------------

  private async readAndApply(): Promise<void> {
    const connection = this.connection;
    const result = await this.readSessions();
    if (this.disposed) return;
    if (!result.ok) {
      this.failure = result.failure;
      if (result.failure === 'unreachable') this.interrupted = true;
      this.log(`read failed (${result.code})`);
      this.afterRead(connection, false);
      this.emit();
      return;
    }
    this.apply(result.sessions);
    this.afterRead(connection, true);
    this.emit();
  }

  private async readSessions(): Promise<ReadResult> {
    const abort = new AbortController();
    this.requestAbort = abort;
    const timeout = this.clock.setTimeout(
      () => abort.abort(),
      REQUEST_TIMEOUT_MS,
    );
    try {
      const response = await this.transport(`${this.baseUrl}/status/sessions`, {
        method: 'GET',
        redirect: 'manual',
        signal: abort.signal,
        headers: this.headers(),
      });
      try {
        if (response.status === 401 || response.status === 403)
          return { ok: false, failure: 'unauthorized', code: 'HTTP_401' };
        if (response.status !== 200)
          return {
            ok: false,
            failure: 'unreachable',
            code: `HTTP_${response.status}`,
          };
        const text = await readBounded(response, MAX_RESPONSE_BYTES);
        let payload: unknown;
        try {
          payload = text === null ? undefined : JSON.parse(text);
        } catch {
          payload = undefined;
        }
        const parsed = parsePlexSessions(payload);
        return parsed === null
          ? { ok: false, failure: 'malformed', code: 'MALFORMED' }
          : { ok: true, sessions: parsed.sessions };
      } finally {
        void response.body?.cancel().catch(() => undefined);
      }
    } catch (error) {
      return {
        ok: false,
        failure: 'unreachable',
        code: abort.signal.aborted ? 'TIMEOUT' : failureCode(error),
      };
    } finally {
      this.clock.clearTimeout(timeout);
      if (this.requestAbort === abort) this.requestAbort = undefined;
    }
  }

  private headers(): Record<string, string> {
    return {
      Accept: 'application/json',
      'X-Plex-Token': this.token,
      'X-Plex-Client-Identifier': this.clientIdentifier,
      'X-Plex-Product': 'Lugn',
    };
  }

  // --- Building state --------------------------------------------------------

  private apply(read: RawPlexSession[]): void {
    const now = this.clock.now();
    const mono = this.clock.monotonicNow();
    const incoming = new Map<string, RawPlexSession>();
    for (const raw of read) {
      if (this.ignored.has(raw.mediaType)) continue;
      // Plex lists a stopping session for a moment; it is an end, not a state.
      if (raw.state === 'stopped') continue;
      incoming.set(raw.sessionKey, raw);
    }
    const vanished = [...this.sessions.keys()].filter(
      (key) => !incoming.has(key),
    );
    // Every known session gone right after the server was unreachable: Plex
    // restarted (or its host did). One that merely ended is a normal end.
    const reason: NonNullable<PlexSession['stopReason']> =
      this.interrupted &&
      vanished.length > 0 &&
      vanished.length === this.sessions.size
        ? 'server_restart'
        : 'ended';
    const next = new Map<string, PlexSession>();
    for (const raw of incoming.values())
      next.set(
        raw.sessionKey,
        this.build(raw, this.sessions.get(raw.sessionKey), now),
      );
    for (const key of vanished) {
      const previous = this.sessions.get(key)!;
      this.addStopEvent({
        ...previous,
        state: 'stopped',
        stateChangedAt: now,
        stopReason: reason,
      });
    }
    for (const key of incoming.keys()) this.removeStopEvent(key);
    this.sessions = next;
    this.interrupted = false;
    this.failure = null;
    this.confirmedMono = mono;
    this.observedAt = now;
    if (next.size > 0) this.lastSessionSeenMono = mono;
  }

  private build(
    raw: RawPlexSession,
    previous: PlexSession | undefined,
    now: number,
  ): PlexSession {
    const unchanged = previous !== undefined && previous.state === raw.state;
    // A position that is where playback would be keeps its old observation, so
    // an ordinary play head moving along is not a change worth publishing.
    const expected =
      previous === undefined
        ? 0
        : previous.viewOffsetMs +
          (previous.state === 'playing'
            ? Math.max(0, now - previous.positionObservedAt)
            : 0);
    const steady =
      unchanged && Math.abs(raw.viewOffsetMs - expected) <= SEEK_TOLERANCE_MS;
    const attribution = resolveAttribution(raw.user, this.config.users);
    const detailed =
      attribution === 'own' || this.config.publishOtherDetails === true;
    return {
      sessionKey: raw.sessionKey,
      state: raw.state,
      mediaType: raw.mediaType,
      title: detailed ? raw.title : null,
      grandparentTitle: detailed ? raw.grandparentTitle : null,
      viewOffsetMs: steady ? previous.viewOffsetMs : raw.viewOffsetMs,
      positionObservedAt: steady ? previous.positionObservedAt : now,
      durationMs: raw.durationMs,
      startedAt: previous?.startedAt ?? now,
      stateChangedAt: unchanged ? previous.stateChangedAt : now,
      stopReason: null,
      // Who and where is kept for attribution and placement; names are not.
      player: detailed ? raw.player : { ...raw.player, name: '' },
      user: detailed ? raw.user : { ...raw.user, name: '' },
      attribution,
      placement: resolvePlacement(raw.player, this.config.devices),
    };
  }

  private addStopEvent(session: PlexSession): void {
    this.removeStopEvent(session.sessionKey);
    this.stopEvents.set(session.sessionKey, session);
    if (!this.running) return;
    this.stopTimers.set(
      session.sessionKey,
      this.clock.setTimeout(() => {
        this.stopTimers.delete(session.sessionKey);
        this.stopEvents.delete(session.sessionKey);
        this.emit();
      }, STOP_EVENT_MS),
    );
  }

  private removeStopEvent(key: string): void {
    this.stopEvents.delete(key);
    const timer = this.stopTimers.get(key);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.stopTimers.delete(key);
  }

  // --- Scheduling ------------------------------------------------------------

  private afterRead(connection: Connection | undefined, ok: boolean): void {
    if (!this.running) return;
    const current =
      connection !== undefined &&
      connection === this.connection &&
      connection.open;
    if (ok) {
      this.armFreshness();
      // A good read does not prove the socket stable: backoff resets on a pong
      // or after the connection has stayed up (see `socketDown`).
      if (current) connection.reconciled = true;
    } else if (current) {
      // Notifications cannot keep a list current that cannot be read: poll.
      connection.reconciled = false;
    }
    this.reschedule();
  }

  /** One place decides what keeps the reading current: socket, or polling. */
  private reschedule(): void {
    if (!this.running) return;
    const healthy =
      this.connection?.open === true && this.connection.reconciled;
    if (healthy) {
      this.disarm('poll');
      if (!this.timers.has('safety'))
        this.arm('safety', SAFETY_RECONCILE_MS, () => {
          this.timers.delete('safety');
          void this.reconcile();
          this.reschedule();
        });
      return;
    }
    this.disarm('safety');
    if (this.firstSocketPending) return;
    if (this.timers.has('poll')) return;
    const quiet =
      this.lastSessionSeenMono === null ||
      this.clock.monotonicNow() - this.lastSessionSeenMono > QUIET_AFTER_MS;
    this.arm('poll', quiet ? POLL_QUIET_MS : POLL_BUSY_MS, () => {
      this.timers.delete('poll');
      void this.reconcile().finally(() => this.reschedule());
    });
  }

  private armFreshness(): void {
    if (!this.running || this.confirmedMono === null) return;
    this.disarm('freshness');
    const remaining =
      this.confirmedMono + this.maxAgeMs - this.clock.monotonicNow();
    this.arm('freshness', Math.max(1, remaining), () => {
      this.timers.delete('freshness');
      if (
        this.confirmedMono !== null &&
        this.clock.monotonicNow() - this.confirmedMono < this.maxAgeMs
      )
        this.armFreshness();
      this.emit();
    });
  }

  private arm(name: TimerName, delayMs: number, callback: () => void): void {
    this.disarm(name);
    this.timers.set(name, this.clock.setTimeout(callback, delayMs));
  }

  private disarm(name: TimerName): void {
    const timer = this.timers.get(name);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.timers.delete(name);
  }

  // --- Websocket -------------------------------------------------------------

  private connect(): void {
    if (!this.running) return;
    const connection: Connection = {
      id: ++this.connectionSeq,
      socket: undefined,
      open: false,
      openedMono: null,
      reconciled: false,
    };
    this.connection = connection;
    const live = (): boolean => this.running && this.connection === connection;
    try {
      connection.socket = this.createSocket(
        this.wsUrl,
        {
          headers: this.headers(),
          handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
          maxPayloadBytes: MAX_FRAME_BYTES,
        },
        {
          onOpen: () => {
            if (!live()) return;
            connection.open = true;
            connection.openedMono = this.clock.monotonicNow();
            this.firstSocketPending = false;
            this.log('websocket connected');
            this.armPing();
            void this.reconcile();
          },
          onMessage: (text) => {
            if (live()) this.receive(text);
          },
          onPong: () => {
            if (!live()) return;
            this.backoffMs = BACKOFF_START_MS;
            this.heard(connection);
          },
          onClose: (code) => {
            if (live()) this.socketDown(connection, `close_${code}`);
          },
          onError: () => {
            if (live()) this.socketDown(connection, 'error');
          },
        },
      );
    } catch {
      this.socketDown(connection, 'error');
    }
  }

  private socketDown(connection: Connection, code: string): void {
    if (this.connection !== connection) return;
    const wasOpen = connection.open;
    this.firstSocketPending = false;
    if (wasOpen) this.interrupted = true;
    if (
      wasOpen &&
      connection.openedMono !== null &&
      this.clock.monotonicNow() - connection.openedMono >= STABLE_CONNECTION_MS
    )
      this.backoffMs = BACKOFF_START_MS;
    this.dropConnection();
    if (!this.running) return;
    this.log(
      `websocket ${wasOpen ? 'lost' : 'unavailable'} (${code}); polling until it returns`,
    );
    this.arm('reconnect', this.backoffMs, () => {
      this.timers.delete('reconnect');
      this.connect();
    });
    this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
    this.reschedule();
  }

  private dropConnection(): void {
    const connection = this.connection;
    this.connection = undefined;
    this.disarm('ping');
    this.disarm('pong');
    this.awaitingPong = false;
    if (connection?.socket === undefined) return;
    try {
      connection.socket.terminate();
    } catch {
      /* The socket is already gone. */
    }
  }

  private armPing(): void {
    this.arm('ping', PING_INTERVAL_MS, () => {
      const connection = this.connection;
      if (connection?.open !== true) return;
      this.awaitingPong = true;
      try {
        connection.socket?.ping();
      } catch {
        this.socketDown(connection, 'ping');
        return;
      }
      this.arm('pong', PONG_TIMEOUT_MS, () => {
        this.timers.delete('pong');
        if (this.connection === connection && this.awaitingPong)
          this.socketDown(connection, 'silent');
      });
      this.armPing();
    });
  }

  /**
   * Any frame proves the connection; once reconciled it confirms the reading,
   * unless the last read failed: a live socket must not vouch for a list that
   * cannot be read.
   */
  private heard(connection: Connection): void {
    this.awaitingPong = false;
    this.disarm('pong');
    if (connection.reconciled && this.failure === null) {
      this.confirmedMono = this.clock.monotonicNow();
      this.armFreshness();
    }
  }

  private receive(text: string): void {
    const connection = this.connection;
    if (connection === undefined) return;
    this.heard(connection);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    const notifications = parsePlexNotifications(payload);
    if (notifications.some((entry) => this.worthReading(entry)))
      this.scheduleRead();
  }

  /** Only what could change the list: repeats of known state are not news. */
  private worthReading(entry: PlexNotification): boolean {
    const known = this.sessions.get(entry.sessionKey);
    if (known === undefined) return entry.state !== 'stopped';
    if (entry.state !== known.state) return true;
    if (entry.viewOffsetMs === null) return false;
    const expected =
      known.viewOffsetMs +
      (known.state === 'playing'
        ? Math.max(0, this.clock.now() - known.positionObservedAt)
        : 0);
    return Math.abs(entry.viewOffsetMs - expected) > SEEK_TOLERANCE_MS;
  }

  private scheduleRead(): void {
    if (this.timers.has('debounce')) return;
    this.arm('debounce', DEBOUNCE_MS, () => {
      this.timers.delete('debounce');
      void this.reconcile();
    });
  }

  // --- Observation -----------------------------------------------------------

  private observation(): PlexObservation {
    if (this.disposed) return unknownPlexObservation('stopped');
    const fresh =
      this.confirmedMono !== null &&
      this.clock.monotonicNow() - this.confirmedMono < this.maxAgeMs;
    if (this.failure === 'unauthorized')
      return unknownPlexObservation('unauthorized');
    if (fresh) {
      // Live sessions first; just-ended ones only fill what is left.
      const live = [...this.sessions.values()].slice(0, PLEX_MAX_SESSIONS);
      const ended = [...this.stopEvents.values()].slice(
        0,
        PLEX_MAX_SESSIONS - live.length,
      );
      return {
        availability: 'online',
        freshness: 'fresh',
        reason: 'live',
        observedAt: this.observedAt,
        sessions: [...live, ...ended].sort(
          (a, b) =>
            a.startedAt - b.startedAt ||
            a.sessionKey.localeCompare(b.sessionKey),
        ),
      };
    }
    const stale = this.confirmedMono !== null;
    if (this.failure === 'unreachable')
      return {
        availability: 'offline',
        freshness: stale ? 'stale' : 'unknown',
        reason: 'unreachable',
        observedAt: null,
        sessions: [],
      };
    if (this.failure === 'malformed')
      return {
        availability: 'unknown',
        freshness: stale ? 'stale' : 'unknown',
        reason: 'malformed',
        observedAt: null,
        sessions: [],
      };
    return {
      availability: 'unknown',
      freshness: stale ? 'stale' : 'unknown',
      reason: stale ? 'stale' : 'awaiting_state',
      observedAt: null,
      sessions: [],
    };
  }

  private emit(): void {
    const observation = this.observation();
    // `observedAt` moves with every read; only real changes are announced.
    const key = JSON.stringify({ ...observation, observedAt: null });
    if (key === this.lastEmitted) return;
    this.lastEmitted = key;
    if (observation.reason !== this.lastReason) {
      this.lastReason = observation.reason;
      this.log(
        `observation ${observation.reason} (${observation.sessions.length} session${observation.sessions.length === 1 ? '' : 's'})`,
      );
    }
    try {
      this.options.onObservation?.(structuredClone(observation));
    } catch {
      /* A consumer error must not stop the observer. */
    }
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        /* A controller error must not break delivery. */
      }
    }
  }

  private log(message: string): void {
    this.options.log?.(`plex: ${message}`.replaceAll(this.token, '[redacted]'));
  }
}

/** Reads at most `max` bytes as text; null when the body is larger. */
async function readBounded(
  response: Response,
  max: number,
): Promise<string | null> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max))
    return null;
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) return null;
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/** A short code for logs; never the error text, which can echo a URL. */
function failureCode(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code =
    typeof cause?.code === 'string'
      ? cause.code
      : (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code)
    ? code
    : 'NETWORK_ERROR';
}
