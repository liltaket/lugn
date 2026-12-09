import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadRuntimeConfig,
  musicLampTuning,
  validateStateDirectoryAncestors,
} from '../src/runtime/config.js';

const temporaryDirectories: string[] = [];
const opticalDefaults = {
  enabled: true,
  wiimHost: null,
  audioSink: null,
  minAudibleMs: 400,
  releaseMs: 1_500,
  levelDb: -55,
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('runtime configuration cross references', () => {
  const minimal = {
    homeAssistant: {
      baseUrl: 'http://ha.local',
      tokenEnv: 'HA_TOKEN',
      entities: { 'lighting.ceiling': 'light.ceiling' },
    },
    scenes: [],
  };
  it('accepts dynamic lighting roles and rejects unmapped lamps or computers', () => {
    const roles = { 'lighting.ceiling': 'accent' };
    expect(
      loadConfig({ ...minimal, dynamicLighting: { targets: roles } })
        .dynamicLighting,
    ).toMatchObject({ targets: roles, idleAfterMs: 300_000 });
    expect(
      captureConfigError(() =>
        loadConfig({
          ...minimal,
          dynamicLighting: { targets: { 'lighting.nowhere': 'accent' } },
        }),
      ).message,
    ).toContain('Dynamic lighting target lighting.nowhere');
    expect(
      captureConfigError(() =>
        loadConfig({
          ...minimal,
          dynamicLighting: { targets: roles, computerDeviceId: 'desktop' },
        }),
      ).message,
    ).toContain('Dynamic lighting computer must be configured');
  });
  it('rejects RGB in a dedicated WLED CCT scene before runtime startup', () => {
    expect(() =>
      loadConfig({
        ...minimal,
        homeAssistant: {
          ...minimal.homeAssistant,
          wledCct: { 'lighting.ceiling': { baseUrl: 'http://wled.test' } },
        },
        scenes: [
          {
            id: 'scene.party',
            name: 'Party',
            lighting: {
              'lighting.ceiling': { power: true, rgb: [255, 10, 100] },
            },
          },
        ],
      }),
    ).toThrow('Dedicated WLED CCT targets cannot use RGB');
  });
  it('accepts optional camera presentation config with validated local definitions and passive triggers', () => {
    expect(loadConfig(minimal).cameraDashboard).toBeUndefined();
    const cameraDashboard = {
      cameras: [{ id: 'entry', name: 'Entré', entityId: 'camera.entry' }],
      triggers: [
        {
          id: 'motion',
          name: 'Rörelse',
          cameraId: 'entry',
          kind: 'state',
          entityId: 'binary_sensor.entry_motion',
          from: 'off',
          to: 'on',
        },
      ],
    };
    expect(loadConfig({ ...minimal, cameraDashboard }).cameraDashboard).toEqual(
      cameraDashboard,
    );
    expect(() =>
      loadConfig({
        ...minimal,
        cameraDashboard: {
          ...cameraDashboard,
          triggers: [{ ...cameraDashboard.triggers[0], cameraId: 'missing' }],
        },
      }),
    ).toThrow('Unknown camera');
    expect(() =>
      loadConfig({
        ...minimal,
        cameraDashboard: {
          ...cameraDashboard,
          cameras: [
            { id: 'entry', name: 'Entré', entityId: 'https://camera.test/' },
          ],
        },
      }),
    ).toThrow('Invalid configuration');
  });

  it('routes computer media only through an explicitly configured MQTT computer and input', () => {
    const config = {
      ...minimal,
      homeAssistant: {
        ...minimal.homeAssistant,
        music: {
          'music.room': {
            entityId: 'media_player.room',
            computerAudio: { deviceId: 'kuffe', source: 'Optical In' },
          },
        },
      },
      mqtt: {
        url: 'mqtt://broker.test:1883',
        computers: [{ deviceId: 'kuffe' }],
      },
    };
    expect(
      loadConfig(config).homeAssistant.music['music.room']?.computerAudio,
    ).toEqual({ deviceId: 'kuffe', source: 'Optical In' });
    const artworkConfig = structuredClone(config);
    Object.assign(
      artworkConfig.homeAssistant.music['music.room'].computerAudio,
      { artwork: true },
    );
    expect(
      loadConfig(artworkConfig).homeAssistant.music['music.room']?.computerAudio
        ?.artwork,
    ).toBe(true);
    expect(() => loadConfig({ ...config, mqtt: undefined })).toThrow(
      'Computer audio device must be configured',
    );
    expect(() =>
      loadConfig({
        ...config,
        mqtt: {
          url: 'mqtt://broker.test:1883',
          computers: [{ deviceId: 'other' }],
        },
      }),
    ).toThrow('Computer audio device must be configured');
    expect(() =>
      loadConfig({
        ...config,
        homeAssistant: {
          ...config.homeAssistant,
          music: {
            'music.room': {
              entityId: 'media_player.room',
              computerAudio: { deviceId: 'kuffe', source: ' ' },
            },
          },
        },
      }),
    ).toThrow();
  });

  it('keeps computer playback opt-in and requires authenticated MQTT when enabled', () => {
    const config = {
      ...minimal,
      homeAssistant: {
        ...minimal.homeAssistant,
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
      },
      mqtt: {
        url: 'mqtt://broker.test:1883',
        computers: [{ deviceId: 'kuffe' }],
      },
    };
    expect(() => loadConfig(config)).toThrow(
      'Computer playback requires authenticated MQTT',
    );
    const authenticated = {
      ...config,
      mqtt: {
        ...config.mqtt,
        usernameEnv: 'MQTT_USER',
        passwordEnv: 'MQTT_PASSWORD',
      },
    };
    expect(
      loadConfig(authenticated, {
        HA_TOKEN: 'ha',
        MQTT_USER: 'controller',
        MQTT_PASSWORD: 'test-only',
      }).homeAssistant.music['music.room']?.computerAudio?.playbackControl,
    ).toBe(true);
  });

  it('keeps computer display control opt-in, authenticated and strictly validated', () => {
    const mqtt = {
      url: 'mqtt://broker.test:1883',
      computers: [{ deviceId: 'kuffe', display: {} }],
    };
    expect(() => loadConfig({ ...minimal, mqtt })).toThrow(
      'Computer display control requires authenticated MQTT',
    );
    const authenticated = {
      ...mqtt,
      usernameEnv: 'MQTT_USER',
      passwordEnv: 'MQTT_PASSWORD',
    };
    const environment = {
      HA_TOKEN: 'ha',
      MQTT_USER: 'controller',
      MQTT_PASSWORD: 'test-only',
    };
    expect(
      loadConfig({ ...minimal, mqtt: authenticated }, environment).mqtt
        ?.computers?.[0]?.display,
    ).toEqual({
      offAfterEmptyMs: 120_000,
      reassertOffMs: 900_000,
      ensureOffWhenAway: true,
      sleepOnBedAllOff: true,
      wakeOnEntry: true,
      wakeInQuietHours: false,
      quietWakeMaxAbsenceMs: 1_200_000,
      inhibitOnActivity: true,
      idleSleepAfterMs: 1_800_000,
      ignoreIdleBlockers: [],
      activeInhibitMaxMs: 1_800_000,
    });
    expect(
      loadConfig(
        {
          ...minimal,
          mqtt: {
            ...authenticated,
            computers: [
              {
                deviceId: 'kuffe',
                display: {
                  powerSensor: {
                    entityId: 'sensor.monitor_plug_power',
                    onAboveWatts: 15,
                    standbyBelowWatts: 3,
                  },
                },
              },
            ],
          },
        },
        environment,
      ).mqtt?.computers?.[0]?.display?.powerSensor,
    ).toEqual({
      entityId: 'sensor.monitor_plug_power',
      onAboveWatts: 15,
      standbyBelowWatts: 3,
      settleMs: 20_000,
    });
    const invalid = (display: unknown) =>
      loadConfig(
        {
          ...minimal,
          mqtt: {
            ...authenticated,
            computers: [{ deviceId: 'kuffe', display }],
          },
        },
        environment,
      );
    expect(() =>
      invalid({
        powerSensor: {
          entityId: 'sensor.monitor_plug_power',
          onAboveWatts: 5,
          standbyBelowWatts: 5,
        },
      }),
    ).toThrow('standbyBelowWatts must be lower than onAboveWatts');
    expect(() =>
      invalid({
        powerSensor: {
          entityId: 'switch.plug',
          onAboveWatts: 10,
          standbyBelowWatts: 1,
        },
      }),
    ).toThrow();
    expect(() => invalid({ offAfterEmptyMs: 100 })).toThrow();
    expect(() => invalid({ unknownKey: true })).toThrow();
  });

  it('turns fast WiiM Optical switching on for every computer and lets the configuration tune it', () => {
    const configured = (opticalSwitch: unknown) =>
      loadConfig({
        ...minimal,
        mqtt: {
          url: 'mqtt://broker.test:1883',
          computers: [{ deviceId: 'kuffe', opticalSwitch }],
        },
      });
    expect(configured({}).mqtt?.computers?.[0]?.opticalSwitch).toEqual(
      opticalDefaults,
    );
    expect(
      configured({
        wiimHost: '192.168.10.194',
        audioSink: 'alsa_output.iec958-stereo',
        minAudibleMs: 250,
      }).mqtt?.computers?.[0]?.opticalSwitch,
    ).toEqual({
      ...opticalDefaults,
      wiimHost: '192.168.10.194',
      audioSink: 'alsa_output.iec958-stereo',
      minAudibleMs: 250,
    });
    expect(
      configured({ enabled: false }).mqtt?.computers?.[0]?.opticalSwitch
        ?.enabled,
    ).toBe(false);
    for (const invalid of [
      { wiimHost: '8.8.8.8' },
      { minAudibleMs: 50 },
      { levelDb: -5 },
      { unknownKey: true },
    ])
      expect(() => configured(invalid)).toThrow();
  });

  it('defaults computer MQTT integrations and validates their topic and freshness settings', () => {
    expect(
      loadConfig({ ...minimal, mqtt: { url: 'mqtt://broker.test:1883' } }).mqtt
        ?.computers,
    ).toEqual([]);

    const mqtt = {
      url: 'mqtt://broker.test:1883',
      computers: [
        { deviceId: 'workstation' },
        {
          deviceId: 'media_pc',
          baseTopic: 'custom/desktops///',
          maxAgeMs: 120_000,
        },
      ],
    };
    expect(loadConfig({ ...minimal, mqtt }).mqtt?.computers).toEqual([
      {
        deviceId: 'workstation',
        baseTopic: 'lugn/computers',
        maxAgeMs: 90_000,
        opticalSwitch: opticalDefaults,
      },
      {
        deviceId: 'media_pc',
        baseTopic: 'custom/desktops',
        maxAgeMs: 120_000,
        opticalSwitch: opticalDefaults,
      },
    ]);

    for (const computers of [
      [{ deviceId: 'same' }, { deviceId: 'same' }],
      [{ deviceId: 'bad id' }],
      [{ deviceId: 'one', baseTopic: 'desktop/+' }],
      [{ deviceId: 'one', baseTopic: 'desktop/#' }],
      [{ deviceId: 'one', baseTopic: 'desktop/\u0000state' }],
      [{ deviceId: 'one', baseTopic: '///' }],
      [{ deviceId: 'one', maxAgeMs: 999 }],
      [{ deviceId: 'one', maxAgeMs: 300_001 }],
    ]) {
      expect(() =>
        loadConfig({
          ...minimal,
          mqtt: { url: 'mqtt://broker.test:1883', computers },
        }),
      ).toThrow('Invalid configuration');
    }
  });
  it('defaults WLED CCT control off and validates its mapped targets and endpoints', () => {
    expect(loadConfig(minimal).homeAssistant.wledCct).toEqual({});
    const wledConfig = (wledCct: unknown) => ({
      ...minimal,
      homeAssistant: { ...minimal.homeAssistant, wledCct },
    });
    expect(
      loadConfig(
        wledConfig({ 'lighting.ceiling': { baseUrl: 'http://wled.local' } }),
      ).homeAssistant.wledCct,
    ).toEqual({
      'lighting.ceiling': { baseUrl: 'http://wled.local', segmentId: 0 },
    });
    for (const wledCct of [
      { 'lighting.missing': { baseUrl: 'http://wled.local' } },
      { 'lighting.ceiling': { baseUrl: 'ftp://wled.local' } },
      { 'lighting.ceiling': { baseUrl: 'http://user:password@wled.local' } },
      { 'lighting.ceiling': { baseUrl: 'http://wled.local/path' } },
      { 'lighting.ceiling': { baseUrl: 'http://wled.local/?token=secret' } },
      { 'lighting.ceiling': { baseUrl: 'http://wled.local', segmentId: -1 } },
    ])
      expect(() => loadConfig(wledConfig(wledCct))).toThrow(
        'Invalid configuration',
      );
  });
  it('accepts the lamp15 native firmware with defaults and keeps its fallback mapped', () => {
    const lampConfig = (lamp15: unknown, scenes: unknown[] = []) => ({
      ...minimal,
      homeAssistant: {
        ...minimal.homeAssistant,
        entities: {
          ...minimal.homeAssistant.entities,
          'lighting.monitor_front': 'light.yeelight_lamp15',
          'lighting.monitor_back': 'light.yeelight_lamp15_ambilight',
        },
      },
      scenes,
      lamp15,
    });
    const lamp15 = {
      host: '192.0.2.108',
      front: { target: 'lighting.monitor_front' },
      rear: { target: 'lighting.monitor_back' },
    };
    expect(loadConfig(lampConfig(lamp15)).lamp15).toEqual({
      ...lamp15,
      discover: true,
      pollMs: 5_000,
      front: {
        target: 'lighting.monitor_front',
        transitionMs: 500,
        minPermille: 1,
        maxPermille: 1000,
        gamma: 2.2,
      },
      rear: {
        target: 'lighting.monitor_back',
        transitionMs: 500,
        maxBrightness: 100,
        flip: true,
        multiColour: 'automatic',
      },
      boot: {},
      music: {
        enabled: true,
        speed: 1,
        intensity: 0.7,
        brightness: 1,
        pausedLevel: 0.45,
        fps: 25,
        excludeScenes: [],
      },
      dial: {
        enabled: true,
        layout: 'music',
        volumeStep: 2,
        doublePressMs: 300,
        brightnessStep: 5,
        sceneDetentsPerStep: 2,
        turnFadeMs: 100,
        pressScene: 'scene.dynamic',
        longPressScene: 'scene.dynamic',
      },
    });
    expect(
      loadConfig(
        lampConfig({
          ...lamp15,
          dial: {
            enabled: false,
            layout: 'lights',
            volumeStep: 5,
            doublePressMs: 400,
            musicTarget: 'music.room',
            brightnessStep: 10,
            sceneDetentsPerStep: 1,
            turnFadeMs: 0,
          },
        }),
      ).lamp15?.dial,
    ).toEqual({
      enabled: false,
      layout: 'lights',
      volumeStep: 5,
      doublePressMs: 400,
      musicTarget: 'music.room',
      brightnessStep: 10,
      sceneDetentsPerStep: 1,
      turnFadeMs: 0,
      pressScene: 'scene.dynamic',
      longPressScene: 'scene.dynamic',
    });
    expect(
      loadConfig(
        lampConfig({
          ...lamp15,
          boot: { profile: { name: 'quality' }, calib: { ww_gain: 1250 } },
        }),
      ).lamp15?.boot,
    ).toEqual({ profile: { name: 'quality' }, calib: { ww_gain: 1250 } });
    const withoutHost = { front: lamp15.front, rear: lamp15.rear };
    expect(loadConfig(lampConfig(withoutHost)).lamp15?.host).toBeUndefined();
    for (const invalid of [
      { ...lamp15, host: 'lamp15.local' },
      { ...withoutHost, discover: false },
      { ...lamp15, rear: { target: 'lighting.monitor_front' } },
      { ...lamp15, front: { target: 'lighting.missing' } },
      {
        ...lamp15,
        front: {
          target: 'lighting.monitor_front',
          minPermille: 900,
          maxPermille: 800,
        },
      },
      { ...lamp15, boot: { calib: { unknown_gain: 1 } } },
      { ...lamp15, music: { fps: 120 } },
      { ...lamp15, dial: { brightnessStep: 0 } },
      { ...lamp15, dial: { sceneDetentsPerStep: 0 } },
      { ...lamp15, dial: { sceneDetentsPerStep: 5 } },
      { ...lamp15, dial: { sceneDetentsPerStep: 1.5 } },
      { ...lamp15, dial: { turnFadeMs: -1 } },
      { ...lamp15, dial: { turnFadeMs: 401 } },
      { ...lamp15, dial: { pressScene: 'dynamic' } },
      { ...lamp15, dial: { volume: true } },
      { ...lamp15, unknown: true },
    ])
      expect(() => loadConfig(lampConfig(invalid))).toThrow(
        'Invalid configuration',
      );
    expect(
      captureConfigError(() =>
        loadConfig(
          lampConfig(lamp15, [
            {
              id: 'scene.red',
              name: 'Red',
              lighting: {
                'lighting.monitor_front': { power: true, rgb: [255, 0, 0] },
              },
            },
          ]),
        ),
      ).message,
    ).toContain('white only');
  });
  it('accepts the LB100 strip as a native light outside homeAssistant.entities', () => {
    const stripConfig = (
      lb100: unknown,
      extra: Record<string, unknown> = {},
    ) => ({
      ...minimal,
      lb100,
      ...extra,
    });
    const lb100 = { target: 'lighting.cleverio_bar', host: '192.0.2.137' };
    expect(loadConfig(stripConfig(lb100)).lb100).toEqual({
      ...lb100,
      discover: true,
      announcePort: 21327,
      controlPort: 21326,
      streamPort: 21324,
      httpPort: 80,
      pollMs: 5_000,
      infoPollMs: 60_000,
      transitionMs: 500,
      brightness: { minPermille: 1, maxPermille: 1000, gamma: 2.2 },
      boot: {},
    });
    // Scenes, control modes and Dynamisk may name it like any other light.
    const config = loadConfig(
      stripConfig(lb100, {
        scenes: [
          {
            id: 'scene.red',
            name: 'Red',
            lighting: {
              'lighting.cleverio_bar': { power: true, rgb: [255, 0, 0] },
            },
          },
        ],
        lightingControlModes: { 'lighting.cleverio_bar': 'enforce' },
      }),
    );
    expect(config.scenes?.[0]?.lighting).toHaveProperty(
      'lighting.cleverio_bar',
    );
    expect(
      loadConfig(
        stripConfig({ ...lb100, boot: { calib: { warm_k: 2600, floor: 9 } } }),
      ).lb100?.boot,
    ).toEqual({ calib: { warm_k: 2600, floor: 9 } });
    for (const invalid of [
      { ...lb100, host: 'lb100.local' },
      { target: lb100.target, discover: false },
      { ...lb100, infoPollMs: 1_000 },
      { ...lb100, controlPort: 0 },
      { ...lb100, boot: { calib: { unknown_gain: 1 } } },
      { ...lb100, curve: 'bouncy' },
      { ...lb100, unknown: true },
    ])
      expect(() => loadConfig(stripConfig(invalid))).toThrow(
        'Invalid configuration',
      );
    const mapped = Object.keys(minimal.homeAssistant.entities)[0]!;
    expect(
      captureConfigError(() =>
        loadConfig(stripConfig({ ...lb100, target: mapped })),
      ).message,
    ).toContain('remove it from homeAssistant.entities');
  });
  it('tunes the music light per lamp and checks lamps, modes and layers', () => {
    const lb100 = { target: 'lighting.cleverio_bar', host: '192.0.2.137' };
    const withMusic = (musicReactive: unknown) =>
      loadConfig({ ...minimal, lb100, musicReactive });
    const config = withMusic({
      speakerDelayMs: 110,
      defaults: { 'lighting.cleverio_bar': 'puls' },
      modes: { puls: { layers: { swell: { amount: 0.2 } } } },
      lamps: {
        'lighting.cleverio_bar': {
          intensity: 0.8,
          maxBoost: 0.3,
          rotation: { direction: -1 },
          modes: { fest: { rest: 0.8, layers: { chase: { width: 0.2 } } } },
        },
      },
    }).musicReactive!;
    expect(config.port).toBe(21330);
    expect(musicLampTuning(config, 'lighting.cleverio_bar')).toEqual({
      // Unset: the speaker's delay minus the lamp's own 15 ms.
      delayMs: 95,
      intensity: 0.8,
      maxBoost: 0.3,
      minLevel: 0.3,
      saturation: 1,
      hueShiftDeg: 0,
      halfTimeAboveBpm: 140,
      rotation: { direction: -1 },
      modes: [
        { puls: { layers: { swell: { amount: 0.2 } } } },
        { fest: { rest: 0.8, layers: { chase: { width: 0.2 } } } },
      ],
    });
    expect(
      musicLampTuning(withMusic({ speakerDelayMs: 10 }).musicReactive!, 'x')
        .delayMs,
    ).toBe(0);
    // A layer may take other triggers, and a new one joins with an effect.
    const added = {
      trummor: {
        layers: {
          kick: { triggers: ['hat'], colour: 'white', loudness: 0.5 },
          meter: { effect: 'level', amount: 0.3, tint: 0.2, from: 'ends' },
        },
      },
    };
    expect(withMusic({ modes: added }).musicReactive!.modes).toEqual(added);
    for (const [musicReactive, message] of [
      [{ defaults: { 'lighting.cleverio_bar': 'pulse' } }, 'Invalid'],
      [{ lamps: { 'lighting.ceiling': {} } }, 'cannot follow the beat'],
      [{ modes: { puls: { layers: { flash: { amount: 1 } } } } }, 'no layer'],
      [
        { modes: { puls: { layers: { swell: { triggers: ['clap'] } } } } },
        'Invalid',
      ],
      [{ modes: { niva: { layers: { level: { effect: 'vu' } } } } }, 'Invalid'],
      [
        {
          lamps: {
            'lighting.cleverio_bar': {
              modes: { andas: { layers: { breathe: { colour: 'red' } } } },
            },
          },
        },
        'Invalid',
      ],
      [{ lamps: { 'lighting.cleverio_bar': { intensity: 3 } } }, 'Invalid'],
    ] as const)
      expect(
        captureConfigError(() => withMusic(musicReactive)).message,
      ).toContain(message);
  });
  it('resolves the screen ambilight token and needs the display server', () => {
    const environment = {
      HA_TOKEN: 'deterministic-test-token',
      DESK_HUB_TOKEN: 'd'.repeat(32),
      LUGN_AMBILIGHT_TOKEN: 'a'.repeat(24),
    };
    const config = (ambilight: unknown, display = true) => ({
      ...minimal,
      homeAssistant: {
        ...minimal.homeAssistant,
        entities: {
          ...minimal.homeAssistant.entities,
          'lighting.monitor_front': 'light.yeelight_lamp15',
          'lighting.monitor_back': 'light.yeelight_lamp15_ambilight',
        },
      },
      lamp15: {
        front: { target: 'lighting.monitor_front' },
        rear: { target: 'lighting.monitor_back' },
        ambilight,
      },
      ...(display
        ? {
            display: {
              publicUrl: 'http://192.0.2.10:8788',
              hubs: [
                {
                  id: 'desk-hub',
                  role: 'desk',
                  castHost: '192.0.2.20',
                  tokenEnv: 'DESK_HUB_TOKEN',
                },
              ],
            },
          }
        : {}),
    });
    expect(
      loadConfig(config({ tokenEnv: 'LUGN_AMBILIGHT_TOKEN' }), environment)
        .lamp15?.ambilight,
    ).toEqual({ token: 'a'.repeat(24), enterMs: 3_000, leaveMs: 15_000 });
    expect(() =>
      loadConfig(config({ tokenEnv: 'LUGN_MISSING_TOKEN' }), environment),
    ).toThrow('LUGN_MISSING_TOKEN');
    expect(() =>
      loadConfig(config({ tokenEnv: 'LUGN_AMBILIGHT_TOKEN' }), {
        ...environment,
        LUGN_AMBILIGHT_TOKEN: 'short',
      }),
    ).toThrow('at least 16 characters');
    expect(
      captureConfigError(() =>
        loadConfig(
          config({ tokenEnv: 'LUGN_AMBILIGHT_TOKEN' }, false),
          environment,
        ),
      ).message,
    ).toContain('configure display');
  });
  it('validates per-light control modes and requires mapped targets', () => {
    expect(loadConfig(minimal).lightingControlModes).toEqual({});
    expect(
      loadConfig({
        ...minimal,
        lightingControlModes: { 'lighting.ceiling': 'enforce' },
      }).lightingControlModes,
    ).toEqual({ 'lighting.ceiling': 'enforce' });
    for (const lightingControlModes of [
      { 'lighting.missing': 'enforce' },
      { 'lighting.ceiling': 'unsupported' },
      { 'switch.ceiling': 'enforce' },
    ])
      expect(() => loadConfig({ ...minimal, lightingControlModes })).toThrow(
        'Invalid configuration',
      );
  });
  it('defaults absent music mappings to empty and resolves configured music sources', () => {
    expect(loadConfig(minimal).homeAssistant.buttons).toEqual({});
    expect(loadConfig(minimal).homeAssistant.music).toEqual({});
    expect(
      loadConfig({
        ...minimal,
        homeAssistant: {
          ...minimal.homeAssistant,
          music: {
            'music.room': {
              entityId: 'media_player.room',
              sources: ['Optical'],
            },
          },
        },
      }).homeAssistant.music,
    ).toEqual({
      'music.room': {
        entityId: 'media_player.room',
        sources: ['Optical'],
        presets: { spotify_dj: 1, optical: 4 },
      },
    });
  });
  it('resolves distinct configured semantic buttons', () => {
    expect(
      loadConfig({
        ...minimal,
        homeAssistant: {
          ...minimal.homeAssistant,
          buttons: { 'button.pc_lock': 'button.pc_lock' },
        },
      }).homeAssistant.buttons,
    ).toEqual({ 'button.pc_lock': 'button.pc_lock' });

    for (const buttons of [
      { 'button.a': 'button.same', 'button.b': 'button.same' },
      { 'button.a': 'switch.same' },
      { 'switch.a': 'button.same' },
    ]) {
      expect(() =>
        loadConfig({
          ...minimal,
          homeAssistant: { ...minimal.homeAssistant, buttons },
        }),
      ).toThrow('Invalid configuration');
    }
  });
  it('rejects duplicate media mappings and duplicate or empty sources', () => {
    for (const music of [
      {
        'music.one': { entityId: 'media_player.room', sources: [] },
        'music.two': { entityId: 'media_player.room', sources: [] },
      },
      {
        'music.one': {
          entityId: 'media_player.room',
          sources: ['Optical', 'Optical'],
        },
      },
      { 'music.one': { entityId: 'media_player.room', sources: [''] } },
    ])
      expect(() =>
        loadConfig({
          ...minimal,
          homeAssistant: { ...minimal.homeAssistant, music },
        }),
      ).toThrow('Invalid configuration');
  });
  it('requires the default scene light IDs when scenes are omitted', () => {
    expect(() =>
      loadConfig({
        homeAssistant: {
          baseUrl: 'http://homeassistant.local:8123',
          tokenEnv: 'HA_TOKEN',
          entities: { 'lighting.ceiling': 'light.ceiling' },
        },
      }),
    ).toThrow(
      'Scene target lighting.desk is not mapped in homeAssistant.entities',
    );
  });

  it('requires configured lights for explicit scene and prelight targets', () => {
    expect(() =>
      loadConfig({
        homeAssistant: {
          baseUrl: 'http://homeassistant.local:8123',
          tokenEnv: 'HA_TOKEN',
          entities: { 'lighting.ceiling': 'light.ceiling' },
        },
        scenes: [
          {
            id: 'scene.custom',
            name: 'Custom',
            lighting: { 'lighting.desk': { power: true } },
          },
        ],
        prelight: {
          targets: { 'lighting.desk': { power: true } },
        },
      }),
    ).toThrow(/Scene target lighting\.desk.*Prelight target lighting\.desk/);
  });

  it('accepts only a configured default scene', () => {
    const configuredScenes = [
      {
        id: 'scene.everyday',
        name: 'Everyday',
        lighting: { 'lighting.ceiling': { power: true } },
      },
    ];
    expect(
      loadConfig({
        ...minimal,
        scenes: configuredScenes,
        defaultSceneId: 'scene.everyday',
      }).defaultSceneId,
    ).toBe('scene.everyday');
    expect(() =>
      loadConfig({
        ...minimal,
        scenes: configuredScenes,
        defaultSceneId: 'scene.missing',
      }),
    ).toThrow('defaultSceneId: Default scene scene.missing is not configured');
    expect(loadConfig(minimal).defaultSceneId).toBeUndefined();
  });

  it('requires a bearer token for trusted proxy origins and accepts bare origins only', () => {
    expect(loadConfig(minimal).http.trustedOrigins).toEqual([]);
    expect(() =>
      loadConfig({
        ...minimal,
        http: { trustedOrigins: ['https://lugn.example.test'] },
      }),
    ).toThrow('trustedOrigins requires an HTTP bearer token');

    expect(
      loadConfig(
        {
          ...minimal,
          http: {
            bearerTokenEnv: 'API_TOKEN_B64',
            trustedOrigins: [
              'https://lugn.example.test',
              'http://lugn.example.test',
            ],
          },
        },
        {
          HA_TOKEN: 'ha-token',
          API_TOKEN_B64: Buffer.from('api-token').toString('base64url'),
        },
      ).http.trustedOrigins,
    ).toEqual(['https://lugn.example.test', 'http://lugn.example.test']);

    expect(() =>
      loadConfig({
        ...minimal,
        http: {
          bearerTokenEnv: 'API_TOKEN',
          trustedOrigins: ['https://lugn.example.test/panel'],
        },
      }),
    ).toThrow('Invalid configuration');
  });

  it('keeps persisted state inside the service writable state directory', () => {
    const stateDirectory = join(homedir(), '.local', 'state', 'lugn');
    expect(loadConfig(minimal).statePath).toBe(
      join(stateDirectory, 'lighting-intent.json'),
    );
    const customPath = join(stateDirectory, 'custom.json');
    expect(loadConfig({ ...minimal, statePath: customPath }).statePath).toBe(
      customPath,
    );
    expect(
      loadConfig(minimal, {
        HA_TOKEN: 'deterministic-test-token',
        LUGN_STATE_PATH: customPath,
      }).statePath,
    ).toBe(customPath);

    for (const statePath of [
      join(tmpdir(), 'outside.json'),
      join(stateDirectory, 'nested', 'lighting-intent.json'),
      'relative.json',
    ])
      expect(() => loadConfig({ ...minimal, statePath })).toThrow(
        'statePath must be',
      );
  });

  it('rejects symlinked state directory ancestors', () => {
    const homeDirectory = mkdtempSync(join(tmpdir(), 'lugn-state-home-'));
    temporaryDirectories.push(homeDirectory);
    const outside = join(homeDirectory, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(homeDirectory, '.local'), 'dir');

    expect(() => validateStateDirectoryAncestors(homeDirectory)).toThrow(
      'must be a regular directory',
    );
  });

  it('reads Hub rules, defaulting to none, and rejects a malformed rule', () => {
    const environment = {
      HA_TOKEN: 'deterministic-test-token',
      DESK_HUB_TOKEN: 'd'.repeat(32),
    };
    const withRules = (rules?: unknown) => ({
      ...minimal,
      display: {
        publicUrl: 'http://192.0.2.10:8788',
        hubs: [
          {
            id: 'desk-hub',
            role: 'desk',
            castHost: '192.0.2.20',
            tokenEnv: 'DESK_HUB_TOKEN',
          },
        ],
        ...(rules === undefined ? {} : { rules }),
      },
    });
    expect(loadConfig(withRules(), environment).display?.rules).toEqual([]);
    const rule = {
      id: 'away-calm',
      when: { home: 'away' },
      then: { only: ['clock'], dim: 0.5 },
    };
    expect(
      loadConfig(withRules([rule]), environment).display?.rules[0],
    ).toMatchObject({ id: 'away-calm', enabled: true, priority: 0 });
    expect(
      captureConfigError(() =>
        loadConfig(
          withRules([{ ...rule, when: { home: 'sometimes' } }]),
          environment,
        ),
      ).message,
    ).toContain('rules');
    expect(
      captureConfigError(() => loadConfig(withRules([rule, rule]), environment))
        .message,
    ).toContain('unique');
  });

  it('reads a photo frame of thousands of pictures and an old analysis setting', () => {
    const album = 'https://photos.icloud.com/shared/album/ABCDEFGH12345678';
    expect(
      loadConfig({ ...minimal, photoFrame: { albumUrl: album } }).photoFrame
        ?.maxPhotos,
    ).toBe(5000);
    expect(
      loadConfig({
        ...minimal,
        photoFrame: { albumUrl: album, maxPhotos: 20_000 },
      }).photoFrame?.maxPhotos,
    ).toBe(20_000);
    expect(
      captureConfigError(() =>
        loadConfig({
          ...minimal,
          photoFrame: { albumUrl: album, maxPhotos: 20_001 },
        }),
      ).message,
    ).toContain('photoFrame.maxPhotos');
    // A config.json from the on-device analysis still loads.
    expect(
      loadConfig({
        ...minimal,
        photoFrame: {
          albumUrl: album,
          intelligence: { enabled: true, modelsDir: '/var/lib/lugn/models' },
        },
      }).photoFrame?.intelligence?.enabled,
    ).toBe(true);
  });

  it('resolves an optional per-Hub pointer bridge and rejects malformed ones', () => {
    const hub = {
      id: 'desk-hub',
      role: 'desk',
      castHost: '192.168.10.166',
      tokenEnv: 'DESK_HUB_TOKEN',
    };
    const withHub = (extra: Record<string, unknown>) => ({
      ...minimal,
      display: {
        publicUrl: 'http://192.168.10.132:8788',
        hubs: [{ ...hub, ...extra }],
      },
    });
    const pointerSecret = 'pointer secret/with+chars';
    const environment = {
      HA_TOKEN: 'deterministic-test-token',
      DESK_HUB_TOKEN: 'd'.repeat(32),
      HUB_POINTER_TOKEN_B64: Buffer.from(pointerSecret, 'utf8').toString(
        'base64url',
      ),
    };
    expect(
      loadConfig(withHub({}), environment).display?.hubs[0],
    ).not.toHaveProperty('pointerBridge');
    expect(
      loadConfig(
        withHub({
          pointerBridge: {
            url: 'ws://192.168.10.20:8791/hub-pointer',
            tokenEnv: 'HUB_POINTER_TOKEN_B64',
          },
        }),
        environment,
      ).display?.hubs[0]?.pointerBridge,
    ).toEqual({
      url: 'ws://192.168.10.20:8791/hub-pointer',
      token: pointerSecret,
    });

    const missing = captureConfigError(() =>
      loadConfig(
        withHub({
          pointerBridge: {
            url: 'ws://192.168.10.20:8791/hub-pointer',
            tokenEnv: 'MISSING_POINTER_TOKEN',
          },
        }),
        environment,
      ),
    );
    expect(missing.message).toContain('MISSING_POINTER_TOKEN');

    for (const [pointerBridge, message] of [
      [
        { url: 'http://192.168.10.20:8791/hub-pointer', tokenEnv: 'X' },
        'must use ws:// or wss://',
      ],
      [
        { url: 'ws://192.168.10.20:8791/hub-pointer?a=1', tokenEnv: 'X' },
        'without credentials, query or fragment',
      ],
      [
        { url: 'ws://user:pw@192.168.10.20:8791/hub-pointer', tokenEnv: 'X' },
        'without credentials, query or fragment',
      ],
      [{ url: 'not a url', tokenEnv: 'X' }, 'must be a valid URL'],
      [
        {
          url: 'ws://192.168.10.20:8791/hub-pointer',
          tokenEnv: 'X',
          origin: 'http://x',
        },
        'pointerBridge',
      ],
      [{ url: 'ws://192.168.10.20:8791/hub-pointer' }, 'tokenEnv'],
    ] as const) {
      const error = captureConfigError(() =>
        loadConfig(withHub({ pointerBridge }), environment),
      );
      expect(error.message).toContain('Invalid configuration');
      expect(error.message).toContain(message);
    }
  });

  it('decodes canonical base64url secret references and rejects malformed values without echoing them', () => {
    const secret = `a token with 'quotes" and backtick\n?`;
    const base64Config = {
      ...minimal,
      homeAssistant: { ...minimal.homeAssistant, tokenEnv: 'HA_TOKEN_B64' },
    };
    const validEnvironment = {
      HA_TOKEN_B64: Buffer.from(secret, 'utf8').toString('base64url'),
    };
    expect(loadConfig(base64Config, validEnvironment).homeAssistant.token).toBe(
      secret,
    );

    const missingError = captureConfigError(() => loadConfig(base64Config, {}));
    expect(missingError.message).toContain('HA_TOKEN_B64');
    expect(missingError.message).not.toContain(secret);

    for (const malformed of ['%%%invalid', 'abc=', 'not-base64!']) {
      const error = captureConfigError(() =>
        loadConfig(base64Config, { HA_TOKEN_B64: malformed }),
      );
      expect(error.message).toContain('invalid base64url encoding');
      expect(error.message).not.toContain(malformed);
    }
  });
});

describe('optional 3D printer', () => {
  const base = {
    homeAssistant: {
      baseUrl: 'http://ha.local',
      tokenEnv: 'HA_TOKEN',
      entities: { 'lighting.ceiling': 'light.ceiling' },
    },
    scenes: [],
  };
  it('is absent unless configured and keeps its defaults', () => {
    expect(loadConfig(base).homeAssistant.printer).toBeUndefined();
    expect(
      loadConfig({
        ...base,
        homeAssistant: {
          ...base.homeAssistant,
          printer: { entityPrefix: 'a1_0123456789abcde' },
        },
      }).homeAssistant.printer,
    ).toEqual({ entityPrefix: 'a1_0123456789abcde', resultVisibleMinutes: 20 });
  });
  it('rejects an entity prefix that is not a plain HA object id', () => {
    expect(() =>
      loadConfig({
        ...base,
        homeAssistant: {
          ...base.homeAssistant,
          printer: { entityPrefix: 'sensor.a1' },
        },
      }),
    ).toThrow();
  });
});

function loadConfig(
  config: unknown,
  environment: NodeJS.ProcessEnv = { HA_TOKEN: 'deterministic-test-token' },
): ReturnType<typeof loadRuntimeConfig> {
  const directory = mkdtempSync(join(tmpdir(), 'lugn-runtime-config-'));
  temporaryDirectories.push(directory);
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify(config), 'utf8');
  return loadRuntimeConfig(path, environment);
}

function captureConfigError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('expected config load to fail');
}
