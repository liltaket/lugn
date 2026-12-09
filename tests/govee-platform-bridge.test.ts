import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { connect } from 'mqtt';
import type { RuntimeConfig } from '../src/runtime/config.js';
import type { GoveePresetControls } from '../src/runtime/govee-preset-controls.js';
import {
  platformScenes,
  type PlatformDevice,
  type PlatformState,
} from '../src/adapters/govee-platform.js';
import {
  applyPlatformControls,
  GoveePlatformConfigSchema,
  PLATFORM_EXTERNAL_UNKNOWN,
  PLATFORM_RESUME_LUGN,
  platformEffectControls,
  platformEffectSelection,
  platformSelectDiscovery,
  platformZoneControls,
  platformZoneDiscovery,
  platformZoneFeatures,
  platformZoneMaskControls,
  platformZoneState,
  resolvePlatformKey,
  startGoveePlatformBridge,
  type PlatformControlPort,
} from '../src/runtime/govee-platform-bridge.js';

const config = GoveePlatformConfigSchema.parse({
  apiKeyEnv: 'GOVEE_KEY_B64',
  devices: [
    {
      id: 'ceiling',
      name: 'Taklampa',
      target: 'lighting.ceiling',
      sku: 'H60A6',
      device: 'AA:BB:CC:DD:EE:FF:00:11',
      zones: [
        {
          id: 'main',
          name: 'Huvudljus',
          powerInstance: 'mainLightToggle',
          segments: [12],
        },
        {
          id: 'ring',
          name: 'Yttre ring',
          powerInstance: 'backgroundLightToggle',
          segments: Array.from({ length: 12 }, (_, i) => i),
        },
      ],
    },
  ],
});
const fixture = config.devices[0]!;
const main = fixture.zones![0]!,
  ring = fixture.zones![1]!;
const toggle = (instance: string) => ({
  type:
    instance === 'powerSwitch'
      ? 'devices.capabilities.on_off'
      : 'devices.capabilities.toggle',
  instance,
  parameters: {
    dataType: 'ENUM',
    options: [
      { name: 'on', value: 1 },
      { name: 'off', value: 0 },
    ],
  },
});
/** The control the bridge sends for one zone toggle. */
const toggleControl = (instance: string, value: 0 | 1) => ({
  type: toggle(instance).type,
  instance,
  value,
});
const segment = (instance: string, field: string, max: number) => ({
  type: 'devices.capabilities.segment_color_setting',
  instance,
  parameters: {
    dataType: 'STRUCT',
    fields: [
      {
        fieldName: 'segment',
        dataType: 'Array',
        elementType: 'INTEGER',
        elementRange: { min: 0, max: 12 },
        size: { min: 1, max: 13 },
        required: true,
      },
      {
        fieldName: field,
        dataType: 'INTEGER',
        range: { min: 0, max, precision: 1 },
        required: true,
      },
    ],
  },
});
const colorSetting = (instance: string, min: number, max: number) => ({
  type: 'devices.capabilities.color_setting',
  instance,
  parameters: { dataType: 'INTEGER', range: { min, max, precision: 1 } },
});
const scene = {
  type: 'devices.capabilities.dynamic_scene',
  instance: 'lightScene',
  parameters: {
    dataType: 'ENUM',
    options: [
      { name: 'Forest', value: { id: 1, paramId: 2 } },
      { name: 'Ocean', value: 99 },
    ],
  },
};
const metadata: PlatformDevice = {
  sku: fixture.sku,
  device: fixture.device,
  capabilities: [
    toggle('powerSwitch'),
    toggle('mainLightToggle'),
    toggle('backgroundLightToggle'),
    segment('segmentedBrightness', 'brightness', 100),
    segment('segmentedColorRgb', 'rgb', 16777215),
    scene,
  ],
};
const catalogs = platformScenes([scene]);
const state = (sku = fixture.sku): PlatformState => ({
  sku,
  device: fixture.device,
  capabilities: [
    {
      type: 'devices.capabilities.online',
      instance: 'online',
      state: { value: true },
    },
    ...['powerSwitch', 'mainLightToggle', 'backgroundLightToggle'].map(
      (instance) => ({
        type: toggle(instance).type,
        instance,
        state: { value: 1 },
      }),
    ),
    {
      type: scene.type,
      instance: scene.instance,
      state: { value: { id: 1, paramId: 2 } },
    },
  ],
});
const runtime: RuntimeConfig = {
  http: {
    host: '127.0.0.1',
    port: 8787,
    trustedOrigins: [],
    bearerToken: 'lugn-secret',
  },
  homeAssistant: {
    baseUrl: 'http://ha',
    token: 'unused',
    entities: { [fixture.target]: 'light.h60a6' },
    buttons: {},
    switches: {},
    music: {},
    environment: { temperature: '', humidity: '', co2: '', pm25: '' },
  },
  mqtt: { url: 'mqtt://broker', baseTopic: 'unused', maxAgeMs: 7000 },
  prelight: { targets: {}, maxDurationMs: 5000 },
  statePath: '/unused',
};
function port(): PlatformControlPort {
  return {
    assertSession: vi.fn(),
    begin: vi.fn(async () => 'mine'),
    owns: vi.fn(async () => true),
    end: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
  };
}
class FakeClient extends EventEmitter {
  connected = true;
  published: Array<{ topic: string; value: string }> = [];
  publishAsync = vi.fn(async (topic: string, value: string) => {
    this.published.push({ topic, value });
  });
  subscribeAsync = vi.fn(async () => undefined);
  endAsync = vi.fn(async () => undefined);
  command(topic: string, value: string, retain = false) {
    this.emit('message', topic, Buffer.from(value), { retain });
  }
  last(topic: string) {
    return this.published.filter((item) => item.topic === topic).at(-1)?.value;
  }
}
interface BridgeOptions {
  startupFails?: boolean;
  orphan?: boolean;
  supersede?: boolean;
  pollIntervalMs?: number;
  exposeEffects?: boolean;
  unknownZoneState?: boolean;
  /** Replaces fields of the configured fixture (its SKU also reaches the API). */
  device?: Partial<typeof fixture>;
  /** Capabilities the API advertises in addition to `metadata`'s. */
  capabilities?: PlatformDevice['capabilities'];
}
async function running(options: BridgeOptions = {}) {
  const client = new FakeClient();
  let owner = options.orphan ? 'orphan' : undefined;
  const localCalls: Array<{ path: string; input: unknown }> = [];
  const sku = options.device?.sku ?? fixture.sku;
  const info: PlatformDevice = {
    ...metadata,
    sku,
    capabilities: [...metadata.capabilities, ...(options.capabilities ?? [])],
  };
  const platform = {
    devices: vi.fn(async () => [info]),
    scenes: vi.fn(async () => [scene]),
    state: vi.fn(async () => {
      const feedback = state(sku);
      if (options.unknownZoneState) {
        for (const capability of feedback.capabilities) {
          if (capability.type === 'devices.capabilities.toggle')
            capability.state.value = '';
          if (capability.instance === 'powerSwitch') capability.state.value = 0;
        }
      }
      return feedback;
    }),
    control: vi.fn(async (_identity, _command, guard: () => void) => {
      guard();
    }),
  };
  if (options.startupFails)
    platform.devices.mockRejectedValueOnce(new Error('offline'));
  const fetchLocal: typeof fetch = async (url, init) => {
    const path = String(url);
    const body = init?.body
      ? (JSON.parse(String(init.body)) as { input: unknown })
      : undefined;
    localCalls.push({ path, input: body?.input });
    let response: unknown;
    if (new URL(path).pathname.endsWith('/state'))
      response = {
        lighting: {
          devices: {
            [fixture.target]: owner
              ? { externalControl: { id: options.supersede ? 'newer' : owner } }
              : {},
          },
        },
      };
    else if (path.endsWith('beginExternalControl')) {
      owner = 'mine';
      response = { accepted: true, controlId: owner };
    } else if (path.endsWith('endExternalControl'))
      response = { accepted: true };
    else throw new Error('Unexpected local route');
    return new Response(JSON.stringify(response));
  };
  const mqttConnect = vi.fn(() => client);
  let preset!: GoveePresetControls;
  const stop = await startGoveePlatformBridge(
    runtime,
    GoveePlatformConfigSchema.parse({
      ...config,
      devices: config.devices.map((device) => ({
        ...device,
        exposeEffects: options.exposeEffects ?? true,
        ...options.device,
      })),
    }),
    {
      connect: mqttConnect as unknown as typeof connect,
      platform,
      fetch: fetchLocal,
      environment: {
        GOVEE_KEY_B64: Buffer.from('test-api-secret').toString('base64url'),
      },
      pollIntervalMs: options.pollIntervalMs ?? 60000,
      followupDelayMs: 60000,
      ready: (controls) => {
        preset = controls;
      },
    },
  );
  client.emit('connect');
  await vi.waitFor(() =>
    expect(client.last('lugn/govee/platform/availability')).toBe('online'),
  );
  return { client, localCalls, platform, stop, mqttConnect, preset };
}
type Bridge = Awaited<ReturnType<typeof running>>;
/** Runs `body` against a started bridge and always stops it. */
async function withBridge(
  options: BridgeOptions & { quietErrors?: boolean },
  body: (f: Bridge) => Promise<void>,
) {
  const f = await running(options);
  const log = options.quietErrors
    ? vi.spyOn(console, 'error').mockImplementation(() => undefined)
    : undefined;
  try {
    await body(f);
  } finally {
    await f.stop();
    log?.mockRestore();
  }
}
const base = { requestId: 'r', target: fixture.target, controlId: 'g' };
const allowed = async () => undefined;

describe('cloud zone controls and discovery', () => {
  it('resets H600D using validated CCT/RGB only, without a scene or power write', async () => {
    await withBridge(
      {
        device: { sku: 'H600D', zones: undefined },
        capabilities: [
          colorSetting('colorTemperatureK', 2700, 6500),
          colorSetting('colorRgb', 0, 16777215),
        ],
      },
      async ({ preset, platform }) => {
        await vi.waitFor(() =>
          expect(preset.capabilities()[fixture.target]?.staticColor).toBe(true),
        );
        await preset.apply(
          { ...base, staticColor: { colorTemperature: 4000 } },
          allowed,
        );
        await preset.apply(
          { ...base, staticColor: { rgb: [1, 2, 3] } },
          allowed,
        );
        expect(platform.control.mock.calls.map((c) => c[1])).toEqual([
          {
            type: 'devices.capabilities.color_setting',
            instance: 'colorTemperatureK',
            value: 4000,
          },
          {
            type: 'devices.capabilities.color_setting',
            instance: 'colorRgb',
            value: 66051,
          },
        ]);
        await expect(
          preset.apply(
            { ...base, staticColor: { colorTemperature: 1000 } },
            allowed,
          ),
        ).rejects.toThrow();
        await expect(
          preset.apply(
            { ...base, staticColor: { colorTemperature: 4000 } },
            async () => {
              throw new Error('revoked');
            },
          ),
        ).rejects.toThrow('revoked');
        expect(platform.control).toHaveBeenCalledTimes(2);
      },
    );
  });
  it('sends opted-in ceiling white after its mask toggles, and never with an effect', async () => {
    await withBridge(
      {
        device: { staticColor: true },
        capabilities: [colorSetting('colorTemperatureK', 2700, 6500)],
      },
      async ({ preset, platform }) => {
        await vi.waitFor(() =>
          expect(preset.capabilities()[fixture.target]).toMatchObject({
            zones: true,
            staticColor: true,
          }),
        );
        await preset.apply(
          {
            ...base,
            staticColor: { colorTemperature: 3000 },
            zones: { main: false, ring: true },
            zoneOrder: 'disable-first',
          },
          allowed,
        );
        expect(platform.control.mock.calls.map((c) => c[1])).toEqual([
          toggleControl('mainLightToggle', 0),
          toggleControl('backgroundLightToggle', 1),
          {
            type: 'devices.capabilities.color_setting',
            instance: 'colorTemperatureK',
            value: 3000,
          },
        ]);
        await expect(
          preset.apply(
            {
              ...base,
              effect: 'Forest',
              staticColor: { colorTemperature: 3000 },
            },
            allowed,
          ),
        ).rejects.toThrow('static color');
        expect(platform.control).toHaveBeenCalledTimes(3);
      },
    );
  });
  it('offers no capabilities until the cloud metadata has loaded', async () => {
    await withBridge({ startupFails: true }, async ({ preset }) => {
      expect(preset.capabilities()).toEqual({});
    });
  });
  it('omits static white for a zoned fixture that did not opt in', async () => {
    await withBridge({}, async ({ preset }) => {
      expect(
        preset.capabilities()[fixture.target]?.staticColor,
      ).toBeUndefined();
    });
  });
  it('sends only the scene for a mode-only step after fresh confirmed ON', async () => {
    await withBridge({}, async ({ preset, platform, localCalls }) => {
      await preset.apply(
        { ...base, effect: 'Forest', modeOnly: true },
        allowed,
      );
      expect(platform.control.mock.calls.map((call) => call[1])).toEqual([
        catalogs.get('Forest')!.control,
      ]);
      expect(
        localCalls.some((call) => call.path.endsWith('beginExternalControl')),
      ).toBe(false);
    });
  });
  it.each([0, '', undefined])(
    'never activates a cloud rotation when fresh power is %s',
    async (value) => {
      await withBridge({}, async ({ preset, platform }) => {
        const fresh = state();
        fresh.capabilities.find(
          (c) => c.instance === 'powerSwitch',
        )!.state.value = value;
        platform.state.mockResolvedValueOnce(fresh);
        await expect(
          preset.apply(
            {
              ...base,
              effect: 'Forest',
              modeOnly: true,
              zones: { main: false, ring: true },
            },
            allowed,
          ),
        ).rejects.toThrow('confirmed power ON');
        expect(platform.control).not.toHaveBeenCalled();
      });
    },
  );
  it('rechecks ownership after the asynchronous fresh cloud power query', async () => {
    await withBridge({}, async ({ preset, platform }) => {
      let current = true;
      platform.state.mockImplementationOnce(async () => {
        current = false;
        return state();
      });
      await expect(
        preset.apply(
          { ...base, effect: 'Forest', modeOnly: true },
          async () => {
            if (!current) throw new Error('revoked');
          },
        ),
      ).rejects.toThrow('revoked');
      expect(platform.control).not.toHaveBeenCalled();
    });
  });
  it('keeps whole power ON at every step between nonempty zone masks', () => {
    const masks = [
      { main: true, ring: false },
      { main: false, ring: true },
      { main: true, ring: true },
    ];
    for (const before of masks) {
      for (const after of masks) {
        const actual = { ...before };
        const controls = platformZoneMaskControls(
          metadata,
          [main, ring],
          after,
        );
        for (const control of controls) {
          const key = control.instance === 'mainLightToggle' ? 'main' : 'ring';
          actual[key] = control.value === 1;
          // An intermediate fixture OFF would look like a human OFF to the
          // engine and correctly revoke this generation before its next write.
          expect(actual.main || actual.ring).toBe(true);
        }
        expect(actual).toEqual(after);
      }
    }
    expect(() =>
      platformZoneMaskControls(metadata, [main, ring], {
        main: false,
        ring: false,
      }),
    ).toThrow('whole power OFF');
    expect(() => platformZoneMaskControls(metadata, [main], masks[0]!)).toThrow(
      'Unsupported platform zone',
    );
  });
  it('disables the unwanted zone first only when asked, still ending at the mask', () => {
    for (const after of [
      { main: true, ring: false },
      { main: false, ring: true },
      { main: true, ring: true },
    ]) {
      const controls = platformZoneMaskControls(
        metadata,
        [main, ring],
        after,
        'disable-first',
      );
      const values = controls.map((control) => control.value);
      expect(values).toEqual([...values].sort());
      expect(
        Object.fromEntries(
          controls.map((control) => [
            control.instance === 'mainLightToggle' ? 'main' : 'ring',
            control.value === 1,
          ]),
        ),
      ).toEqual(after);
    }
  });
  it.each([
    {
      name: 'disable-only sends only OFF toggles',
      controls: () =>
        platformZoneMaskControls(
          metadata,
          [main, ring],
          { main: false, ring: true },
          'disable-only',
        ),
      expected: [toggleControl('mainLightToggle', 0)],
    },
    {
      name: 'disable-only sends nothing when nothing is to switch off',
      controls: () =>
        platformZoneMaskControls(
          metadata,
          [main, ring],
          { main: true, ring: true },
          'disable-only',
        ),
      expected: [],
    },
    {
      name: 'enable-only sends only ON toggles',
      controls: () =>
        platformZoneMaskControls(
          metadata,
          [main, ring],
          { main: false, ring: true },
          'enable-only',
        ),
      expected: [toggleControl('backgroundLightToggle', 1)],
    },
    {
      name: 'zone ON sends only its configured toggle',
      controls: () => platformZoneControls(metadata, main, { state: 'ON' }),
      expected: [toggleControl('mainLightToggle', 1)],
    },
    {
      name: 'zone OFF sends only its configured toggle',
      controls: () => platformZoneControls(metadata, ring, { state: 'OFF' }),
      expected: [toggleControl('backgroundLightToggle', 0)],
    },
  ])('$name', ({ controls, expected }) => {
    expect(controls()).toEqual(expected);
  });
  it('uses exactly configured segment indices for RGB and brightness', () => {
    const controls = platformZoneControls(metadata, ring, {
      brightness: 128,
      color: { r: 1, g: 2, b: 3 },
    });
    expect(controls.map((control) => control.value)).toEqual([
      { segment: ring.segments, brightness: 50 },
      { segment: ring.segments, rgb: 66051 },
    ]);
    expect(
      controls.every((control) => control.instance !== 'powerSwitch'),
    ).toBe(true);
  });
  it.each([
    {},
    { entity_id: 'light.other', state: 'ON' },
    { color_temp: 3000 },
    { brightness: 256 },
    { state: 'OFF', brightness: 30 },
    { effect: 'Forest' },
  ])('rejects malformed/unadvertised input before any write %j', (input) => {
    expect(() => platformZoneControls(metadata, main, input)).toThrow();
  });
  it('does not offer global color/brightness as fallback when segments are missing or unsupported', () => {
    const noSegments = {
      ...metadata,
      capabilities: metadata.capabilities.filter(
        (capability) => !capability.instance.startsWith('segmented'),
      ),
    };
    expect(platformZoneFeatures(noSegments, main)).toEqual({
      power: true,
      brightness: false,
      rgb: false,
    });
    expect(() =>
      platformZoneControls(noSegments, main, { state: 'ON', brightness: 20 }),
    ).toThrow();
    expect(
      platformZoneFeatures(metadata, { ...main, segments: [13] }).rgb,
    ).toBe(false);
    const discovery = platformZoneDiscovery(fixture, main, noSegments);
    expect(discovery.supported_color_modes).toEqual(['onoff']);
    expect(discovery).not.toHaveProperty('color_temp_kelvin');
    expect(discovery.default_entity_id).toBe('light.lugn_govee_ceiling_main');
    expect(discovery.optimistic).toBe(false);
  });
  it('powers fixture effects on even if a cached cloud state could still report ON', () => {
    const controls = platformEffectControls(metadata, catalogs.get('Forest')!);
    expect(controls.map((control) => control.instance)).toEqual([
      'powerSwitch',
      'lightScene',
    ]);
    expect(controls[1]).toEqual(catalogs.get('Forest')!.control);
  });
  it('requires actual zone power feedback and rejects offline historical state', () => {
    expect(platformZoneState(metadata, main, state())).toEqual({ state: 'ON' });
    const missing = state();
    missing.capabilities = missing.capabilities.filter(
      (capability) => capability.instance !== main.powerInstance,
    );
    expect(platformZoneState(metadata, main, missing)).toBeUndefined();
    missing.capabilities[0]!.state.value = false;
    expect(platformZoneState(metadata, ring, missing)).toBeUndefined();
  });
  it('distinguishes actual scene feedback, Lugn, orphan ownership and unknown feedback', () => {
    const selection = (
      feedback: PlatformState,
      owner?: string,
      mine?: string,
    ) => platformEffectSelection(metadata, feedback, catalogs, owner, mine);
    expect(selection(state())).toBe(PLATFORM_RESUME_LUGN);
    expect(selection(state(), 'mine', 'mine')).toBe('Forest');
    expect(selection(state(), 'orphan')).toBe(PLATFORM_EXTERNAL_UNKNOWN);
    const missing = state();
    missing.capabilities.pop();
    expect(selection(missing, 'mine', 'mine')).toBe(PLATFORM_EXTERNAL_UNKNOWN);
    expect(platformSelectDiscovery(fixture, catalogs).device.name).toBe(
      'Taklampa',
    );
  });
  it('strictly resolves env references and rejects duplicate or overlapping mappings', () => {
    expect(
      resolvePlatformKey('KEY_B64', {
        KEY_B64: Buffer.from('secret').toString('base64url'),
      }),
    ).toBe('secret');
    expect(() =>
      resolvePlatformKey('KEY_B64', { KEY_B64: 'c2VjcmV0=' }),
    ).toThrow();
    expect(() => resolvePlatformKey('KEY', { KEY: 'secret\n' })).toThrow();
    expect(() =>
      GoveePlatformConfigSchema.parse({
        ...config,
        devices: [fixture, fixture],
      }),
    ).toThrow();
    expect(() =>
      GoveePlatformConfigSchema.parse({
        ...config,
        devices: [{ ...fixture, zones: [main, { ...ring, segments: [12] }] }],
      }),
    ).toThrow();
  });
});
describe('cloud ownership and MQTT session guards', () => {
  it('rechecks Lugn ownership before EACH mutation and stops after supersession', async () => {
    const control = port();
    vi.mocked(control.owns)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const controls = platformZoneControls(metadata, main, {
      state: 'ON',
      brightness: 100,
    });
    await expect(
      applyPlatformControls(fixture.target, controls, control),
    ).rejects.toThrow('superseded');
    expect(control.send).toHaveBeenCalledTimes(1);
    expect(control.end).toHaveBeenCalledWith(fixture.target, 'mine');
  });
  it('does not mutate or clean up after the MQTT session expires during ownership read', async () => {
    const control = port();
    let active = true;
    control.assertSession = () => {
      if (!active) throw new Error('expired');
    };
    control.owns = async () => {
      active = false;
      return true;
    };
    await expect(
      applyPlatformControls(
        fixture.target,
        platformZoneControls(metadata, main, { state: 'ON' }),
        control,
      ),
    ).rejects.toThrow('expired');
    expect(control.send).not.toHaveBeenCalled();
    expect(control.end).not.toHaveBeenCalled();
  });
  it('routes zone ON without global power and acquires a non-activating lease', async () => {
    await withBridge({}, async ({ client, platform, localCalls }) => {
      client.command('lugn/govee/platform/ceiling/main/set', '{"state":"ON"}');
      await vi.waitFor(() => expect(platform.control).toHaveBeenCalledOnce());
      expect(platform.control.mock.calls[0]?.[1]).toEqual(
        toggleControl('mainLightToggle', 1),
      );
      expect(
        localCalls.find((call) => call.path.endsWith('beginExternalControl'))
          ?.input,
      ).toEqual({ target: fixture.target, activate: false });
      expect(localCalls.at(-1)?.path).toContain('/state');
    });
  });
  it('never publishes the requested scene as confirmed feedback', async () => {
    await withBridge({}, async ({ client, platform }) => {
      client.command('lugn/govee/platform/ceiling/set', 'Ocean');
      await vi.waitFor(() => expect(platform.control).toHaveBeenCalledTimes(2));
      expect(
        platform.control.mock.calls.map((call) => call[1].instance),
      ).toEqual(['powerSwitch', 'lightScene']);
      await vi.waitFor(() =>
        expect(client.last('lugn/govee/platform/ceiling/state')).toBe('Forest'),
      );
      expect(
        client.published.some(
          (item) =>
            item.topic.endsWith('/ceiling/state') && item.value === 'Ocean',
        ),
      ).toBe(false);
      expect(
        JSON.parse(client.last('lugn/govee/platform/ceiling/result')!),
      ).toHaveProperty('last_result', 'cloud_accepted');
    });
  });
  it('ignores retained/invalid commands and stops superseded leases before cloud writes', async () => {
    await withBridge(
      { supersede: true, quietErrors: true },
      async ({ client, platform, localCalls }) => {
        client.command('lugn/govee/platform/ceiling/set', 'Ocean', true);
        client.command(
          'lugn/govee/platform/ceiling/main/set',
          '{"color_temp":3000}',
        );
        expect(platform.control).not.toHaveBeenCalled();
        client.command('lugn/govee/platform/ceiling/set', 'Forest');
        await vi.waitFor(() =>
          expect(
            localCalls.some((call) => call.path.endsWith('endExternalControl')),
          ).toBe(true),
        );
        expect(platform.control).not.toHaveBeenCalled();
        expect(
          localCalls.find((call) => call.path.endsWith('endExternalControl'))
            ?.input,
        ).toEqual({ target: fixture.target, expectedControlId: 'mine' });
      },
    );
  });
  it('starts through a transient cloud outage and retries without restarting local controls', async () => {
    await withBridge(
      { startupFails: true, pollIntervalMs: 30 },
      async ({ client, platform, mqttConnect }) => {
        expect(
          client.published.some(
            (item) =>
              item.topic === 'lugn/govee/platform/ceiling/availability' &&
              item.value === 'offline',
          ),
        ).toBe(true);
        await vi.waitFor(() =>
          expect(client.last('lugn/govee/platform/ceiling/availability')).toBe(
            'online',
          ),
        );
        expect(platform.devices).toHaveBeenCalledTimes(2);
        expect(mqttConnect).toHaveBeenCalledWith(
          runtime.mqtt!.url,
          expect.objectContaining({
            clientId: 'lugn-govee-platform',
            clean: true,
            queueQoSZero: false,
            resubscribe: false,
          }),
        );
      },
    );
  });
  it('can complement LAN effects with zones only and group by physical device identity', async () => {
    await withBridge({ exposeEffects: false }, async ({ client, platform }) => {
      expect(platform.scenes).not.toHaveBeenCalled();
      expect(
        client.published.some((item) => item.topic.includes('/select/')),
      ).toBe(false);
      expect(client.subscribeAsync).toHaveBeenCalledWith(
        [
          'lugn/govee/platform/ceiling/main/set',
          'lugn/govee/platform/ceiling/main/power/set',
          'lugn/govee/platform/ceiling/ring/set',
          'lugn/govee/platform/ceiling/ring/power/set',
        ],
        expect.anything(),
      );
      client.command('lugn/govee/platform/ceiling/set', 'Ocean');
      expect(platform.control).not.toHaveBeenCalled();
      client.command('lugn/govee/platform/ceiling/ring/set', '{"state":"OFF"}');
      await vi.waitFor(() => expect(platform.control).toHaveBeenCalledOnce());
      const discovery = JSON.parse(
        client.last(
          'homeassistant/light/lugn_govee_platform_ceiling_ring/config',
        )!,
      );
      expect(discovery.device.identifiers).toEqual([
        'lugn_govee_aabbccddeeff0011',
      ]);
    });
  });
  it('drops queued commands across disconnect/reconnect without replay', async () => {
    await withBridge(
      { quietErrors: true },
      async ({ client, platform, localCalls }) => {
        client.command(
          'lugn/govee/platform/ceiling/main/set',
          '{"state":"ON"}',
        );
        client.command('lugn/govee/platform/ceiling/set', 'Ocean');
        client.connected = false;
        client.emit('close');
        client.connected = true;
        client.emit('connect');
        await new Promise((resolve) => setImmediate(resolve));
        expect(platform.control).not.toHaveBeenCalled();
        expect(
          localCalls.some((call) => call.path.endsWith('beginExternalControl')),
        ).toBe(false);
      },
    );
  });
  it('keeps zone buttons usable when the official API returns empty zone power values', async () => {
    await withBridge(
      { exposeEffects: false, unknownZoneState: true },
      async ({ client, platform }) => {
        expect(
          client.last('lugn/govee/platform/ceiling/main/availability'),
        ).toBe('offline');
        expect(
          client.last('lugn/govee/platform/ceiling/main/command_availability'),
        ).toBe('online');
        const button = JSON.parse(
          client.last(
            'homeassistant/button/lugn_govee_platform_ceiling_main_on/config',
          )!,
        );
        expect(button.default_entity_id).toBe(
          'button.lugn_govee_ceiling_main_on',
        );
        expect(button.name).toBe('Huvudljus · Slå på');
        expect(button.payload_press).toBe('ON');
        client.command(button.command_topic, button.payload_press);
        await vi.waitFor(() => expect(platform.control).toHaveBeenCalledOnce());
        client.command('lugn/govee/platform/ceiling/ring/power/set', 'OFF');
        await vi.waitFor(() =>
          expect(platform.control).toHaveBeenCalledTimes(2),
        );
        expect(platform.control.mock.calls.map((call) => call[1])).toEqual([
          toggleControl('mainLightToggle', 1),
          toggleControl('backgroundLightToggle', 0),
        ]);
        expect(
          client.published.some(
            (item) =>
              item.topic === 'lugn/govee/platform/ceiling/main/state' &&
              item.value.includes('ON'),
          ),
        ).toBe(false);
      },
    );
  });
  it('ignores invalid or retained button payloads without acquiring a lease', async () => {
    await withBridge(
      { exposeEffects: false, unknownZoneState: true },
      async ({ client, platform, localCalls }) => {
        const topic = 'lugn/govee/platform/ceiling/main/power/set';
        client.command(topic, 'ON', true);
        client.command(topic, '{"state":"ON"}');
        client.command(topic, 'toggle');
        await new Promise((resolve) => setImmediate(resolve));
        expect(platform.control).not.toHaveBeenCalled();
        expect(
          localCalls.some((call) => call.path.endsWith('beginExternalControl')),
        ).toBe(false);
      },
    );
  });
});
