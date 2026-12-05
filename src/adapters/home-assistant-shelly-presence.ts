import { z } from 'zod';
import type { Clock } from '../core/clock.js';

/** What the Shelly radar says about the room. */
export type ShellyPresenceState = 'occupied' | 'confirmed_empty' | 'unknown';

export type ShellyPresenceReading = {
  state: ShellyPresenceState;
  /** Objects the radar sees; null when it does not say. */
  count: number | null;
  observedAt: number;
};

const EntityId = (domain: string) =>
  z.string().regex(new RegExp(`^${domain}\\.[a-z0-9_]+$`));

export const HomeAssistantShellyPresenceConfigSchema = z
  .object({
    /** The radar's occupancy binary sensor ("Room beläggning"). */
    occupancyEntity: EntityId('binary_sensor'),
    /** Its count of detected objects, when Home Assistant exposes one. */
    objectsEntity: EntityId('sensor').optional(),
  })
  .strict();
export type HomeAssistantShellyPresenceConfig = z.infer<
  typeof HomeAssistantShellyPresenceConfigSchema
>;

const StateSchema = z.object({
  entity_id: z.string(),
  state: z.string(),
  last_updated: z.string().optional(),
});
const EventDataSchema = z.object({
  entity_id: z.string(),
  new_state: StateSchema.nullable(),
});
const EventSchema = z.object({
  event_type: z.literal('state_changed'),
  data: EventDataSchema,
});
const EnvelopeSchema = z.object({
  type: z.literal('event'),
  event: EventSchema,
});

/**
 * Reads a Shelly Presence Gen4 through Home Assistant: its occupancy sensor,
 * and the number of objects it detects. Lugn only listens; the radar is never
 * written to.
 */
export class HomeAssistantShellyPresenceAdapter {
  readonly occupancyEntity: string;
  readonly objectsEntity: string | undefined;
  private occupancy: ShellyPresenceState = 'unknown';
  private objects: number | null = null;
  private occupancySeen = false;
  private lastEmitted: string | undefined;
  private updatedAt = new Map<string, number>();

  constructor(
    config: HomeAssistantShellyPresenceConfig,
    private readonly clock: Clock,
    private readonly onChange: (reading: ShellyPresenceReading) => void,
  ) {
    const parsed = HomeAssistantShellyPresenceConfigSchema.parse(config);
    this.occupancyEntity = parsed.occupancyEntity;
    this.objectsEntity = parsed.objectsEntity;
  }

  acceptState(payload: unknown): boolean {
    const result = StateSchema.safeParse(payload);
    if (!result.success) return false;
    const { entity_id: entity, state, last_updated: stamp } = result.data;
    if (entity !== this.occupancyEntity && entity !== this.objectsEntity)
      return false;
    const updated = stamp === undefined ? undefined : Date.parse(stamp);
    const known = this.updatedAt.get(entity);
    if (updated !== undefined && Number.isFinite(updated)) {
      if (known !== undefined && updated < known) return true;
      this.updatedAt.set(entity, updated);
    }
    if (entity === this.occupancyEntity) {
      this.occupancy = occupancyOf(state);
      this.occupancySeen = true;
    } else this.objects = countOf(state);
    this.emit(
      updated !== undefined && Number.isFinite(updated)
        ? updated
        : this.clock.now(),
    );
    return true;
  }

  acceptStateChangedEvent(payload: unknown): boolean {
    const envelope = EnvelopeSchema.safeParse(payload);
    const event = EventSchema.safeParse(payload);
    const data = EventDataSchema.safeParse(
      envelope.success
        ? envelope.data.event.data
        : event.success
          ? event.data.data
          : payload,
    );
    if (!data.success) return false;
    const { entity_id: entity, new_state: next } = data.data;
    if (entity !== this.occupancyEntity && entity !== this.objectsEntity)
      return false;
    return this.acceptState(
      next ?? { entity_id: entity, state: 'unavailable' },
    );
  }

  snapshot(): ShellyPresenceReading {
    return {
      state: this.occupancy,
      count: this.occupancy === 'occupied' ? this.objects : null,
      observedAt: this.clock.now(),
    };
  }

  private emit(observedAt: number): void {
    // The count alone says nothing until the radar has reported occupancy.
    if (!this.occupancySeen) return;
    const reading = {
      state: this.occupancy,
      count: this.occupancy === 'occupied' ? this.objects : null,
    };
    const key = `${reading.state}:${reading.count ?? 'null'}`;
    if (key === this.lastEmitted) return;
    this.lastEmitted = key;
    this.onChange({ ...reading, observedAt });
  }
}

function occupancyOf(value: string): ShellyPresenceState {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'on') return 'occupied';
  if (normalized === 'off') return 'confirmed_empty';
  return 'unknown';
}

function countOf(value: string): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}
