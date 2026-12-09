import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type {
  HomeAssistantSocket,
  HomeAssistantSocketMessageEvent,
} from '../../src/adapters/home-assistant-websocket.js';
import type { Stl27lMqttMessageMetadata } from '../../src/adapters/stl27l-mqtt-presence.js';
import {
  startRuntime,
  type LugnRuntimeDependencies,
} from '../../src/runtime/main.js';
import type { MqttSubscriberStatus } from '../../src/runtime/mqttjs-subscriber.js';
import { freePort } from './net.js';

/** Base URL and token of the Home Assistant every runtime test config names. */
export const testHomeAssistant = {
  baseUrl: 'http://home-assistant.invalid:8123',
  tokenEnv: 'LUGN_TEST_HA_TOKEN',
};

const cleanups: Array<() => Promise<void>> = [];

/** Stops every runtime started here and removes its directory; for `afterEach`. */
export async function cleanupRuntimes(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

/** Has `cleanupRuntimes` stop `runtime` before it removes its directory. */
export function trackRuntime<T extends { stop(): Promise<void> }>(
  runtime: T,
): T {
  cleanups.push(() => runtime.stop());
  return runtime;
}

/** A temporary directory removed by `cleanupRuntimes`. */
export async function runtimeDirectory(
  prefix = 'lugn-runtime-',
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * Writes `runtime.json` with a free loopback HTTP port and no scenes unless
 * `config` says otherwise, and sets the token `testHomeAssistant` names.
 */
export async function writeRuntimeConfig(
  directory: string,
  { http, ...config }: Record<string, unknown>,
): Promise<string> {
  vi.stubEnv('LUGN_TEST_HA_TOKEN', 'test-ha-token');
  const path = join(directory, 'runtime.json');
  await writeFile(
    path,
    JSON.stringify({
      http: {
        host: '127.0.0.1',
        port: await freePort(),
        ...(http as object | undefined),
      },
      scenes: [],
      ...config,
    }),
  );
  return path;
}

/**
 * Starts the composed runtime on `config` with a silent Home Assistant
 * socket, REST seeding at once and its state in `directory`.
 */
export async function startTestRuntime(
  config: Record<string, unknown>,
  dependencies: LugnRuntimeDependencies = {},
  directory?: string,
) {
  const dir = directory ?? (await runtimeDirectory());
  const runtime = trackRuntime(
    await startRuntime(await writeRuntimeConfig(dir, config), {
      lightingIntentPath: join(dir, 'state.json'),
      homeAssistantSubscribeWaitMs: 0,
      createHomeAssistantSocket: () => new FakeHomeAssistantSocket(),
      ...dependencies,
    }),
  );
  return { runtime, directory: dir };
}

/**
 * A Home Assistant fetch that answers `/api/states` with `states` and every
 * service call with 200, recording each request in `requests`.
 */
export function statesFetch(
  states: unknown[],
  requests: Array<{ url: string; init?: RequestInit }> = [],
): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    requests.push({ url, ...(init === undefined ? {} : { init }) });
    return url.endsWith('/api/states')
      ? Response.json(states)
      : new Response(null, { status: 200 });
  };
}

/** A Home Assistant WebSocket the test drives frame by frame. */
export class FakeHomeAssistantSocket implements HomeAssistantSocket {
  readonly sent: string[] = [];
  subscriptionId: number | undefined;
  private readonly messages: Array<
    (event: HomeAssistantSocketMessageEvent) => void
  > = [];
  private readonly closes: Array<() => void> = [];
  private readonly errors: Array<() => void> = [];

  addEventListener(
    type: 'message',
    listener: (event: HomeAssistantSocketMessageEvent) => void,
  ): void;
  addEventListener(type: 'close' | 'error', listener: () => void): void;
  addEventListener(
    type: 'message' | 'close' | 'error',
    listener: ((event: HomeAssistantSocketMessageEvent) => void) | (() => void),
  ): void {
    if (type === 'message')
      this.messages.push(
        listener as (event: HomeAssistantSocketMessageEvent) => void,
      );
    else if (type === 'close') this.closes.push(listener as () => void);
    else this.errors.push(listener as () => void);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    for (const listener of this.closes) listener();
  }

  receive(message: unknown): void {
    for (const listener of this.messages)
      listener({ data: JSON.stringify(message) });
  }

  fail(): void {
    for (const listener of this.errors) listener();
  }

  /** Authenticates and confirms the state_changed subscription. */
  subscribe(): this {
    this.receive({ type: 'auth_required' });
    this.receive({ type: 'auth_ok' });
    const { id } = JSON.parse(this.sent.at(-1)!) as { id: number };
    this.subscriptionId = id;
    this.receive({ type: 'result', id, success: true });
    return this;
  }

  /** A state_changed event on the confirmed subscription. */
  emitState(state: { entity_id: string; [key: string]: unknown }): void {
    this.receive({
      type: 'event',
      id: this.subscriptionId,
      event: {
        event_type: 'state_changed',
        data: { entity_id: state.entity_id, new_state: state },
      },
    });
  }
}

type MqttMessageHandler = (
  topic: string,
  payload: unknown,
  metadata: Stl27lMqttMessageMetadata,
) => void;

/**
 * The runtime's shared MQTT client: several handlers per topic, publication
 * only while connected, and status changes on start and stop.
 */
export class FakeRuntimeMqtt {
  private readonly handlers = new Map<string, Set<MqttMessageHandler>>();
  private readonly statusListeners = new Set<
    (status: MqttSubscriberStatus) => void
  >();
  status: MqttSubscriberStatus = 'stopped';
  /** Called once connected, like a broker replaying retained messages. */
  onStart: (() => void) | undefined;
  /** Called after each publication, like an agent answering a command. */
  onPublish: ((topic: string, payload: string) => void) | undefined;
  readonly publications: Array<{
    topic: string;
    payload: string;
    options: { qos: 1; retain: boolean };
  }> = [];

  async publish(
    topic: string,
    payload: string,
    options: { qos: 1; retain: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.status !== 'connected' || signal?.aborted)
      throw new Error('Fake MQTT publication unavailable');
    this.publications.push({ topic, payload, options });
    // Broker messages arrive after publish returns to the caller.
    await Promise.resolve();
    this.onPublish?.(topic, payload);
  }

  subscribe(
    topic: string,
    _options: { qos: 0 | 1 },
    onMessage: MqttMessageHandler,
  ): () => void {
    const topicHandlers = this.handlers.get(topic) ?? new Set();
    topicHandlers.add(onMessage);
    this.handlers.set(topic, topicHandlers);
    return () => {
      topicHandlers.delete(onMessage);
      if (topicHandlers.size === 0) this.handlers.delete(topic);
    };
  }

  onStatus(listener: (status: MqttSubscriberStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  start(): void {
    this.setStatus('connected');
    this.onStart?.();
  }

  async stop(): Promise<void> {
    this.setStatus('stopped');
    this.handlers.clear();
  }

  emit(topic: string, payload: unknown, retain = false): void {
    for (const handler of this.handlers.get(topic) ?? [])
      handler(topic, payload, { retain });
  }

  private setStatus(status: MqttSubscriberStatus): void {
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }
}
