import { z } from 'zod';
import { stateEntityId } from './home-assistant-entity-filter.js';
import {
  HomeAssistantBaseUrlSchema,
  callHomeAssistantService,
  parseObservationTime,
  stateChangedReader,
} from './home-assistant-common.js';
import type { Clock } from '../core/clock.js';
import { SemanticSwitchIdSchema } from '../core/schemas.js';
import type {
  SwitchAdapter,
  SwitchCommand,
  SwitchObservation,
} from './simulated-switch.js';

const EntityId = z.string().regex(/^switch\.[a-z0-9_]+$/);
const ConfigSchema = z
  .object({
    baseUrl: HomeAssistantBaseUrlSchema,
    token: z.string().min(1),
    entities: z.record(SemanticSwitchIdSchema, EntityId),
  })
  .strict()
  .superRefine((config, context) => {
    const ids = Object.values(config.entities);
    if (ids.length === 0 || new Set(ids).size !== ids.length)
      context.addIssue({
        code: 'custom',
        path: ['entities'],
        message:
          'Configure at least one switch with a distinct Home Assistant entity for each semantic ID',
      });
  });

export type HomeAssistantSwitchConfig = z.input<typeof ConfigSchema>;

const StateSchema = z.object({
  entity_id: EntityId,
  state: z.string(),
  last_updated: z.string().optional(),
});
const readStateChanged = stateChangedReader(EntityId, StateSchema);

/** Fixed switch services and observations for explicitly configured entities. */
export class HomeAssistantSwitchAdapter implements SwitchAdapter {
  private readonly config: z.output<typeof ConfigSchema>;
  private readonly semanticByEntity: Map<string, string>;
  private readonly listeners = new Set<
    (observation: SwitchObservation) => void
  >();
  private readonly lastUpdatedByEntity = new Map<string, number>();

  constructor(
    config: HomeAssistantSwitchConfig,
    private readonly transport: typeof fetch,
    private readonly clock: Clock,
  ) {
    this.config = ConfigSchema.parse(config);
    this.semanticByEntity = new Map(
      Object.entries(this.config.entities).map(([target, entity]) => [
        entity,
        target,
      ]),
    );
  }

  async dispatch(command: SwitchCommand): Promise<void> {
    const target = SemanticSwitchIdSchema.parse(command.target);
    const state = z.boolean().parse(command.state);
    const entityId = this.config.entities[target];
    if (!entityId)
      throw new Error(
        `No Home Assistant switch entity is configured for ${target}`,
      );
    const service = state ? 'turn_on' : 'turn_off';
    await callHomeAssistantService(
      this.transport,
      this.config,
      `switch/${service}`,
      { entity_id: entityId },
      AbortSignal.timeout(10_000),
      `Home Assistant switch.${service} failed for ${target}`,
    );
  }

  subscribe(listener: (observation: SwitchObservation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Accepts REST initial states using the same normalization as live feedback. */
  acceptState(payload: unknown): boolean {
    const entityId = stateEntityId(payload);
    if (entityId === undefined || !this.semanticByEntity.has(entityId))
      return false;
    const result = StateSchema.safeParse(payload);
    if (!result.success) return false;
    const target = this.semanticByEntity.get(result.data.entity_id);
    if (!target) return false;
    const lastUpdated = parseObservationTime(result.data.last_updated);
    const previousUpdate = this.lastUpdatedByEntity.get(result.data.entity_id);
    if (
      lastUpdated !== undefined &&
      previousUpdate !== undefined &&
      lastUpdated < previousUpdate
    )
      return true;
    if (lastUpdated !== undefined)
      this.lastUpdatedByEntity.set(result.data.entity_id, lastUpdated);
    const state = result.data.state;
    const available = state === 'on' || state === 'off';
    const observation: SwitchObservation = {
      target,
      state: available ? state === 'on' : null,
      available,
      observedAt: this.clock.now(),
      provenance: {
        actor: { type: 'home_assistant' },
        source: 'home_assistant.state_changed',
      },
    };
    for (const listener of this.listeners)
      listener(structuredClone(observation));
    return true;
  }

  acceptStateChangedEvent(payload: unknown): boolean {
    const state = readStateChanged(payload, (id) =>
      this.semanticByEntity.has(id),
    );
    return state !== undefined && this.acceptState(state);
  }
}
