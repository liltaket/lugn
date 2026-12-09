import { z } from 'zod';
import { mayNameEntity } from './home-assistant-entity-filter.js';
import type { Clock } from '../core/clock.js';
import { WledCctController, WledCctMappingsSchema } from './wled-cct.js';
import {
  Lamp15ConfigSchema,
  Lamp15Controller,
  Lamp15UnreachableError,
  type Lamp15Config,
  type Lamp15Transport,
} from './lamp15.js';
import {
  Lb100ConfigSchema,
  Lb100Controller,
  type Lb100Config,
  type Lb100Transport,
} from './lb100.js';
import {
  SemanticLightingIdSchema,
  LightingValuesSchema,
  type LightingValues,
} from '../core/schemas.js';
import {
  LightingDeliveryUnknownError,
  type LightingAdapter,
  type LightingCommand,
  type LightingObservation,
} from './simulated-lighting.js';
import {
  HomeAssistantServiceCallError,
  type HomeAssistantServiceCall,
} from './home-assistant-websocket.js';

/** The command surface of HomeAssistantWebSocketTransport. */
export type HomeAssistantServiceCaller = {
  callService(call: HomeAssistantServiceCall): Promise<void> | undefined;
};

/**
 * Home Assistant `transition` for immediate commands, in seconds. Not zero:
 * some integrations require a short minimum duration.
 */
const immediateTransitionSeconds = 0.1;

/** HA WebSocket error codes that REST reports as 4xx: HA did not execute. */
const rejectedServiceCallCodes = new Set([
  'invalid_format',
  'not_found',
  'service_validation_error',
  'unauthorized',
]);

type ServiceCallResult =
  | { kind: 'accepted' }
  /** No response at all: the device may have received the command. */
  | { kind: 'no_response'; error: LightingDeliveryUnknownError }
  /** An ambiguous HA error status (timeouts, 5xx-equivalents). */
  | { kind: 'uncertain_status'; error: LightingDeliveryUnknownError };

const HomeAssistantEntityIdSchema = z.string().regex(/^light\.[a-z0-9_]+$/);

const HomeAssistantLightingConfigSchema = z
  .object({
    baseUrl: z.string().superRefine((value, context) => {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        context.addIssue({
          code: 'custom',
          message: 'baseUrl must be a valid URL',
        });
        return;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        context.addIssue({
          code: 'custom',
          message: 'baseUrl must use HTTP or HTTPS',
        });
      }
      if (url.username || url.password || url.search || url.hash) {
        context.addIssue({
          code: 'custom',
          message: 'baseUrl cannot contain credentials, a query, or a fragment',
        });
      }
    }),
    token: z.string().min(1),
    entities: z.record(SemanticLightingIdSchema, HomeAssistantEntityIdSchema),
    wledCct: WledCctMappingsSchema.default({}),
  })
  .superRefine((config, context) => {
    for (const target of Object.keys(config.wledCct)) {
      if (!(target in config.entities))
        context.addIssue({
          code: 'custom',
          path: ['wledCct', target],
          message: 'WLED CCT target must be mapped in entities',
        });
    }
    const entityIds = Object.values(config.entities);
    if (entityIds.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['entities'],
        message: 'At least one Home Assistant light mapping is required',
      });
    }
    if (new Set(entityIds).size !== entityIds.length) {
      context.addIssue({
        code: 'custom',
        path: ['entities'],
        message: 'Each Home Assistant light entity must have one semantic ID',
      });
    }
  });

export type HomeAssistantLightingConfig = z.input<
  typeof HomeAssistantLightingConfigSchema
>;

export type HomeAssistantLightingOptions = {
  /**
   * The lamp15 bar's native firmware drives its two targets; their Home
   * Assistant entities (the stock firmware) are the fallback while the native
   * firmware does not answer.
   */
  lamp15?: {
    config: Lamp15Config;
    transport: Lamp15Transport;
    log?: (message: string) => void;
  };
  /**
   * The Cleverio LB100 strip on its native firmware. Its target is not a
   * Home Assistant entity: Lugn drives it directly, with no fallback.
   */
  lb100?: {
    config: Lb100Config;
    transport: Lb100Transport;
    log?: (message: string) => void;
  };
};

const HomeAssistantStateSchema = z.object({
  entity_id: HomeAssistantEntityIdSchema,
  state: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  last_updated: z.string().optional(),
});

const HomeAssistantStateChangedDataSchema = z.object({
  entity_id: HomeAssistantEntityIdSchema,
  new_state: HomeAssistantStateSchema.nullable(),
});

const HomeAssistantStateChangedEventSchema = z.object({
  event_type: z.literal('state_changed'),
  data: HomeAssistantStateChangedDataSchema,
});

const HomeAssistantWebSocketEventSchema = z.object({
  type: z.literal('event'),
  event: HomeAssistantStateChangedEventSchema,
});

/**
 * Adapts normalized Lugn lighting commands to Home Assistant's light service
 * API. State changes are accepted separately so a transport can own the
 * Home Assistant WebSocket connection and forward its event payloads here.
 */
export class HomeAssistantLightingAdapter implements LightingAdapter {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly entityBySemanticId: Map<string, string>;
  private readonly semanticIdByEntity: Map<string, string>;
  private readonly listeners = new Set<
    (observation: LightingObservation) => void
  >();
  private readonly colorModesByTarget = new Map<string, Set<string>>();
  private readonly lastUpdatedByTarget = new Map<string, number>();
  private readonly wledCct: WledCctController;
  private readonly lamp15Controller: Lamp15Controller | undefined;
  /** Latest Home Assistant state per lamp15 target, replayed on fallback. */
  private readonly lamp15HaStates = new Map<string, unknown>();
  private readonly lb100Controller: Lb100Controller | undefined;
  private wledPollTimer: ReturnType<Clock['setTimeout']> | undefined;
  private serviceCaller: HomeAssistantServiceCaller | undefined;

  constructor(
    config: HomeAssistantLightingConfig,
    private readonly transport: typeof fetch,
    private readonly clock: Clock,
    options: HomeAssistantLightingOptions = {},
  ) {
    const parsedConfig = HomeAssistantLightingConfigSchema.parse(config);
    this.baseUrl = parsedConfig.baseUrl.replace(/\/+$/, '');
    this.token = parsedConfig.token;
    this.wledCct = new WledCctController(
      parsedConfig.wledCct,
      transport,
      clock,
      (observation) => this.emit(observation),
    );
    this.entityBySemanticId = new Map(Object.entries(parsedConfig.entities));
    this.semanticIdByEntity = new Map(
      Object.entries(parsedConfig.entities).map(([semanticId, entityId]) => [
        entityId,
        semanticId,
      ]),
    );
    if (options.lamp15) {
      const lamp15Config = Lamp15ConfigSchema.parse(options.lamp15.config);
      for (const target of [
        lamp15Config.front.target,
        lamp15Config.rear.target,
      ])
        if (
          !(target in parsedConfig.entities) ||
          target in parsedConfig.wledCct
        )
          throw new Error(
            `lamp15 target ${target} must be mapped in entities (its fallback) and not be a WLED CCT target`,
          );
      this.lamp15Controller = new Lamp15Controller(
        lamp15Config,
        options.lamp15.transport,
        clock,
        (observation) => this.emit(observation),
        (link) => {
          if (link === 'down')
            for (const state of this.lamp15HaStates.values())
              this.acceptStateChangedEvent(state);
        },
        options.lamp15.log,
      );
    }
    if (options.lb100) {
      const lb100Config = Lb100ConfigSchema.parse(options.lb100.config);
      if (
        lb100Config.target in parsedConfig.entities ||
        this.lamp15Controller?.has(lb100Config.target)
      )
        throw new Error(
          `LB100 target ${lb100Config.target} must not be a Home Assistant entity or a lamp15 target`,
        );
      this.lb100Controller = new Lb100Controller(
        lb100Config,
        options.lb100.transport,
        clock,
        (observation) => this.emit(observation),
        options.lb100.log,
      );
    }
  }

  /** The native LB100 strip controller, when configured. */
  get lb100(): Lb100Controller | undefined {
    return this.lb100Controller;
  }

  /** The native lamp15 controller, when configured (for rear streaming). */
  get lamp15(): Lamp15Controller | undefined {
    return this.lamp15Controller;
  }

  /** Stops device polling and closes device sockets. */
  close(): void {
    this.lamp15Controller?.close();
    this.lb100Controller?.close();
  }

  /**
   * Send light services on HA's authenticated WebSocket while it is connected.
   * REST remains the transport whenever the socket is not connected.
   */
  attachWebSocket(caller: HomeAssistantServiceCaller): void {
    this.serviceCaller = caller;
  }

  async dispatch(command: LightingCommand): Promise<void> {
    LightingValuesSchema.parse(command.values);
    if (this.lb100Controller?.target === command.target) {
      await this.lb100Controller.dispatch(command);
      return;
    }
    const entityId = this.entityBySemanticId.get(command.target);
    if (!entityId) {
      throw new Error(
        `No Home Assistant light entity is configured for ${command.target}`,
      );
    }

    if (this.wledCct.has(command.target)) {
      await this.wledCct.dispatch(command);
      return;
    }

    const lamp15 = this.lamp15Controller;
    if (lamp15?.has(command.target) && lamp15.link !== 'down') {
      try {
        await lamp15.dispatch(command);
        return;
      } catch (error) {
        // Not answering: the stock firmware may be running, try its entity.
        if (!(error instanceof Lamp15UnreachableError)) throw error;
      }
    }

    if (
      command.values.rgb !== undefined &&
      ![...(this.colorModesByTarget.get(command.target) ?? [])].some((mode) =>
        ['rgb', 'rgbw', 'rgbww', 'hs', 'xy'].includes(mode),
      )
    )
      throw new Error(`RGB capability is not confirmed for ${command.target}`);
    const service = command.values.power === false ? 'turn_off' : 'turn_on';
    const data: Record<string, string | number | number[]> = {
      entity_id: entityId,
    };

    if (service === 'turn_on') {
      if (command.values.brightness !== undefined)
        data['brightness_pct'] = command.values.brightness;
      if (command.values.rgb !== undefined)
        data['rgb_color'] = command.values.rgb;
      if (command.values.colorTemperature !== undefined)
        data['color_temp_kelvin'] = command.values.colorTemperature;
      // Home Assistant drops this for lights without transition support.
      if (command.immediate) data['transition'] = immediateTransitionSeconds;
      else if (command.transitionMs !== undefined)
        data['transition'] = Math.max(
          immediateTransitionSeconds,
          command.transitionMs / 1000,
        );
    }

    const isUnreliableCleverioOff =
      entityId === 'light.cleverio_lb100' && service === 'turn_off';
    const attempts = isUnreliableCleverioOff ? 3 : 1;
    let accepted = false;
    let lastUncertainFailure: LightingDeliveryUnknownError | undefined;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = await this.callLightService(
        service,
        data,
        command.target,
        entityId,
      );
      if (result.kind === 'accepted') {
        accepted = true;
      } else {
        lastUncertainFailure = result.error;
        if (!isUnreliableCleverioOff) throw result.error;
        // A timeout can happen after the device received the command. For the
        // unreliable Cleverio, send the remaining bounded off attempts anyway.
        if (result.kind === 'no_response') continue;
      }

      if (isUnreliableCleverioOff && attempt + 1 < attempts)
        await new Promise<void>((resolve) =>
          this.clock.setTimeout(resolve, 150),
        );
    }

    // HA's Cleverio integration often accepts a service call without timely
    // state feedback. The three idempotent off sends are deliberately
    // fire-and-forget when all responses are ambiguous.
    if (!accepted && lastUncertainFailure && !isUnreliableCleverioOff)
      throw lastUncertainFailure;
  }

  private async callLightService(
    service: 'turn_on' | 'turn_off',
    data: Record<string, string | number | number[]>,
    target: string,
    entityId: string,
  ): Promise<ServiceCallResult> {
    const serviceData: Record<string, unknown> = { ...data };
    delete serviceData['entity_id'];
    const call = this.serviceCaller?.callService({
      domain: 'light',
      service,
      serviceData,
      target: { entity_id: entityId },
    });
    if (call) {
      try {
        await call;
        return { kind: 'accepted' };
      } catch (error) {
        if (
          error instanceof HomeAssistantServiceCallError &&
          error.outcome === 'rejected' &&
          error.code !== undefined &&
          rejectedServiceCallCodes.has(error.code)
        )
          throw new Error(
            `Home Assistant light.${service} failed for ${target} (${entityId}): ${error.code}`,
          );
        const unknown = new LightingDeliveryUnknownError(
          error instanceof HomeAssistantServiceCallError &&
            error.outcome === 'rejected'
            ? `Home Assistant light.${service} returned ${error.code ?? 'an error'} for ${target} (${entityId})`
            : `Home Assistant light.${service} response was not received for ${target} (${entityId})`,
        );
        return error instanceof HomeAssistantServiceCallError &&
          error.outcome === 'rejected'
          ? { kind: 'uncertain_status', error: unknown }
          : { kind: 'no_response', error: unknown };
      }
    }

    let response: Response;
    try {
      response = await this.transport(
        `${this.baseUrl}/api/services/light/${service}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(data),
        },
      );
    } catch {
      return {
        kind: 'no_response',
        error: new LightingDeliveryUnknownError(
          `Home Assistant light.${service} response was not received for ${target} (${entityId})`,
        ),
      };
    }
    if (response.ok) return { kind: 'accepted' };
    if (
      response.status === 408 ||
      response.status === 425 ||
      response.status === 429 ||
      response.status >= 500
    )
      return {
        kind: 'uncertain_status',
        error: new LightingDeliveryUnknownError(
          `Home Assistant light.${service} returned HTTP ${response.status} for ${target} (${entityId})`,
        ),
      };
    throw new Error(
      `Home Assistant light.${service} failed for ${target} (${entityId}): HTTP ${response.status}`,
    );
  }

  subscribe(listener: (observation: LightingObservation) => void): () => void {
    this.listeners.add(listener);
    this.scheduleWledPoll();
    this.lamp15Controller?.start();
    this.lb100Controller?.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.lamp15Controller?.stop();
        this.lb100Controller?.stop();
        this.lb100Controller?.invalidate();
        for (const target of this.lamp15Controller?.targets ?? [])
          this.lamp15Controller?.invalidate(target);
        if (this.wledPollTimer !== undefined)
          this.clock.clearTimeout(this.wledPollTimer);
        this.wledPollTimer = undefined;
        for (const target of this.entityBySemanticId.keys())
          this.wledCct.invalidate(target);
      }
    };
  }

  private scheduleWledPoll(): void {
    if (this.wledPollTimer !== undefined || this.listeners.size === 0) return;
    const targets = [...this.entityBySemanticId.keys()].filter((target) =>
      this.wledCct.has(target),
    );
    if (targets.length === 0) return;
    this.wledPollTimer = this.clock.setTimeout(() => {
      this.wledPollTimer = undefined;
      void Promise.all(
        targets.map((target) => this.wledCct.refresh(target)),
      ).finally(() => this.scheduleWledPoll());
    }, 30_000);
  }

  /**
   * Accepts a Home Assistant state_changed event, either the event itself, its
   * WebSocket event envelope, or the event's data object. Returns true only
   * when a configured entity's state was accepted. WLED CCT observations are
   * read asynchronously from the device rather than trusting HA attributes.
   */
  acceptStateChangedEvent(payload: unknown): boolean {
    if (!mayNameEntity(payload, (id) => this.semanticIdByEntity.has(id)))
      return false;
    const eventEnvelope = HomeAssistantWebSocketEventSchema.safeParse(payload);
    let eventData: unknown = payload;
    if (eventEnvelope.success) {
      eventData = eventEnvelope.data.event.data;
    } else {
      const event = HomeAssistantStateChangedEventSchema.safeParse(payload);
      if (event.success) eventData = event.data.data;
    }

    const parsedData = HomeAssistantStateChangedDataSchema.safeParse(eventData);
    if (!parsedData.success) return false;
    const data = parsedData.data;

    const target = this.semanticIdByEntity.get(data.entity_id);
    const newState = data.new_state;
    if (!target || !newState || newState.entity_id !== data.entity_id)
      return false;

    const lastUpdated = newState.last_updated
      ? Date.parse(newState.last_updated)
      : Number.NaN;
    const previouslyUpdated = this.lastUpdatedByTarget.get(target);
    if (
      Number.isFinite(lastUpdated) &&
      previouslyUpdated !== undefined &&
      lastUpdated < previouslyUpdated
    )
      return true;
    if (Number.isFinite(lastUpdated))
      this.lastUpdatedByTarget.set(target, lastUpdated);

    const supportedModes = newState.attributes?.['supported_color_modes'];
    if (
      Array.isArray(supportedModes) &&
      supportedModes.every((mode) => typeof mode === 'string')
    )
      this.colorModesByTarget.set(target, new Set(supportedModes));

    // The stock firmware's entity only speaks for the lamp while the native
    // firmware is not answering.
    if (this.lamp15Controller?.has(target)) {
      this.lamp15HaStates.set(target, data);
      if (this.lamp15Controller.link === 'native') return true;
    }

    // HA does not expose the white channel on a pure CCT entity. Its apparent
    // brightness must not confirm a strip whose white channel is still zero.
    if (this.wledCct.has(target)) {
      if (newState.state === 'on' || newState.state === 'off') {
        void this.wledCct.refresh(target);
        return true;
      }
      this.wledCct.invalidate(target);
    }

    if (newState.state !== 'on' && newState.state !== 'off') {
      if (newState.state !== 'unknown' && newState.state !== 'unavailable')
        return false;
      this.emit({
        target,
        values: {},
        availability: 'unavailable',
        observedAt: this.clock.now(),
        provenance: {
          actor: { type: 'home_assistant' },
          source: 'home_assistant.state_changed',
        },
      });
      return true;
    }

    const values = this.normalizeValues(newState.state, newState.attributes);
    this.emit({
      target,
      values,
      ...(newState.state === 'on' &&
      typeof newState.attributes?.['color_mode'] === 'string'
        ? {
            colorMode:
              newState.attributes['color_mode'] === 'color_temp'
                ? ('color_temp' as const)
                : ['rgb', 'rgbw', 'rgbww', 'hs', 'xy'].includes(
                      newState.attributes['color_mode'],
                    )
                  ? ('rgb' as const)
                  : ('unknown' as const),
          }
        : {}),
      observedAt: this.clock.now(),
      provenance: {
        actor: { type: 'home_assistant' },
        source: 'home_assistant.state_changed',
      },
    });
    return true;
  }

  private normalizeValues(
    state: 'on' | 'off',
    attributes: Record<string, unknown> | undefined,
  ): LightingValues {
    const values: LightingValues = { power: state === 'on' };
    // Home Assistant integrations often publish brightness=0 or stale color
    // metadata while the entity is off. Those attributes do not describe the
    // remembered lit state, so keep them out of the observation.
    if (!attributes || state === 'off') return values;

    const brightness = attributes['brightness'];
    if (
      typeof brightness === 'number' &&
      Number.isFinite(brightness) &&
      brightness >= 0 &&
      brightness <= 255
    ) {
      values.brightness = Math.round((brightness / 255) * 100);
    }

    const mode = attributes['color_mode'];
    const rgb = attributes['rgb_color'];
    if (
      typeof mode === 'string' &&
      ['rgb', 'rgbw', 'rgbww', 'hs', 'xy'].includes(mode)
    ) {
      if (
        Array.isArray(rgb) &&
        rgb.length === 3 &&
        rgb.every(
          (channel) =>
            Number.isInteger(channel) && channel >= 0 && channel <= 255,
        )
      )
        values.rgb = [rgb[0], rgb[1], rgb[2]];
      return values;
    }
    if (mode !== undefined && mode !== 'color_temp') return values;
    const colorTemperature = attributes['color_temp_kelvin'];
    if (
      typeof colorTemperature === 'number' &&
      Number.isFinite(colorTemperature) &&
      colorTemperature >= 1000 &&
      colorTemperature <= 10000
    ) {
      values.colorTemperature = Math.round(colorTemperature);
    }

    return values;
  }

  private emit(observation: LightingObservation): void {
    for (const listener of this.listeners)
      listener(structuredClone(observation));
  }
}
