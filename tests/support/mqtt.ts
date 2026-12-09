import { vi } from 'vitest';
import type { ComputerPlaybackMqttPort } from '../../src/adapters/computer-playback-mqtt.js';
import type { MqttSubscriberStatus } from '../../src/runtime/mqttjs-subscriber.js';

export type MqttHandler = (
  topic: string,
  payload: unknown,
  metadata: { retain: boolean },
) => void;
type Publish = ComputerPlaybackMqttPort['publish'];

/**
 * The MQTT port one adapter gets: one handler per topic, and publications
 * recorded by a mock that resolves at once.
 */
export class FakeMqttPort {
  readonly handlers = new Map<string, MqttHandler>();
  readonly publish = vi.fn<Publish>().mockResolvedValue(undefined);

  subscribe(
    topic: string,
    _options: { qos: 0 | 1 },
    handler: MqttHandler,
  ): () => void {
    this.handlers.set(topic, handler);
    return () => {
      this.handlers.delete(topic);
    };
  }

  /** Delivers a message: strings and bytes as they are, anything else as JSON. */
  deliver(topic: string, payload: unknown, retain = false): void {
    this.handlers.get(topic)?.(
      topic,
      typeof payload === 'string' || payload instanceof Uint8Array
        ? payload
        : JSON.stringify(payload),
      { retain },
    );
  }

  /** Publications so far, oldest first. */
  get published(): Array<{ topic: string; payload: string; retain: boolean }> {
    return this.publish.mock.calls.map(([topic, payload, options]) => ({
      topic,
      payload,
      retain: options.retain,
    }));
  }

  /** The payload last published on a topic. */
  last(topic: string): string | undefined {
    return this.published.filter((entry) => entry.topic === topic).at(-1)
      ?.payload;
  }
}

/**
 * The runtime's MQTT subscriber, subscribe-only: several handlers per topic
 * and a connection status.
 */
export class FakeMqttSubscriber {
  private readonly handlers = new Map<string, Set<MqttHandler>>();
  private readonly listeners = new Set<
    (status: MqttSubscriberStatus) => void
  >();
  status: MqttSubscriberStatus = 'stopped';

  subscribe(topic: string, _options: { qos: 0 | 1 }, handler: MqttHandler) {
    const set = this.handlers.get(topic) ?? new Set();
    set.add(handler);
    this.handlers.set(topic, set);
    return () => set.delete(handler);
  }

  onStatus(listener: (status: MqttSubscriberStatus) => void) {
    this.listeners.add(listener);
    listener(this.status);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    this.status = 'connected';
    for (const listener of this.listeners) listener(this.status);
  }

  async stop(): Promise<void> {
    this.status = 'stopped';
    this.handlers.clear();
  }

  emit(topic: string, payload: unknown, retain = false): void {
    for (const handler of this.handlers.get(topic) ?? [])
      handler(topic, payload, { retain });
  }
}

/** A runtime subscriber that can also publish, only while connected. */
export class FakePublishingMqttSubscriber extends FakeMqttSubscriber {
  readonly publications: Array<{
    topic: string;
    payload: string;
    options: { qos: 1; retain: boolean };
  }> = [];
  /** Called after each publication, like an agent answering a command. */
  onPublish: ((topic: string, payload: string) => void) | undefined;

  async publish(
    topic: string,
    payload: string,
    options: { qos: 1; retain: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.status !== 'connected' || signal?.aborted)
      throw new Error('Fake MQTT publication unavailable');
    this.publications.push({ topic, payload, options });
    await Promise.resolve();
    this.onPublish?.(topic, payload);
  }
}
