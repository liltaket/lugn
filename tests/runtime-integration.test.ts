import type { GoveePresetLightingAdapter } from '../src/adapters/govee-preset-lighting.js';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeAssistantLightingAdapter } from '../src/adapters/home-assistant-lighting.js';
import { startRuntime } from '../src/runtime/main.js';
import type { StateUpdate } from '../src/core/schemas.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { FakeClock } from '../src/core/clock.js';
import {
  ComputerPlaybackCommandSchema,
  ComputerPlaybackStateSchema,
} from '../src/adapters/computer-playback-mqtt.js';
import {
  cleanupRuntimes,
  FakeHomeAssistantSocket,
  FakeRuntimeMqtt,
  runtimeDirectory,
  startTestRuntime,
  statesFetch,
  testHomeAssistant,
  writeRuntimeConfig,
} from './support/runtime.js';

afterEach(async () => {
  await cleanupRuntimes();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const fixture = (path: string) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8'),
  ) as Record<string, unknown>;
const entry = (extra: Record<string, unknown> = {}) => ({
  ...testHomeAssistant,
  entities: { 'lighting.entry': 'light.entry' },
  ...extra,
});
const doorway = { url: 'mqtt://mqtt.invalid:1883', baseTopic: 'bruno/doorway' };
const everyday = {
  scenes: [
    {
      id: 'scene.everyday',
      name: 'Everyday',
      lighting: { 'lighting.entry': { power: true } },
    },
  ],
  defaultSceneId: 'scene.everyday',
};
const occupiedSnapshot = (at: number) =>
  JSON.stringify({
    schema_version: 1,
    count: 1,
    quality: 'CERTAIN',
    confidence: 1,
    updated_at: new Date(at).toISOString(),
  });
const services = <T extends { url: string }>(requests: T[]) =>
  requests.filter(({ url }) => url.includes('/api/services/'));
const turnOn = 'http://home-assistant.invalid:8123/api/services/light/turn_on';
const user = { actor: { type: 'user' as const }, source: 'dashboard' };

describe('composed runtime integration', () => {
  it('routes manual Optical pause and resume through targeted computer MQTT while preserving physical HA observation and streaming intent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.parse('2026-10-04T12:00:00+02:00');
    vi.setSystemTime(now);
    vi.stubEnv('LUGN_TEST_MQTT_USERNAME', 'test-mqtt-user');
    vi.stubEnv('LUGN_TEST_MQTT_PASSWORD', 'test-mqtt-password');
    const mqtt = new FakeRuntimeMqtt();
    const socket = new FakeHomeAssistantSocket();
    const requests: Array<{ url: string }> = [];
    const control = ComputerPlaybackStateSchema.parse(
      fixture('computer-control/control-state.example.json'),
    );
    control.device_id = 'kuffe';
    control.timestamp_ms = now;
    const player = control.players[0]!;
    player.playback_status = 'Playing';
    player.pause_lease = null;
    const token = '66666666-6666-4666-8666-666666666666';
    const root = 'lugn/computers/kuffe';
    const publishState = () =>
      mqtt.emit(`${root}/control/state`, JSON.stringify(control), false);
    mqtt.onPublish = (_topic, payload) => {
      const command = ComputerPlaybackCommandSchema.parse(JSON.parse(payload));
      const paused = command.action === 'pause';
      player.playback_status = paused ? 'Paused' : 'Playing';
      player.pause_lease = paused
        ? {
            pause_command_id: command.command_id,
            resume_token: token,
            expires_at_ms: now + command.lease_ttl_ms!,
          }
        : null;
      control.sequence++;
      publishState();
      mqtt.emit(
        `${root}/control/ack`,
        JSON.stringify({
          schema_version: 1,
          device_id: command.device_id,
          session_id: command.session_id,
          connection_id: command.connection_id,
          command_id: command.command_id,
          action: command.action,
          player: command.player,
          player_instance_id: command.player_instance_id,
          content_id: command.content_id,
          timestamp_ms: now,
          outcome: 'applied',
          reason: paused ? 'paused' : 'resumed',
          resume_token: paused ? token : null,
          lease_expires_at_ms: player.pause_lease?.expires_at_ms ?? null,
        }),
        false,
      );
    };
    const { runtime } = await startTestRuntime(
      {
        homeAssistant: entry({
          music: {
            'music.room': {
              entityId: 'media_player.room',
              computerAudio: {
                deviceId: 'kuffe',
                source: 'Optical In',
                playbackControl: true,
              },
            },
          },
        }),
        mqtt: {
          url: 'mqtt://mqtt.invalid:1883',
          usernameEnv: 'LUGN_TEST_MQTT_USERNAME',
          passwordEnv: 'LUGN_TEST_MQTT_PASSWORD',
          computers: [{ deviceId: 'kuffe' }],
        },
      },
      {
        createMqttSubscriber: () => mqtt,
        createHomeAssistantSocket: () => socket,
        homeAssistantFetch: statesFetch(
          [
            {
              entity_id: 'media_player.room',
              state: 'playing',
              attributes: {
                volume_level: 0.3,
                source: 'Optical In',
                media_title: '4',
              },
              last_updated: new Date(now).toISOString(),
              last_changed: new Date(now).toISOString(),
            },
          ],
          requests,
        ),
      },
    );
    socket.subscribe();
    // Complete the subscription's HTTP reconciliation before issuing control.
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(
      requests.filter(({ url }) => url.endsWith('/api/states')),
    ).toHaveLength(2);
    const observation = fixture('computer-mqtt/state.example.json');
    observation['device_id'] = 'kuffe';
    observation['session_id'] = control.session_id;
    observation['timestamp_ms'] = now;
    const observed = observation['observations'] as Record<string, unknown>;
    observed['media'] = [
      {
        player: player.player,
        identity: 'Fixture',
        desktop_entry: 'fixture',
        playback_status: 'Playing',
        title: 'Computer song',
        artists: ['Computer artist'],
        album: null,
        content_type: 'music',
      },
    ];
    mqtt.emit(
      `${root}/availability`,
      JSON.stringify({
        schema_version: 1,
        device_id: 'kuffe',
        session_id: control.session_id,
        status: 'online',
      }),
      false,
    );
    mqtt.emit(`${root}/state`, JSON.stringify(observation), false);
    publishState();
    const playback = () =>
      runtime.engine.state.music.computerPlayback?.['music.room'];
    expect(playback()).toMatchObject({
      active: true,
      playback: 'playing',
      canPause: true,
    });
    const updates: StateUpdate[] = [];
    runtime.engine.stream.subscribe((update) => updates.push(update));
    const pause = await runtime.engine.requestMusic(
      'music.room',
      { property: 'playback', value: 'paused' },
      user,
    );
    expect(pause.status, JSON.stringify(pause)).toBe('confirmed');
    expect(playback()).toMatchObject({
      playback: 'paused',
      canResume: true,
      lastCommand: { status: 'confirmed' },
    });
    const resume = await runtime.engine.requestMusic(
      'music.room',
      { property: 'playback', value: 'playing' },
      user,
    );
    expect(resume.status).toBe('confirmed');
    expect(playback()).toMatchObject({
      playback: 'playing',
      canResume: false,
      lastCommand: { status: 'confirmed' },
    });
    expect(runtime.engine.getMusicState('music.room').observed).toMatchObject({
      playback: 'playing',
      source: 'Optical In',
      title: '4',
    });
    // Lugn also publishes the computer's optical switch settings, retained.
    expect(
      mqtt.publications.filter((p) => p.topic === `${root}/optical/settings`),
    ).toEqual([expect.objectContaining({ options: { qos: 1, retain: true } })]);
    const commands = mqtt.publications.filter(
      (p) => p.topic !== `${root}/optical/settings`,
    );
    expect(commands).toHaveLength(2);
    const [pausePublication, resumePublication] = commands;
    for (const publication of commands) {
      expect(publication.topic).toBe(`${root}/control/command`);
      expect(publication.options).toEqual({ qos: 1, retain: false });
      expect(JSON.parse(publication.payload)).toMatchObject({
        player: player.player,
        player_instance_id: player.player_instance_id,
        content_id: player.content_id,
        session_id: control.session_id,
        connection_id: control.connection_id,
      });
    }
    const pauseCommand = ComputerPlaybackCommandSchema.parse(
      JSON.parse(pausePublication!.payload),
    );
    expect(pauseCommand).toMatchObject({
      action: 'pause',
      pause_command_id: null,
      resume_token: null,
    });
    expect(JSON.parse(resumePublication!.payload)).toMatchObject({
      action: 'resume',
      pause_command_id: pauseCommand.command_id,
      resume_token: token,
      lease_ttl_ms: null,
    });
    expect(
      requests.filter(({ url }) => /\/media_(?:pause|play)$/.test(url)),
    ).toEqual([]);
    for (const state of ['paused', 'playing'])
      expect(
        updates.some(
          (update) =>
            update.domains.includes('music') &&
            update.patch.music?.computerPlayback?.['music.room']?.playback ===
              state,
        ),
      ).toBe(true);
  });

  it('restores music intent before fresh HA seeding and first MQTT occupancy without replay', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.parse('2026-10-04T12:00:00+02:00');
    vi.setSystemTime(now);
    const directory = await runtimeDirectory('lugn-runtime-music-');
    const original = new LugnEngine(new FakeClock(now - 1_000), {
      deviceIds: ['lighting.entry'],
      scenes: [],
      music: { targets: { 'music.room': [] } },
    });
    await original.requestMusic(
      'music.room',
      { property: 'volume', value: 0.95 },
      user,
    );
    await original.requestMusic(
      'music.room',
      { property: 'playback', value: 'paused' },
      user,
    );
    await writeFile(
      join(directory, 'state.json'),
      JSON.stringify({
        version: 2,
        snapshot: original.getLightingIntentSnapshot(),
        music: original.getMusicIntentSnapshot(),
      }),
    );
    original.dispose();
    const mqtt = new FakeRuntimeMqtt();
    mqtt.onStart = () => {
      mqtt.emit('bruno/doorway/availability', 'online', true);
      mqtt.emit('bruno/doorway/snapshot', occupiedSnapshot(now), false);
    };
    const requests: Array<{ url: string }> = [];
    const { runtime } = await startTestRuntime(
      {
        homeAssistant: entry({
          music: { 'music.room': { entityId: 'media_player.room' } },
        }),
        mqtt: doorway,
      },
      {
        createMqttSubscriber: () => mqtt,
        homeAssistantFetch: statesFetch(
          [
            {
              entity_id: 'media_player.room',
              state: 'playing',
              attributes: { volume_level: 0.3, source: 'Optical' },
              // Availability recovery can advance this; first seed still is not Play intent.
              last_updated: new Date(now).toISOString(),
              last_changed: new Date(now).toISOString(),
            },
          ],
          requests,
        ),
      },
      directory,
    );
    expect(runtime.engine.state.presence.state).toBe('occupied');
    expect(runtime.engine.getMusicState('music.room')).toMatchObject({
      observed: { playback: 'playing', volume: 0.3, source: 'Optical' },
      requested: {},
    });
    expect(
      runtime.engine.getMusicVolumePolicySnapshots()['music.room'],
    ).toMatchObject({
      activeOwner: 'manual',
      effectiveTarget: 0.95,
      baseline: 0.3,
      manualReference: 0.95,
    });
    expect(
      runtime.engine.state.intent.holds.some(
        (h) => h.scope === 'music.playback',
      ),
    ).toBe(true);
    expect(runtime.engine.state.music.commands).toEqual([]);
    expect(services(requests)).toEqual([]);
  });

  it('seeds Home Assistant before MQTT startup processes cached and live occupancy', async () => {
    const directory = await runtimeDirectory();
    const mqtt = new FakeRuntimeMqtt();
    const mqttStarted = vi.fn();
    mqtt.onStart = () => {
      mqttStarted();
      mqtt.emit('bruno/doorway/availability', 'online', true);
      mqtt.emit('bruno/doorway/snapshot', occupiedSnapshot(Date.now()), true);
      // A live heartbeat establishes freshness and exposes the startup race.
      mqtt.emit('bruno/doorway/snapshot', occupiedSnapshot(Date.now()), false);
    };

    let signalStatesRequestStarted!: () => void;
    const statesRequestStarted = new Promise<void>((resolve) => {
      signalStatesRequestStarted = resolve;
    });
    let resolveStatesResponse!: (response: Response) => void;
    const statesResponse = new Promise<Response>((resolve) => {
      resolveStatesResponse = resolve;
    });
    let statesFullySeeded = false;
    const serviceCallsBeforeSeed: string[] = [];
    const serviceCalls: string[] = [];
    const startup = startRuntime(
      await writeRuntimeConfig(directory, {
        homeAssistant: entry(),
        mqtt: doorway,
        ...everyday,
      }),
      {
        homeAssistantFetch: async (input) => {
          const url = String(input);
          if (url.endsWith('/api/states')) {
            signalStatesRequestStarted();
            return statesResponse;
          }
          if (url.includes('/api/services/')) {
            serviceCalls.push(url);
            if (!statesFullySeeded) serviceCallsBeforeSeed.push(url);
          }
          return new Response(null, { status: 200 });
        },
        createMqttSubscriber: () => mqtt,
        homeAssistantSubscribeWaitMs: 0,
        createHomeAssistantSocket: () => new FakeHomeAssistantSocket(),
        lightingIntentPath: join(directory, 'state', 'lighting-intent.json'),
      },
    );

    try {
      await statesRequestStarted;
      expect(mqttStarted).not.toHaveBeenCalled();

      const response = {
        ok: true,
        status: 200,
        async json() {
          const states = [
            { entity_id: 'light.entry', state: 'off', attributes: {} },
          ];
          const iterate = states[Symbol.iterator].bind(states);
          Object.defineProperty(states, Symbol.iterator, {
            value: function* () {
              yield* iterate();
              statesFullySeeded = true;
            },
          });
          return states;
        },
      } as unknown as Response;
      resolveStatesResponse(response);

      const runtime = await startup;
      expect(mqttStarted).toHaveBeenCalledTimes(1);
      expect(statesFullySeeded).toBe(true);
      expect(serviceCallsBeforeSeed).toEqual([]);
      expect(serviceCalls).toEqual([turnOn]);
      expect(
        runtime.engine.state.lighting.devices['lighting.entry']?.observed.power,
      ).toBe(false);
      expect(runtime.engine.state.presence.state).toBe('occupied');
    } finally {
      resolveStatesResponse(new Response('[]'));
      await startup.then(
        (startedRuntime) => startedRuntime.stop(),
        () => undefined,
      );
    }
  });

  it('selects the configured default scene without startup commands and applies it on confirmed occupancy', async () => {
    const mqtt = new FakeRuntimeMqtt();
    const requests: Array<{ url: string }> = [];
    const { runtime } = await startTestRuntime(
      {
        homeAssistant: entry(),
        lightingControlModes: { 'lighting.entry': 'enforce' },
        mqtt: doorway,
        ...everyday,
      },
      {
        homeAssistantFetch: statesFetch(
          [{ entity_id: 'light.entry', state: 'off', attributes: {} }],
          requests,
        ),
        createMqttSubscriber: () => mqtt,
      },
    );
    expect(runtime.engine.state.lighting.currentScene).toBe(
      'scene.everyday_light',
    );
    expect(services(requests)).toEqual([]);

    mqtt.emit('bruno/doorway/availability', 'online', true);
    mqtt.emit('bruno/doorway/snapshot', occupiedSnapshot(Date.now()), false);
    await vi.waitFor(() => expect(services(requests)).toHaveLength(1));

    expect(services(requests)[0]?.url).toBe(turnOn);
    expect(runtime.engine.state.presence.state).toBe('occupied');
    const lighting = runtime.engine.adapter as HomeAssistantLightingAdapter;
    const device = () =>
      runtime.engine.state.lighting.devices['lighting.entry'];
    const desired = device()!.effectiveDesired;
    lighting.acceptStateChangedEvent({
      entity_id: 'light.entry',
      new_state: {
        entity_id: 'light.entry',
        state: 'on',
        attributes: {
          brightness: Math.round(((desired.brightness ?? 55) * 255) / 100),
          color_temp_kelvin: desired.colorTemperature,
        },
      },
    });
    lighting.acceptStateChangedEvent({
      entity_id: 'light.entry',
      new_state: { entity_id: 'light.entry', state: 'off', attributes: {} },
    });
    expect(device()?.effectiveDesired.power).toBe(true);
    expect(device()?.ownership.power?.kind).toBe('scene');
  });

  it('hydrates logical intent before HA seeding and waits for confirmed occupancy', async () => {
    const directory = await runtimeDirectory();
    await writeFile(
      join(directory, 'state.json'),
      JSON.stringify({
        version: 1,
        intent: {
          currentScene: 'scene.everyday',
          sceneRevision: 1,
          continuityExpiresAt: null,
          devices: {
            'lighting.entry': {
              baselineDesired: { power: true },
              effectiveDesired: { power: true },
              ownership: { power: { kind: 'scene', revision: 1 } },
            },
          },
        },
      }),
    );
    const requests: Array<{ url: string }> = [];
    const { runtime } = await startTestRuntime(
      { homeAssistant: entry(), ...everyday },
      {
        homeAssistantFetch: statesFetch(
          [{ entity_id: 'light.entry', state: 'off', attributes: {} }],
          requests,
        ),
      },
      directory,
    );
    const serviceCalls = () => services(requests).map(({ url }) => url);
    expect(runtime.engine.state.lighting.currentScene).toBe(
      'scene.everyday_light',
    );
    expect(runtime.engine.state.presence.state).toBe('unknown');
    expect(runtime.engine.state.commands).toEqual([]);
    expect(serviceCalls()).toEqual([]);

    await runtime.engine.handlePresence({
      type: 'presence.changed',
      presence: 'unknown',
    });
    expect(serviceCalls()).toEqual([]);

    await runtime.engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
    });
    expect(serviceCalls()).toEqual([turnOn]);
    expect(runtime.engine.state.commands).toHaveLength(1);
  });

  it('keeps an expired persisted sleep scene from lighting during HA state seeding', async () => {
    const directory = await runtimeDirectory();
    await writeFile(
      join(directory, 'state.json'),
      JSON.stringify({
        version: 1,
        snapshot: {
          currentScene: 'scene.sleep',
          sceneRevision: 4,
          continuityExpiresAt: Date.now() - 60_000,
          devices: {
            'lighting.entry': {
              baselineDesired: { power: true, brightness: 2 },
              effectiveDesired: { power: true, brightness: 17 },
              ownership: {
                power: { kind: 'scene', revision: 4 },
                brightness: {
                  kind: 'override',
                  actor: { type: 'user', id: 'test-user' },
                  reason: 'temporary',
                  createdAt: Date.now() - 120_000,
                },
              },
            },
          },
        },
      }),
    );
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const { runtime } = await startTestRuntime(
      {
        homeAssistant: entry(),
        scenes: [
          {
            id: 'scene.default',
            name: 'Default',
            lighting: { 'lighting.entry': { power: true, brightness: 50 } },
          },
          {
            id: 'scene.sleep',
            name: 'Sleep',
            lighting: { 'lighting.entry': { power: true, brightness: 2 } },
          },
        ],
        defaultSceneId: 'scene.default',
      },
      {
        homeAssistantFetch: statesFetch(
          [{ entity_id: 'light.entry', state: 'off', attributes: {} }],
          requests,
        ),
      },
      directory,
    );
    const serviceCalls = () =>
      services(requests).map(({ url, init }) => ({
        url,
        body: init?.body?.toString(),
      }));
    expect(runtime.engine.state.presence.state).toBe('unknown');
    expect(runtime.engine.state.lighting.currentScene).toBe('scene.sleep');
    expect(
      runtime.engine.state.lighting.devices['lighting.entry']?.effectiveDesired,
    ).toEqual({ power: true, brightness: 17 });
    expect(serviceCalls()).toEqual([]);

    await runtime.engine.handlePresence({
      type: 'presence.changed',
      presence: 'unknown',
    });
    expect(serviceCalls()).toEqual([]);

    await runtime.engine.handlePresence({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 1,
    });
    expect(serviceCalls()).toEqual([
      {
        url: turnOn,
        body: JSON.stringify({ entity_id: 'light.entry', brightness_pct: 17 }),
      },
    ]);
  });

  it('routes a live STL27L preview through prelight to the mapped HA light service', async () => {
    // Keep real I/O/timers, but make the daytime prelight assertion independent
    // of the developer machine's current Stockholm quiet-hours window.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-10-04T12:00:00+02:00'));
    const mqtt = new FakeRuntimeMqtt();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    await startTestRuntime(
      {
        homeAssistant: entry(),
        mqtt: doorway,
        prelight: {
          targets: {
            'lighting.entry': {
              power: true,
              brightness: 32,
              colorTemperature: 2700,
            },
          },
        },
      },
      {
        homeAssistantFetch: statesFetch([], requests),
        createMqttSubscriber: () => mqtt,
      },
    );

    mqtt.emit('bruno/doorway/preview', 'ON', false);
    await vi.waitFor(() => expect(services(requests)).toHaveLength(1));

    const serviceRequests = services(requests);
    expect(serviceRequests).toHaveLength(1);
    expect(serviceRequests[0]?.url).toBe(turnOn);
    expect(serviceRequests[0]?.init?.method).toBe('POST');
    expect(
      new Headers(serviceRequests[0]?.init?.headers).get('Authorization'),
    ).toBe('Bearer test-ha-token');
    expect(serviceRequests[0]?.init?.body).toBe(
      JSON.stringify({
        entity_id: 'light.entry',
        brightness_pct: 55,
        color_temp_kelvin: 2700,
        transition: 0.1,
      }),
    );
  });

  it('subscribes configured computers before starting the shared MQTT client', async () => {
    vi.stubEnv('LUGN_TEST_API_TOKEN', 'test-api-token');
    const mqtt = new FakeRuntimeMqtt();
    mqtt.onStart = () => {
      const state = fixture('computer-mqtt/state.example.json');
      mqtt.emit(
        `lab/computers/workstation/availability`,
        JSON.stringify({
          schema_version: 1,
          device_id: 'workstation',
          session_id: String(state['session_id']),
          status: 'online',
        }),
        true,
      );
      state['device_id'] = 'workstation';
      state['timestamp_ms'] = Date.now();
      state['inference'] = { activity: 'gaming', basis: 'application_rule' };
      const observations = state['observations'] as Record<string, unknown>;
      const activeApplication = observations['active_application'] as Record<
        string,
        unknown
      >;
      activeApplication['app_id'] = 'game.exe';
      activeApplication['resource_class'] = 'game';
      activeApplication['fullscreen'] = true;
      mqtt.emit(
        `lab/computers/workstation/state`,
        JSON.stringify(state),
        false,
      );
    };

    const directory = await runtimeDirectory('lugn-runtime-computer-');
    const { runtime } = await startTestRuntime(
      {
        http: { bearerTokenEnv: 'LUGN_TEST_API_TOKEN' },
        homeAssistant: entry(),
        mqtt: {
          url: 'mqtt://mqtt.invalid:1883',
          computers: [{ deviceId: 'workstation', baseTopic: 'lab/computers/' }],
        },
      },
      { homeAssistantFetch: statesFetch([]), createMqttSubscriber: () => mqtt },
      directory,
    );
    const { port } = JSON.parse(
      readFileSync(join(directory, 'runtime.json'), 'utf8'),
    ).http as { port: number };

    expect(runtime.engine.state.computer.devices['workstation']).toMatchObject({
      availability: 'online',
      freshness: 'fresh',
      observed: {
        activeApplication: { id: 'game.exe', resourceClass: 'game' },
        fullscreen: true,
      },
      activity: { classification: 'gaming' },
    });
    expect(runtime.engine.state.presence.state).toBe('unknown');
    expect(
      runtime.engine.state.lighting.devices['lighting.entry']?.effectiveDesired,
    ).toEqual({});

    const httpStateResponse = await fetch(`http://127.0.0.1:${port}/state`, {
      headers: { Authorization: 'Bearer test-api-token' },
    });
    expect(httpStateResponse.status).toBe(200);
    const httpState = (await httpStateResponse.json()) as {
      computer: { devices: Record<string, { availability: string }> };
    };
    expect(httpState.computer.devices['workstation']?.availability).toBe(
      'online',
    );

    const streamedUpdates: StateUpdate[] = [];
    const unsubscribe = runtime.engine.stream.subscribe((update) =>
      streamedUpdates.push(update),
    );
    const beforeEventRevision = runtime.engine.state.revision;
    const event = fixture('computer-mqtt/events.example.json');
    event['device_id'] = 'workstation';
    event['timestamp_ms'] = Date.now();
    mqtt.emit('lab/computers/workstation/events', JSON.stringify(event), false);
    expect(streamedUpdates.at(-1)?.domains).toEqual(['computer']);
    expect(streamedUpdates.at(-1)?.patch.computer?.devices).toHaveProperty(
      'workstation',
    );
    const replay = runtime.engine.stream.resume(
      beforeEventRevision,
      runtime.engine.state,
    );
    expect(replay.kind).toBe('updates');
    if (replay.kind !== 'updates') throw new Error('Expected replay updates');
    expect(replay.updates.at(-1)?.patch.computer?.devices).toHaveProperty(
      'workstation',
    );
    unsubscribe();

    await mqtt.stop();
    expect(runtime.engine.state.computer.devices['workstation']).toMatchObject({
      availability: 'unknown',
      freshness: 'unknown',
      reason: 'broker_disconnected',
    });
  });
});

it.each([true, false])(
  'wires the Govee composite with recoverable initial readiness=%s and no startup actuation',
  async (ready) => {
    const directory = await runtimeDirectory('lugn-runtime-govee-');
    const target = 'lighting.govee_ceiling';
    const capabilities = {
      [target]: {
        effects: ['Aurora'],
        zones: true,
        colorTemperature: { min: 2700, max: 6500 },
      },
    };
    const events: string[] = [];
    const client = {
      capabilities: async () => {
        if (!ready) throw new Error('offline');
        return capabilities;
      },
      cancel: async () => {
        events.push('drained');
      },
      apply: async () => {
        events.push('apply');
      },
    };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { runtime } = await startTestRuntime(
      {
        govee: { socketPath: join(directory, 'control.sock') },
        homeAssistant: {
          ...testHomeAssistant,
          entities: { [target]: 'light.ceiling' },
        },
        scenes: [
          {
            id: 'scene.govee_test',
            name: 'Ring',
            lighting: { [target]: { power: true, brightness: 20 } },
            govee: {
              [target]: {
                effect: 'Aurora',
                zones: { main: false, ring: true },
              },
            },
          },
        ],
      },
      {
        lightingIntentPath: join(directory, 'state', 'intent.json'),
        goveeControlClient: client,
        homeAssistantFetch: async (input) => {
          if (String(input).includes('/api/services/')) events.push('static');
          return String(input).endsWith('/api/states')
            ? Response.json([
                { entity_id: 'light.ceiling', state: 'off', attributes: {} },
              ])
            : Response.json([]);
        },
      },
      directory,
    );
    expect(events).toEqual([]);
    if (!ready) {
      expect(runtime.engine.goveeCapabilities).toEqual({});
      await expect(
        runtime.engine.activateScene('scene.govee_test', { type: 'user' }),
      ).rejects.toThrow('Unsupported Govee');
      expect(events).toEqual([]);
      client.capabilities = async () => capabilities;
      await (
        runtime.engine.adapter as GoveePresetLightingAdapter
      ).refreshCapabilities();
      runtime.engine.refreshGoveeCapabilities();
    }
    expect(runtime.engine.goveeCapabilities).toEqual(capabilities);
    await runtime.engine.activateScene('scene.govee_test', { type: 'user' });
    // The fixture reports OFF with an unknown stored mask: it is lit dimly
    // through HA first, masked once lit, then raised to the scene.
    expect(events.slice(0, 4)).toEqual([
      'drained',
      'static',
      'static',
      'apply',
    ]);
    expect(runtime.engine.state.lighting.devices[target]?.govee?.status).toBe(
      'sent',
    );
    await runtime.engine.setLighting(
      target,
      { power: true, colorTemperature: 2200 },
      { actor: { type: 'user' } },
      undefined,
      'target',
    );
    expect(
      runtime.engine.state.lighting.devices[target]?.effectiveDesired
        .colorTemperature,
    ).toBe(2700);
    expect(events.slice(-2)).toEqual(['drained', 'static']);
  },
);
