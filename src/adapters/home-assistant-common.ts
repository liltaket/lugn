import { z } from 'zod';
import { mayNameEntity } from './home-assistant-entity-filter.js';

/** A Home Assistant base URL: HTTP(S), no credentials, query or fragment. */
export const HomeAssistantBaseUrlSchema = z
  .string()
  .superRefine((value, context) => {
    try {
      const url = new URL(value);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        context.addIssue({
          code: 'custom',
          message:
            'baseUrl must use HTTP or HTTPS without credentials, query or fragment',
        });
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'baseUrl must be a valid URL',
      });
    }
  });

/** A state's `last_updated` or `last_changed` in epoch ms, when it parses. */
export function parseObservationTime(
  value: string | undefined,
): number | undefined {
  if (!value) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

/**
 * Builds a reader for state_changed payloads in every form the adapters
 * accept: the WebSocket frame, the event, or the event's data. The reader
 * returns the state to hand to `acceptState` (an `unavailable` state when the
 * entity was removed), or undefined when the payload does not name an entity
 * `handles` accepts, does not parse, or names two different entities.
 */
export function stateChangedReader(
  entityId: z.ZodType<string>,
  state: z.ZodType<{ entity_id: string }>,
): (payload: unknown, handles: (entityId: string) => boolean) => unknown {
  const data = z.object({ entity_id: entityId, new_state: state.nullable() });
  const event = z.object({ event_type: z.literal('state_changed'), data });
  const frame = z.object({ type: z.literal('event'), event });
  return (payload, handles) => {
    if (!mayNameEntity(payload, handles)) return undefined;
    const framed = frame.safeParse(payload);
    const bare = event.safeParse(payload);
    const parsed = data.safeParse(
      framed.success
        ? framed.data.event.data
        : bare.success
          ? bare.data.data
          : payload,
    );
    if (!parsed.success) return undefined;
    const { entity_id: id, new_state: newState } = parsed.data;
    if (newState && newState.entity_id !== id) return undefined;
    return newState ?? { entity_id: id, state: 'unavailable' };
  };
}

/**
 * Calls one Home Assistant REST service. Transport errors are not forwarded:
 * their messages may include the URL or the Authorization header.
 */
export async function callHomeAssistantService(
  transport: typeof fetch,
  connection: { baseUrl: string; token: string },
  service: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  failure: string,
): Promise<void> {
  let response: Response;
  try {
    response = await transport(
      `${connection.baseUrl.replace(/\/+$/, '')}/api/services/${service}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${connection.token}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      },
    );
  } catch {
    throw new Error(`${failure}: transport error`);
  }
  if (!response.ok) throw new Error(`${failure}: HTTP ${response.status}`);
}
