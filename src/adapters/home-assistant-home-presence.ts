import { z } from 'zod';
import { stateEntityId } from './home-assistant-entity-filter.js';
import {
  parseObservationTime,
  stateChangedReader,
} from './home-assistant-common.js';
import type { Clock } from '../core/clock.js';

export type HomePresenceState = 'home' | 'away' | 'unknown';

export const HomeAssistantHomePresenceConfigSchema = z
  .object({
    entity: z
      .string()
      .regex(/^(person|device_tracker)\.[a-z0-9_]+$/)
      .default('device_tracker.lustigkurre'),
  })
  .strict();
export type HomeAssistantHomePresenceConfig = z.infer<
  typeof HomeAssistantHomePresenceConfigSchema
>;

const StateSchema = z.object({
  entity_id: z.string(),
  state: z.string(),
  last_updated: z.string().optional(),
});
const readStateChanged = stateChangedReader(z.string(), StateSchema);

/** Normalizes a configured Home Assistant person or device tracker. */
export class HomeAssistantHomePresenceAdapter {
  readonly entity: string;
  private current: { state: HomePresenceState; observedAt: number } = {
    state: 'unknown',
    observedAt: 0,
  };
  private lastUpdated: number | undefined;

  constructor(
    config: HomeAssistantHomePresenceConfig,
    private readonly clock: Clock,
    private readonly onChange: (
      state: HomePresenceState,
      observedAt: number,
    ) => void,
  ) {
    this.entity = HomeAssistantHomePresenceConfigSchema.parse(config).entity;
  }

  acceptState(payload: unknown): boolean {
    if (stateEntityId(payload) !== this.entity) return false;
    const result = StateSchema.safeParse(payload);
    if (!result.success || result.data.entity_id !== this.entity) return false;
    const lastUpdated = parseObservationTime(result.data.last_updated);
    if (
      lastUpdated !== undefined &&
      this.lastUpdated !== undefined &&
      lastUpdated < this.lastUpdated
    )
      return true;
    if (lastUpdated !== undefined) this.lastUpdated = lastUpdated;
    const state = normalizeHomeState(result.data.state);
    const observedAt = lastUpdated ?? this.clock.now();
    this.current = { state, observedAt };
    this.onChange(state, observedAt);
    return true;
  }

  acceptStateChangedEvent(payload: unknown): boolean {
    // A removed entity reads as `unavailable`, which is unknown presence.
    const state = readStateChanged(payload, (id) => id === this.entity);
    return state !== undefined && this.acceptState(state);
  }

  snapshot(): { state: HomePresenceState; observedAt: number | null } {
    return {
      state: this.current.state,
      observedAt: this.current.observedAt || null,
    };
  }
}

function normalizeHomeState(value: string): HomePresenceState {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'home') return 'home';
  if (
    normalized === 'unknown' ||
    normalized === 'unavailable' ||
    normalized.length === 0
  )
    return 'unknown';
  return 'away';
}
