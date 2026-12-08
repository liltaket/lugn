import type { CapabilityInvocation } from './capabilities.js';
import type { ExperienceApi, ExperienceRoute } from './experience-api.js';

/** A device whose details (firmware, signal, temperature) Lugn can show. */
export interface DeviceInfoSource {
  readonly target: string;
  deviceInfo(): { deviceId: string; kind: string };
  subscribeInfo(listener: () => void): () => void;
}

/**
 * Adds `deviceInfo` to the panel's experience snapshot: one entry per device
 * with details, keyed by its Lugn device id (docs/LIGHTING.md, "Cleverio
 * LB100 strip on native firmware", has the LB100 shape). Read only.
 */
export class DeviceInfoApi implements ExperienceApi {
  constructor(
    private readonly base: ExperienceApi,
    private readonly sources: readonly DeviceInfoSource[],
  ) {}

  snapshot(): ReturnType<ExperienceApi['snapshot']> {
    const base = this.base.snapshot();
    if (this.sources.length === 0) return base;
    return {
      ...base,
      deviceInfo: Object.fromEntries(
        this.sources.map((source) => [source.target, source.deviceInfo()]),
      ),
    };
  }

  subscribe(listener: () => void): () => void {
    const unsubscribers = [
      this.base.subscribe(listener),
      ...this.sources.map((source) => source.subscribeInfo(listener)),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }

  request(
    route: ExperienceRoute,
    body: unknown,
    invocation: CapabilityInvocation,
  ): Promise<unknown> {
    return this.base.request(route, body, invocation);
  }
}
