import {
  unknownComputerReadings,
  type ComputerDevice,
  type ComputerObservation,
} from '../../src/core/computer.js';
import {
  ContextFusionConfigSchema,
  type ContextEstimate,
  type ContextFusion,
  type ContextFusionConfig,
  type Evidence,
  type FusionInputs,
} from '../../src/core/context-fusion.js';

/** One computer, described by what matters to the model. */
export type DeviceSpec = {
  /** The agent's own classification. */
  activity?: ComputerObservation['activity']['classification'];
  locked?: boolean | null;
  idle?: boolean | null;
  fullscreen?: boolean | null;
  app?: string | null;
  audio?: boolean;
  media?: 'music' | 'video' | null;
  /** Age of the last keyboard/pointer input at sampling; null when unreported. */
  inputAgeMs?: number | null;
  /** Anything else in the `device` block. */
  device?: Partial<ComputerDevice>;
  /** Not online and live: the model must ignore it. */
  availability?: ComputerObservation['availability'];
  freshness?: ComputerObservation['freshness'];
};

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

export const config = (
  value: Record<string, unknown> = {},
): ContextFusionConfig =>
  ContextFusionConfigSchema.parse({
    mode: 'active',
    devices: {
      desktop: { kind: 'desktop', mobility: 'fixed', placement: 'room' },
      laptop: {
        kind: 'laptop',
        mobility: 'portable',
        placement: 'room',
        dockedMeans: true,
      },
    },
    ...value,
  });

/** A computer observation as the adapter would deliver it at `now`. */
export function observation(
  deviceId: string,
  spec: DeviceSpec,
  now: number,
  receivedAt = now,
): ComputerObservation {
  const media =
    spec.media === undefined || spec.media === null
      ? []
      : [
          {
            player: 'player',
            identity: null,
            desktopEntry: null,
            playback: 'playing' as const,
            title: null,
            artists: null,
            album: null,
            contentType: spec.media === 'video' ? 'video/mp4' : 'audio/mpeg',
          },
        ];
  const device: ComputerDevice = {
    platform: 'test',
    form: null,
    displayAwake: null,
    lidClosed: null,
    externalDisplays: null,
    powerSource: null,
    batteryPercent: null,
    batteryCharging: null,
    inputIdleMs: spec.inputAgeMs ?? null,
    cameraInUse: null,
    microphoneInUse: null,
    atHome: null,
    ...spec.device,
  };
  return {
    deviceId,
    availability: spec.availability ?? 'online',
    freshness: spec.freshness ?? 'fresh',
    reason: spec.availability === 'offline' ? 'offline' : 'live',
    observedAt: receivedAt,
    receivedAt,
    sessionId: 's',
    sequence: 1,
    lastEvent: null,
    observed: {
      ...unknownComputerReadings(),
      networkOnline: true,
      locked: spec.locked ?? false,
      idle: spec.idle === undefined ? false : spec.idle,
      fullscreen: spec.fullscreen ?? false,
      activeApplication:
        spec.app === null
          ? null
          : { id: spec.app ?? 'app', resourceClass: spec.app ?? 'app' },
      audio: { playing: spec.audio === true, applications: [], roles: [] },
      media,
      device,
    },
    activity: {
      classification: spec.activity ?? 'desktop',
      source: 'desktop-agent',
      basis: null,
    },
  };
}

export type World = {
  desktop?: DeviceSpec | null;
  laptop?: DeviceSpec | null;
  /** The sensor: what the engine's presence state says. */
  sensor?: 'occupied' | 'empty' | 'unknown';
  exitPending?: boolean;
  home?: 'home' | 'away' | 'unknown';
  external?: readonly Evidence[];
};

/** Inputs for a world as it is at `now` (readings arrive with it). */
export function inputsFor(
  world: World,
  now: number,
  receivedAt = now,
): FusionInputs {
  const computers: Record<string, ComputerObservation> = {};
  for (const id of ['desktop', 'laptop'] as const) {
    const spec = world[id];
    if (spec) computers[id] = observation(id, spec, now, receivedAt);
  }
  return {
    now,
    computers,
    presence: {
      state:
        world.sensor === 'occupied'
          ? 'occupied'
          : world.sensor === 'empty'
            ? 'confirmed_empty'
            : 'unknown',
      ...(world.exitPending ? { exitPending: true } : {}),
    },
    home: world.home ?? 'home',
    ...(world.external ? { external: world.external } : {}),
  };
}

/**
 * Runs the model the way the service does: a fresh reading and an update
 * every `everyMs` (the agent's heartbeat), and between readings an update at
 * each moment `nextWakeAt()` asks for. `worldAt` gives the world at a time.
 * Returns every estimate made, in order.
 */
export function simulate(
  fusion: ContextFusion,
  worldAt: (at: number) => World,
  from: number,
  to: number,
  everyMs = 5 * SECOND,
): ContextEstimate[] {
  const out: ContextEstimate[] = [];
  for (let at = from; at <= to; at += everyMs) {
    let inputs = inputsFor(worldAt(at), at);
    out.push(fusion.update(inputs));
    const next = Math.min(at + everyMs, to + 1);
    for (let wake = fusion.nextWakeAt(); wake !== null && wake < next;) {
      inputs = { ...inputs, now: wake };
      out.push(fusion.update(inputs));
      const after = fusion.nextWakeAt();
      if (after !== null && after <= wake)
        throw new Error('wake did not advance');
      wake = after;
    }
  }
  return out;
}

/** Holds one world for `forMs` (see `simulate`). */
export function hold(
  fusion: ContextFusion,
  world: World,
  from: number,
  forMs: number,
  everyMs = 5 * SECOND,
): ContextEstimate[] {
  return simulate(fusion, () => world, from, from + forMs, everyMs);
}

export function levelChanges(estimates: readonly ContextEstimate[]): number {
  let changes = 0;
  for (let i = 1; i < estimates.length; i += 1)
    if (estimates[i]!.inRoom.level !== estimates[i - 1]!.inRoom.level)
      changes += 1;
  return changes;
}

export function primaryChanges(estimates: readonly ContextEstimate[]): number {
  let changes = 0;
  for (let i = 1; i < estimates.length; i += 1)
    if (estimates[i]!.primaryDeviceId !== estimates[i - 1]!.primaryDeviceId)
      changes += 1;
  return changes;
}
