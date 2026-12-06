import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRuntimeConfig } from '../src/runtime/config.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const base = {
  homeAssistant: {
    baseUrl: 'http://ha.local',
    tokenEnv: 'HA_TOKEN',
    entities: { 'lighting.ceiling': 'light.ceiling' },
  },
  mqtt: {
    url: 'mqtt://broker.test:1883',
    computers: [{ deviceId: 'desktop' }, { deviceId: 'laptop' }],
  },
  scenes: [],
};

const placed = {
  desktop: { kind: 'desktop', mobility: 'fixed', placement: 'room' },
  laptop: { kind: 'laptop', mobility: 'portable', placement: 'elsewhere' },
};
const dynamicLighting = { targets: { 'lighting.ceiling': 'accent' } };

function load(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), 'lugn-context-fusion-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify(config), 'utf8');
  return loadRuntimeConfig(path, { HA_TOKEN: 'test-token' });
}

function failure(config: unknown): string {
  try {
    load(config);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the configuration to be rejected');
}

describe('contextFusion configuration', () => {
  it('is absent by default, so nothing changes without it', () => {
    expect(load(base).contextFusion).toBeUndefined();
  });

  it('accepts the documented desktop and MacBook example', () => {
    const config = load({
      ...base,
      contextFusion: {
        mode: 'shadow',
        devices: {
          desktop: { kind: 'desktop', mobility: 'fixed', placement: 'room' },
          laptop: {
            kind: 'laptop',
            mobility: 'portable',
            placement: 'room',
            dockedMeans: true,
          },
        },
      },
    });
    expect(config.contextFusion).toMatchObject({
      mode: 'shadow',
      devices: {
        desktop: { mobility: 'fixed', dockedMeans: false },
        laptop: { mobility: 'portable', dockedMeans: true },
      },
      params: { arriveDwellMs: 3000, leaveDwellMs: 60000 },
    });
  });

  it('defaults the mode to off', () => {
    expect(load({ ...base, contextFusion: {} }).contextFusion?.mode).toBe(
      'off',
    );
  });

  it('rejects a device that is not a configured computer', () => {
    expect(
      failure({
        ...base,
        contextFusion: {
          mode: 'shadow',
          devices: {
            tablet: { kind: 'other', mobility: 'portable' },
          },
        },
      }),
    ).toContain(
      'Context fusion device tablet must be configured in mqtt.computers',
    );
    expect(
      failure({
        ...base,
        mqtt: undefined,
        contextFusion: {
          devices: { desktop: { kind: 'desktop', mobility: 'fixed' } },
        },
      }),
    ).toContain('mqtt.computers');
  });

  it('rejects unknown keys, kinds and out-of-range tuning', () => {
    for (const contextFusion of [
      { mode: 'turbo' },
      { unknown: true },
      { devices: { desktop: { kind: 'toaster', mobility: 'fixed' } } },
      {
        devices: {
          desktop: { kind: 'desktop', mobility: 'fixed', dockedMeans: true },
        },
      },
      { params: { arriveDwellMs: 1 } },
      { params: { primary: { switchDwellMs: 5 } } },
    ])
      expect(failure({ ...base, contextFusion })).toContain(
        'Invalid configuration',
      );
  });

  it('keeps dynamicLighting.computerDeviceId valid and independent', () => {
    const config = load({
      ...base,
      homeAssistant: {
        ...base.homeAssistant,
      },
      dynamicLighting: {
        targets: { 'lighting.ceiling': 'accent' },
        computerDeviceId: 'laptop',
      },
      contextFusion: { mode: 'active', devices: placed },
    });
    expect(config.dynamicLighting?.computerDeviceId).toBe('laptop');
    expect(config.contextFusion?.mode).toBe('active');
    // Still validated against mqtt.computers when fusion is off.
    expect(
      failure({
        ...base,
        dynamicLighting: {
          targets: { 'lighting.ceiling': 'accent' },
          computerDeviceId: 'nowhere',
        },
        contextFusion: { mode: 'off' },
      }),
    ).toContain('Dynamic lighting computer must be configured');
  });

  it('refuses active mode without a placed profile for every computer', () => {
    // No profiles at all: an unprofiled computer could never become primary.
    expect(
      failure({ ...base, dynamicLighting, contextFusion: { mode: 'active' } }),
    ).toContain(
      'contextFusion.devices.desktop: Context fusion mode active needs a profile with a placement',
    );
    // A profile that leaves the placement unknown is no better.
    const message = failure({
      ...base,
      dynamicLighting,
      contextFusion: {
        mode: 'active',
        devices: {
          ...placed,
          laptop: { kind: 'laptop', mobility: 'portable' },
        },
      },
    });
    expect(message).toContain('contextFusion.devices.laptop');
    expect(message).not.toContain('contextFusion.devices.desktop');
    // Shadow mode only publishes context, so it needs neither.
    expect(
      load({ ...base, contextFusion: { mode: 'shadow' } }).contextFusion?.mode,
    ).toBe('shadow');
  });

  it('refuses active mode without dynamicLighting, since it has no other consumer', () => {
    expect(
      failure({ ...base, contextFusion: { mode: 'active', devices: placed } }),
    ).toContain('needs dynamicLighting to be configured');
    expect(
      load({
        ...base,
        dynamicLighting,
        contextFusion: { mode: 'active', devices: placed },
      }).contextFusion?.mode,
    ).toBe('active');
  });
});
