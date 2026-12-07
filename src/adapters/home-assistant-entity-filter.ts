/**
 * Home Assistant reports a few thousand entities, and each adapter handles a
 * handful of them. These read where an entity id can sit in a payload without
 * schema validation, so an adapter can drop a state that is not one of its
 * entities before it pays for parsing it. A payload that names one of its
 * entities is still parsed in full.
 */

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** The `entity_id` of a state object (`/api/states` or a `new_state`). */
export function stateEntityId(payload: unknown): string | undefined {
  const entityId = field(payload, 'entity_id');
  return typeof entityId === 'string' ? entityId : undefined;
}

/**
 * True when a state_changed payload, in any form the adapters accept (the
 * WebSocket frame, the event, or the event's data), may name an entity that
 * `handles` accepts.
 */
export function mayNameEntity(
  payload: unknown,
  handles: (entityId: string) => boolean,
): boolean {
  for (const candidate of [
    field(field(field(payload, 'event'), 'data'), 'entity_id'),
    field(field(payload, 'data'), 'entity_id'),
    field(payload, 'entity_id'),
  ])
    if (typeof candidate === 'string' && handles(candidate)) return true;
  return false;
}
