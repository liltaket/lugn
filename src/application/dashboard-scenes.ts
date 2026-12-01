import {
  SceneSchema,
  type LightingIntentSnapshot,
  type LightingScene,
} from '../core/schemas.js';

const ROOM_CCT_MIN_KELVIN = 2700;
const ROOM_CCT_MAX_KELVIN = 6500;

/** Room-wide presets that remain valid for any set of configured light targets. */
export function withRoomPresets(
  scenes: readonly LightingScene[],
  targets: readonly string[],
): LightingScene[] {
  const validatedScenes = scenes.map((scene) => SceneSchema.parse(scene));
  if (targets.length === 0) return normalizeRoomScenes(validatedScenes);

  const ceilingTarget = findCeilingTarget(targets);

  const presets: LightingScene[] = [
    {
      id: 'scene.all_off',
      name: 'Helt släckt',
      lighting: valuesFor(targets, { power: false }),
    },
    {
      id: 'scene.everyday_light',
      name: 'Vardagsljus',
      lighting: accentLighting(targets, ceilingTarget, 55, 2700),
    },
    {
      id: 'scene.soft_light',
      name: 'Mysljus',
      lighting: accentLighting(targets, ceilingTarget, 12, 2200),
    },
    {
      id: 'scene.focus_light',
      name: 'Fokus',
      lighting: focusLighting(targets),
    },
    {
      id: 'scene.movie_light',
      name: 'Filmkväll',
      lighting: movieLighting(targets, ceilingTarget),
    },
    // The lamps below are only the fallback look. While there is something to
    // follow, the dynamic controller drives the lamps its roles name.
    {
      id: 'scene.music',
      name: 'Musik',
      lighting: accentLighting(targets, ceilingTarget, 35, 2400),
      dynamic: 'music',
    },
    {
      id: 'scene.dynamic',
      name: 'Dynamisk',
      lighting: accentLighting(targets, ceilingTarget, 40, 2700),
      dynamic: 'adaptive',
    },
  ];

  const presetIds = new Set([
    'scene.everyday',
    ...presets.map((scene) => scene.id),
  ]);
  return normalizeRoomScenes([
    ...validatedScenes.filter((scene) => !presetIds.has(scene.id)),
    ...presets.map((scene) => SceneSchema.parse(scene)),
  ]);
}

/**
 * Vardagsljus never lights the ceiling lamp, whatever was saved for it. A
 * zoned ceiling lamp cannot be trusted to come on with its main light off, so
 * the only way to keep the main light dark is to leave the whole lamp off.
 */
export function keepEverydayCeilingOff(
  scene: LightingScene,
  targets: readonly string[],
): LightingScene {
  const ceiling = findCeilingTarget(targets);
  if (scene.id !== 'scene.everyday_light' || ceiling === undefined)
    return scene;
  const kelvin = scene.lighting[ceiling]?.colorTemperature;
  const govee = Object.fromEntries(
    Object.entries(scene.govee ?? {}).filter(([target]) => target !== ceiling),
  );
  return SceneSchema.parse({
    ...scene,
    lighting: {
      ...scene.lighting,
      [ceiling]: {
        power: false,
        brightness: 0,
        ...(kelvin === undefined ? {} : { colorTemperature: kelvin }),
      },
    },
    govee: Object.keys(govee).length === 0 ? undefined : govee,
  });
}

/** Correct the saved baseline before a previous Vardagsljus can be resumed. */
export function keepRestoredEverydayCeilingOff(
  intent: LightingIntentSnapshot,
): void {
  if (
    intent.currentScene !== 'scene.everyday_light' ||
    intent.sceneRevision === 0
  )
    return;
  const ceiling = findCeilingTarget(Object.keys(intent.devices));
  if (ceiling === undefined) return;
  if (intent.appliedScene)
    intent.appliedScene = keepEverydayCeilingOff(intent.appliedScene, [
      ceiling,
    ]);
  const device = intent.devices[ceiling]!;
  device.baselineDesired.power = false;
  device.baselineDesired.brightness = 0;
  if (device.ownership.power?.kind === 'override') return;
  device.effectiveDesired.power = false;
  device.govee = null;
  if (device.ownership.brightness?.kind !== 'override')
    device.effectiveDesired.brightness = 0;
}

/**
 * Completes legacy white intent without replacing per-lamp Kelvin, and lifts WLED.
 */
function normalizeRoomScenes(
  scenes: readonly LightingScene[],
): LightingScene[] {
  return scenes.map((scene) => {
    if (scene.id === 'scene.all_off') return scene;
    const synchronized = synchronizeSceneColorTemperature(scene);
    const lighting = Object.fromEntries(
      Object.entries(synchronized.lighting).map(([target, values]) => {
        const next = { ...values };
        if (values.power !== false && target.toLowerCase().includes('wled'))
          next.brightness = Math.min(100, (values.brightness ?? 12) + 6);
        return [target, next];
      }),
    );
    return SceneSchema.parse({ ...scene, lighting });
  });
}

/** Completes white intent, including off lamps, without changing RGB or brightness. */
export function synchronizeSceneColorTemperature(
  scene: LightingScene,
  fallbackKelvin?: number,
): LightingScene {
  const cct = mostCommonSceneColorTemperature(scene) ?? fallbackKelvin;
  return SceneSchema.parse({
    ...scene,
    lighting: Object.fromEntries(
      Object.entries(scene.lighting).map(([target, values]) => [
        target,
        values.rgb === undefined &&
        scene.govee?.[target]?.effect === undefined &&
        scene.govee?.[target]?.rotation === undefined &&
        values.colorTemperature === undefined &&
        cct !== undefined
          ? { ...values, colorTemperature: cct }
          : { ...values },
      ]),
    ),
  });
}

function mostCommonSceneColorTemperature(
  scene: LightingScene,
): number | undefined {
  const counts = new Map<number, number>();
  for (const values of Object.values(scene.lighting)) {
    if (
      values.rgb !== undefined ||
      values.power === false ||
      values.colorTemperature === undefined
    )
      continue;
    counts.set(
      values.colorTemperature,
      (counts.get(values.colorTemperature) ?? 0) + 1,
    );
  }

  let selected: number | undefined;
  let highestCount = 0;
  for (const [temperature, count] of counts) {
    if (count > highestCount) {
      selected = temperature;
      highestCount = count;
    }
  }
  return selected === undefined
    ? undefined
    : Math.min(ROOM_CCT_MAX_KELVIN, Math.max(ROOM_CCT_MIN_KELVIN, selected));
}

/** Maps the retired `scene.everyday` id to its current room preset. */
export function resolveRoomDefaultSceneId(
  configuredSceneId: string | undefined,
  scenes: readonly LightingScene[],
): string | undefined {
  if (configuredSceneId === undefined) return undefined;
  if (scenes.some((scene) => scene.id === configuredSceneId))
    return configuredSceneId;
  if (
    configuredSceneId === 'scene.everyday' &&
    scenes.some((scene) => scene.id === 'scene.everyday_light')
  )
    return 'scene.everyday_light';
  return undefined;
}

function findCeilingTarget(targets: readonly string[]): string | undefined {
  const candidates = targets.filter((target) =>
    target.toLowerCase().split(/[._-]/).includes('ceiling'),
  );

  return (
    candidates.find((target) => target.toLowerCase() === 'lighting.ceiling') ??
    candidates.find((target) => /(?:^|[._-])ceiling$/i.test(target)) ??
    candidates[0]
  );
}

function focusLighting(targets: readonly string[]): LightingScene['lighting'] {
  return Object.fromEntries(
    targets.map((target) => [
      target,
      { power: true, brightness: 100, colorTemperature: 4000 },
    ]),
  );
}

function movieLighting(
  targets: readonly string[],
  ceilingTarget: string | undefined,
): LightingScene['lighting'] {
  return Object.fromEntries(
    targets.map((target) => [
      target,
      target === ceilingTarget || isMonitorFrontOrBar(target)
        ? { power: false, brightness: 0 }
        : { power: true, brightness: 6, colorTemperature: 2200 },
    ]),
  );
}

function isMonitorFrontOrBar(target: string): boolean {
  const normalized = target.toLowerCase().replaceAll('-', '_');
  return (
    normalized.includes('cleverio_bar') ||
    normalized.includes('monitor_front') ||
    normalized.includes('monitor_lightbar') ||
    normalized.includes('monitor_light_bar')
  );
}

function accentLighting(
  targets: readonly string[],
  ceilingTarget: string | undefined,
  brightness: number,
  colorTemperature: number,
): LightingScene['lighting'] {
  return Object.fromEntries(
    targets.map((target) => [
      target,
      target === ceilingTarget
        ? { power: false, brightness: 0 }
        : { power: true, brightness, colorTemperature },
    ]),
  );
}

function valuesFor(
  targets: readonly string[],
  values: LightingScene['lighting'][string],
): LightingScene['lighting'] {
  return Object.fromEntries(targets.map((target) => [target, { ...values }]));
}
