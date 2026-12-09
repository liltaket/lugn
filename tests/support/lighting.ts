import { afterEach } from 'vitest';
import { HomeAssistantLightingAdapter } from '../../src/adapters/home-assistant-lighting.js';
import { SimulatedLightingAdapter } from '../../src/adapters/simulated-lighting.js';
import {
  LugnEngine,
  type EngineOptions,
} from '../../src/application/lugn-engine.js';
import { FakeClock, type Clock } from '../../src/core/clock.js';
import type { Presence } from '../../src/core/schemas.js';

/** A weekday noon in Stockholm: outside quiet hours and night entry. */
export const NOON = Date.parse('2026-09-28T12:00:00+02:00');

export const testUser = { type: 'user' as const, id: 'test-user' };

/**
 * Disposes every engine pushed onto the returned list after each test.
 * Call once at file level.
 */
export function disposeEnginesAfterEach(): LugnEngine[] {
  const engines: LugnEngine[] = [];
  afterEach(() => engines.splice(0).forEach((engine) => engine.dispose()));
  return engines;
}

/**
 * A LugnEngine driving simulated lamps. Without `deviceIds`/`scenes` the
 * engine uses its built-in desk/ceiling room with Cozy and Movie.
 */
export function simulatedRoom(
  options: Omit<EngineOptions, 'adapter'> = {},
  at: number | string = NOON,
) {
  const clock = new FakeClock(typeof at === 'string' ? Date.parse(at) : at);
  const adapter = new SimulatedLightingAdapter(clock);
  const engine = new LugnEngine(clock, { adapter, ...options });
  return { clock, adapter, engine };
}

export function presenceChanged(
  presence: Presence,
  personCount?: number | null,
) {
  return {
    type: 'presence.changed' as const,
    presence,
    ...(personCount === undefined ? {} : { personCount }),
  };
}

export function prelightEvent(active: boolean, source?: string) {
  return {
    type: 'presence.prelight' as const,
    active,
    ...(source === undefined ? {} : { source }),
  };
}

export interface HaLightingCall {
  url: string;
  /** Last URL segment, e.g. `turn_on`. */
  service: string;
  body: Record<string, unknown>;
}

/**
 * A Home Assistant lighting adapter whose REST transport records each call
 * and answers 200 unless `respond` says otherwise.
 */
export function haLightingAdapter(
  clock: Clock,
  entities: Record<string, string>,
  respond: (call: HaLightingCall) => Response | Promise<Response> = () =>
    new Response(null, { status: 200 }),
) {
  const calls: HaLightingCall[] = [];
  const adapter = new HomeAssistantLightingAdapter(
    { baseUrl: 'http://ha.test', token: 'test', entities },
    async (input, init) => {
      const url = String(input);
      const call = {
        url,
        service: url.split('/').at(-1) ?? '',
        body: init?.body ? JSON.parse(String(init.body)) : {},
      };
      calls.push(call);
      return respond(call);
    },
    clock,
  );
  return { adapter, calls };
}

/** A Home Assistant `state_changed` payload for a light entity. */
export function haLightState(
  entityId: string,
  state: string,
  attributes: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return {
    entity_id: entityId,
    new_state: { entity_id: entityId, state, attributes, ...extra },
  };
}
