import type { MusicModeName } from './modes.js';

/** Where a mode choice comes from, most specific first. */
export type MusicProfileRules = {
  /** Per lamp when nothing more specific says otherwise. */
  defaults: Readonly<Record<string, MusicModeName>>;
  /** Per scene, per lamp. */
  scenes: Readonly<Record<string, Readonly<Record<string, MusicModeName>>>>;
  /** Under Dynamisk, per situation, per lamp. */
  situations: Readonly<
    Record<string, Readonly<Record<string, MusicModeName>> | undefined>
  >;
};

/**
 * The mode for `target`: a person's choice (`override`, from the Hub) wins,
 * then the Dynamisk situation, then the scene, then the lamp's default, then
 * `album`.
 */
export function resolveMusicProfile(
  rules: MusicProfileRules,
  target: string,
  context: {
    scene: string | null;
    situation: string | null;
    override: MusicModeName | null;
  },
): { profile: MusicModeName; from: string } {
  if (context.override) return { profile: context.override, from: 'hub' };
  if (context.situation) {
    const p = rules.situations[context.situation]?.[target];
    if (p) return { profile: p, from: `situation ${context.situation}` };
  }
  if (context.scene) {
    const p = rules.scenes[context.scene]?.[target];
    if (p) return { profile: p, from: `scene ${context.scene}` };
  }
  const p = rules.defaults[target];
  if (p) return { profile: p, from: 'default' };
  return { profile: 'album', from: 'none' };
}
