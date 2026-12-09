import {
  readDuolingoProfile,
  readLessonEntityState,
  type LessonReading,
} from '../core/duolingo.js';
import {
  mayNameEntity,
  stateEntityId,
} from './home-assistant-entity-filter.js';

const PROFILE_URL = 'https://www.duolingo.com/2017-06-30/users';
const MAX_BYTES = 256 * 1024;

type Fetch = typeof fetch;

/**
 * Reads whether today's lesson is done from Duolingo's public profile. This is
 * Duolingo's own web API, not a published one: no login, only the username.
 * A failure of any kind is an unknown status, never "not done".
 */
export class DuolingoProfileSource {
  constructor(
    private readonly options: {
      username: string;
      fetch?: Fetch;
      timeoutMs?: number;
    },
  ) {}

  async read(today: string): Promise<LessonReading> {
    const url = new URL(PROFILE_URL);
    url.searchParams.set('username', this.options.username);
    url.searchParams.set('fields', 'users{streak,streakData}');
    try {
      const response = await (this.options.fetch ?? fetch)(url, {
        headers: { accept: 'application/json', 'user-agent': 'Lugn' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
      if (!response.ok)
        return {
          status: 'unknown',
          streak: null,
          error: `http_${response.status}`,
        };
      const text = await response.text();
      if (text.length > MAX_BYTES)
        return { status: 'unknown', streak: null, error: 'answer_too_large' };
      return readDuolingoProfile(JSON.parse(text), today);
    } catch (error) {
      return {
        status: 'unknown',
        streak: null,
        error:
          error instanceof SyntaxError
            ? 'unexpected_answer'
            : error instanceof Error && error.name === 'TimeoutError'
              ? 'timeout'
              : 'unreachable',
      };
    }
  }
}

/**
 * Follows a Home Assistant entity from an existing Duolingo integration: on
 * while today's lesson is done. It is fed like the other Home Assistant
 * adapters (the state query and the state_changed events); an unavailable
 * entity or a lost connection is an unknown status.
 */
export class HomeAssistantLessonSource {
  private reading: LessonReading = {
    status: 'unknown',
    streak: null,
    error: 'no_state',
  };
  private readonly listeners = new Set<() => void>();

  constructor(readonly entityId: string) {}

  current(): LessonReading {
    return { ...this.reading };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** One state from the state query. */
  acceptState(state: unknown): boolean {
    if (stateEntityId(state) !== this.entityId) return false;
    this.set(readLessonEntityState((state as { state?: unknown }).state));
    return true;
  }

  /** A state_changed event, framed or not. */
  acceptStateChangedEvent(payload: unknown): boolean {
    if (!mayNameEntity(payload, (id) => id === this.entityId)) return false;
    // The WebSocket frame, the event, or the event's data.
    const field = (value: unknown, key: string): unknown =>
      typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)[key]
        : undefined;
    const data = (field(field(payload, 'event'), 'data') ??
      field(payload, 'data') ??
      payload) as
      | { entity_id?: unknown; new_state?: { state?: unknown } | null }
      | undefined;
    if (data?.entity_id !== this.entityId) return false;
    this.set(readLessonEntityState(data.new_state?.state));
    return true;
  }

  /** Home Assistant went away: nothing is known until the next seed. */
  invalidate(): void {
    this.set({ status: 'unknown', streak: null, error: 'disconnected' });
  }

  private set(reading: LessonReading): void {
    if (
      reading.status === this.reading.status &&
      reading.error === this.reading.error
    )
      return;
    this.reading = reading;
    for (const listener of this.listeners) listener();
  }
}
