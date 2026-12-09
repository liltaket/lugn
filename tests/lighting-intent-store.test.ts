import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineOptions } from '../src/application/lugn-engine.js';
import { LightingIntentStore } from '../src/runtime/lighting-intent-store.js';
import { NOON, presenceChanged, simulatedRoom } from './support/lighting.js';

const scene = {
  id: 'scene.everyday',
  name: 'Everyday',
  lighting: {
    'lighting.entry': { power: true, brightness: 60 },
  },
};
const scenes = [scene];
const deviceIds = ['lighting.entry'];
const user = { type: 'user' as const, id: 'tester' };
const directories: string[] = [];
/** An engine over the single entry lamp. */
const room = (at: number, options: Omit<EngineOptions, 'adapter'> = {}) =>
  simulatedRoom({ deviceIds, scenes, ...options }, at);
/** Persisted Everyday intent for the entry lamp. */
const savedIntent = (
  continuityExpiresAt: number,
  device: {
    baselineDesired: { power: boolean; brightness?: number };
    effectiveDesired: { power: boolean; brightness?: number };
    ownership: Record<string, unknown>;
  } = {
    baselineDesired: { power: true },
    effectiveDesired: { power: true },
    ownership: { power: { kind: 'scene' as const, revision: 1 } },
  },
) =>
  ({
    currentScene: scene.id,
    sceneRevision: 1,
    continuityExpiresAt,
    devices: { 'lighting.entry': device },
  }) as NonNullable<EngineOptions['restoredLightingIntent']>;

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('lighting intent persistence', () => {
  it('restores scene and manual property ownership without replaying startup observations or commands', async () => {
    const directory = await temporaryDirectory();
    const filePath = join(directory, 'lighting-intent.json');
    const startingAt = NOON;
    const { adapter: initialAdapter, engine: initialEngine } = room(
      startingAt,
      { continuityMs: 20_000 },
    );
    const initialStore = createStore(filePath, { debounceMs: 60_000 });
    await initialStore.load();
    initialStore.start(initialEngine);

    await initialEngine.activateScene(scene.id, user);
    initialAdapter.externalChange('lighting.entry', { brightness: 47 });
    await initialEngine.handlePresence(presenceChanged('confirmed_empty'));
    await initialStore.stop();
    initialEngine.dispose();

    const stored = JSON.parse(await readFile(filePath, 'utf8')) as {
      version: number;
      snapshot: Record<string, unknown>;
    };
    expect(stored.version).toBe(1);
    expect(Object.keys(stored.snapshot).sort()).toEqual([
      'appliedScene',
      'continuityExpiresAt',
      'currentScene',
      'devices',
      'sceneRevision',
    ]);
    expect(stored.snapshot['appliedScene']).toEqual(scene);
    expect(stored.snapshot['currentScene']).toBe(scene.id);
    expect(stored.snapshot['continuityExpiresAt']).toBe(startingAt + 20_000);
    const fileMode = (await stat(filePath)).mode & 0o777;
    expect(fileMode).toBe(0o600);

    const restoreStore = createStore(filePath, { onWarning: vi.fn() });
    const restored = await restoreStore.load();
    expect(restored).toBeDefined();
    const { adapter: restartedAdapter, engine: restartedEngine } = room(
      startingAt + 1_000,
      {
        defaultSceneId: scene.id,
        ...(restored === undefined ? {} : { restoredLightingIntent: restored }),
      },
    );
    const restartedStore = createStore(filePath, { debounceMs: 60_000 });
    await restartedStore.load();
    restartedStore.start(restartedEngine);

    restartedAdapter.externalChange('lighting.entry', {
      power: false,
      brightness: 10,
    });
    await restartedEngine.handlePresence(presenceChanged('unknown'));
    expect(restartedAdapter.dispatched).toEqual([]);
    expect(
      restartedEngine.state.lighting.devices['lighting.entry']
        ?.effectiveDesired,
    ).toEqual({ power: true, brightness: 47 });

    await restartedEngine.handlePresence(presenceChanged('occupied'));
    expect(restartedAdapter.dispatched).toHaveLength(1);
    expect(restartedAdapter.dispatched[0]).toMatchObject({
      target: 'lighting.entry',
      values: { power: true, brightness: 47 },
    });
    expect(
      restartedEngine.state.lighting.devices['lighting.entry']?.ownership
        .brightness?.kind,
    ).toBe('override');
    await restartedStore.stop();
    const persistedAgain = await createStore(filePath).load();
    expect(persistedAgain?.currentScene).toBe(scene.id);
    restartedEngine.dispose();
  });

  it('keeps a restored absolute expiry and does not renew it on the sensor startup empty heartbeat', async () => {
    const { clock, adapter, engine } = room(2_000, {
      restoredLightingIntent: savedIntent(5_000, {
        baselineDesired: { power: true, brightness: 60 },
        effectiveDesired: { power: true, brightness: 47 },
        ownership: {
          power: { kind: 'scene', revision: 1 },
          brightness: {
            kind: 'override',
            actor: user,
            reason: 'manual brightness',
            createdAt: 1_500,
          },
        },
      }),
      continuityMs: 10_000,
    });

    await engine.handlePresence(presenceChanged('unknown'));
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    expect(engine.state.presence.continuityExpiresAt).toBe(5_000);
    expect(adapter.observed.get('lighting.entry')?.power).toBe(false);

    clock.advanceBy(3_000);
    expect(engine.state.presence.continuityExpiresAt).toBeNull();
    expect(engine.state.lighting.currentScene).toBe(scene.id);
    engine.dispose();
  });

  it('does not recreate already-expired continuity from the first empty heartbeat', async () => {
    const { adapter, engine } = room(5_000, {
      continuityMs: 10_000,
      restoredLightingIntent: savedIntent(5_000),
    });

    expect(engine.state.lighting.currentScene).toBe(scene.id);
    expect(
      engine.state.lighting.devices['lighting.entry']?.effectiveDesired,
    ).toEqual({ power: true });
    await engine.handlePresence(presenceChanged('confirmed_empty'));
    expect(engine.state.presence.continuityExpiresAt).toBeNull();
    expect(adapter.observed.get('lighting.entry')?.power).toBe(false);
    engine.dispose();
  });

  it('keeps the remembered lighting across repeated restarts after expiry', async () => {
    const directory = await temporaryDirectory();
    const filePath = join(directory, 'lighting-intent.json');
    const daytime = NOON;
    const { engine: firstEngine } = room(daytime + 1, {
      defaultSceneId: scene.id,
      restoredLightingIntent: savedIntent(daytime),
    });
    const firstStore = createStore(filePath, { debounceMs: 60_000 });
    await firstStore.load();
    firstStore.start(firstEngine);
    await firstEngine.handlePresence(presenceChanged('unknown'));
    await firstStore.stop();
    firstEngine.dispose();

    const firstRestore = await createStore(filePath).load();
    expect(firstRestore?.currentScene).toBe(scene.id);
    if (!firstRestore) throw new Error('First restored intent is missing');

    const { adapter: secondAdapter, engine: secondEngine } = room(daytime + 2, {
      defaultSceneId: scene.id,
      restoredLightingIntent: firstRestore,
    });
    const secondStore = createStore(filePath, { debounceMs: 60_000 });
    await secondStore.load();
    secondStore.start(secondEngine);
    secondAdapter.externalChange('lighting.entry', { power: false });
    expect(secondAdapter.dispatched).toEqual([]);
    await secondStore.stop();
    secondEngine.dispose();

    const secondRestore = await createStore(filePath).load();
    expect(secondRestore?.currentScene).toBe(scene.id);
    if (!secondRestore) throw new Error('Second restored intent is missing');

    const { adapter: thirdAdapter, engine: thirdEngine } = room(daytime + 3, {
      defaultSceneId: scene.id,
      restoredLightingIntent: secondRestore,
    });
    await thirdEngine.handlePresence(presenceChanged('occupied'));
    expect(thirdAdapter.dispatched).toMatchObject([
      { target: 'lighting.entry', values: { power: true } },
    ]);
    thirdEngine.dispose();
  });

  it('ignores corrupt, unsupported, and topology-mismatched state', async () => {
    const directory = await temporaryDirectory();
    const filePath = join(directory, 'lighting-intent.json');
    const warn = vi.fn();
    const store = createStore(filePath, { onWarning: warn });
    await writeFile(filePath, '{');
    await expect(store.load()).resolves.toBeUndefined();

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        snapshot: {
          currentScene: scene.id,
          sceneRevision: 1,
          continuityExpiresAt: null,
          presence: 'occupied',
          devices: {
            'lighting.entry': {
              observed: { power: true },
              baselineDesired: { power: true },
              effectiveDesired: { power: true },
              ownership: {},
              availability: 'available',
            },
          },
          commands: [],
        },
      }),
    );
    await expect(store.load()).resolves.toBeUndefined();

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        snapshot: {
          currentScene: scene.id,
          sceneRevision: 1,
          continuityExpiresAt: null,
          devices: {
            'lighting.missing': {
              baselineDesired: { power: true },
              effectiveDesired: { power: true },
              ownership: {},
            },
          },
        },
      }),
    );
    await expect(store.load()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

describe('saving unchanged intent', () => {
  async function started() {
    const directory = await temporaryDirectory();
    const filePath = join(directory, 'lighting-intent.json');
    const { engine } = room(NOON);
    let listener: (update: { domains: string[] }) => void = () => undefined;
    const store = createStore(filePath, { debounceMs: 60_000 });
    await store.load();
    store.start({
      stream: {
        subscribe: (next) => {
          listener = next as typeof listener;
          return () => undefined;
        },
      },
      getLightingIntentSnapshot: () => engine.getLightingIntentSnapshot(),
    });
    const publish = async () => {
      listener({ domains: ['music'] });
      await store.flush();
    };
    return { engine, filePath, publish, store };
  }

  it('leaves the file alone', async () => {
    const { engine, filePath, publish, store } = await started();
    await publish();
    const first = await stat(filePath);
    await publish();
    await publish();
    const later = await stat(filePath);
    // A rewrite replaces the file, so the same one means none happened.
    expect([later.ino, later.mtimeMs]).toEqual([first.ino, first.mtimeMs]);

    await engine.activateScene(scene.id, user);
    await publish();
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toMatchObject({
      snapshot: { currentScene: scene.id },
    });
    await store.stop();
    engine.dispose();
  });

  it('restores a file that was removed or edited meanwhile', async () => {
    const { engine, filePath, publish, store } = await started();
    await publish();
    const saved = await readFile(filePath, 'utf8');

    await rm(filePath);
    await publish();
    await expect(readFile(filePath, 'utf8')).resolves.toBe(saved);

    await writeFile(filePath, '{}\n');
    await publish();
    await expect(readFile(filePath, 'utf8')).resolves.toBe(saved);
    await store.stop();
    engine.dispose();
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'lugn-intent-'));
  directories.push(directory);
  return directory;
}

function createStore(
  filePath: string,
  options: {
    debounceMs?: number;
    onWarning?: (message: string) => void;
  } = {},
): LightingIntentStore {
  return new LightingIntentStore({
    filePath,
    expectedDeviceIds: deviceIds,
    knownSceneIds: scenes.map(({ id }) => id),
    ...(options.debounceMs === undefined
      ? {}
      : { debounceMs: options.debounceMs }),
    ...(options.onWarning === undefined
      ? {}
      : { onWarning: options.onWarning }),
  });
}
