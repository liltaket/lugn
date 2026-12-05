import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CapabilityRegistry } from '../src/application/capabilities.js';
import { HubSettingsService } from '../src/application/hub-settings.js';
import { LugnEngine } from '../src/application/lugn-engine.js';
import { PresenceSources } from '../src/application/presence-sources.js';
import { FakeClock } from '../src/core/clock.js';
import {
  defaultHubSettings,
  type HubSettings,
} from '../src/core/hub-settings.js';
import { defaultPresenceFeedbackSettings } from '../src/core/presence-feedback.js';
import { LugnDisplayServer } from '../src/runtime/display-server.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function service(radar: boolean, onOwnChange?: (s: HubSettings) => void) {
  let presence = structuredClone(defaultPresenceFeedbackSettings);
  return new HubSettingsService({
    rules: [],
    save: async (value) => value,
    presence: {
      getSettings: () => structuredClone(presence),
      updateSettings: async (value) => (presence = value),
    },
    radar,
    ...(onOwnChange ? { onOwnChange } : {}),
  });
}

describe('Radar settings on a Hub', () => {
  it('offers the sensor choice, cooldown and bubble only with a radar', () => {
    const ids = (s: HubSettingsService) => s.list().map((item) => item.id);
    expect(ids(service(false))).not.toContain('presenceSource');
    expect(ids(service(false))).not.toContain('radarCooldown');
    expect(ids(service(true))).toEqual(
      expect.arrayContaining([
        'presenceSource',
        'radarCooldown',
        'radarBubble',
      ]),
    );
  });

  it('starts with the doorway sensor and a 30 second cooldown', () => {
    const items = service(true).list();
    expect(items.find((i) => i.id === 'presenceSource')).toMatchObject({
      value: 0,
      choices: [
        { value: 0, label: 'STL27' },
        { value: 1, label: 'Radar' },
      ],
    });
    expect(items.find((i) => i.id === 'radarCooldown')).toMatchObject({
      value: 30,
    });
    expect(defaultHubSettings.radarBubble).toBe(true);
  });

  it('saves the choice, tells the presence logic, and refuses other values', async () => {
    const heard: HubSettings[] = [];
    const s = service(true, (settings) => heard.push(settings));
    await s.set('presenceSource', 1);
    await s.set('radarCooldown', 60);
    await s.set('radarBubble', false);
    expect(heard.at(-1)).toMatchObject({
      presenceSource: 'shelly',
      radarCooldown: 60,
      radarBubble: false,
    });
    await expect(s.set('presenceSource', 2)).rejects.toThrow();
    await expect(s.set('radarCooldown', 7)).rejects.toThrow();
  });
});

describe('Radar in the display payload', () => {
  async function freePort(): Promise<number> {
    const finder = createServer();
    await new Promise<void>((resolve) =>
      finder.listen(0, '127.0.0.1', resolve),
    );
    const address = finder.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    await new Promise<void>((resolve) => finder.close(() => resolve()));
    return address.port;
  }

  async function payload(sources?: PresenceSources) {
    const clock = new FakeClock(1_000_000);
    const engine = new LugnEngine(clock);
    cleanups.push(async () => engine.dispose());
    const port = await freePort();
    const token = 'b'.repeat(32);
    const server = new LugnDisplayServer({
      host: '127.0.0.1',
      port,
      hubs: [{ id: 'bed', role: 'bed', token, castHost: '127.0.0.1' }],
      capabilities: new CapabilityRegistry(engine),
      scenes: [...engine.scenes.values()],
      stateProvider: () => engine.state,
      presenceCountCorrectionAvailable: true,
      ...(sources ? { presenceSources: sources } : {}),
    });
    await server.start();
    cleanups.push(() => server.stop());
    return (
      await fetch(`http://127.0.0.1:${port}/k/${token}/display-api/state`)
    ).json() as Promise<{
      presenceSources?: { selected: string; stl27: { state: string } };
      presenceCountCorrectionAvailable: boolean;
    }>;
  }

  const makeSources = () => {
    const clock = new FakeClock(1_000);
    return new PresenceSources({
      clock,
      forward: () => undefined,
      record: () => undefined,
      radarConfigured: true,
    });
  };

  it('adds nothing without a radar', async () => {
    const body = await payload();
    expect('presenceSources' in body).toBe(false);
    expect(body.presenceCountCorrectionAvailable).toBe(true);
  });

  it('shows both sensors, and drops the count correction while the radar leads', async () => {
    const sources = makeSources();
    sources.acceptStl27({
      type: 'presence.changed',
      presence: 'occupied',
      personCount: 2,
    });
    const doorway = await payload(sources);
    expect(doorway.presenceSources).toMatchObject({
      selected: 'stl27',
      stl27: { state: 'occupied', count: 2 },
      shelly: { state: 'unknown' },
    });
    expect(doorway.presenceCountCorrectionAvailable).toBe(true);

    sources.configure({
      source: 'shelly',
      cooldownSeconds: 30,
      showRadar: true,
    });
    const radar = await payload(sources);
    expect(radar.presenceSources?.selected).toBe('shelly');
    expect(radar.presenceCountCorrectionAvailable).toBe(false);
  });
});
