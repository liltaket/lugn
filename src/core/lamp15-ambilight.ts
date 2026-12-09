/**
 * Whether the desk computer's screen ambilight should drive the monitor light
 * bar's rear, and with which preset. Pure: the caller supplies the clock.
 */

export type AmbilightPreset = 'off' | 'cinema' | 'gaming';

/**
 * Where the LB100 under the desk takes its one colour from while the screen
 * ambilight runs (the client's `under` modes), or `off`.
 */
export const UNDER_DESK_MODES = [
  'off',
  'bottom',
  'average',
  'weighted',
  'top',
] as const;
export type UnderDeskMode = (typeof UNDER_DESK_MODES)[number];

/**
 * The strip under the desk in the ambilight answer: the mode configured for
 * the answered preset, with the strip's address, while Lugn has the strip on,
 * nobody set it by hand and its address is known; else null.
 */
export function underDeskAnswer(inputs: {
  preset: AmbilightPreset;
  modes: { cinema: UnderDeskMode; gaming: UnderDeskMode };
  stripOn: boolean;
  stripHeldByHand: boolean;
  host: string | null;
}): { mode: Exclude<UnderDeskMode, 'off'>; host: string } | null {
  if (inputs.preset === 'off') return null;
  const mode = inputs.modes[inputs.preset];
  if (mode === 'off' || !inputs.stripOn || inputs.stripHeldByHand) return null;
  if (!inputs.host) return null;
  return { mode, host: inputs.host };
}

/** What Dynamisk sees on the screen; `null` fields when it sees neither. */
export type AmbilightScreenCue = {
  kind: 'film' | 'game';
  /** Short and free of titles or names, e.g. `fullscreen_media`. */
  reason: string;
};

export type AmbilightInputs = {
  /** The dynamic mode of the current scene, if any. */
  dynamicMode: 'music' | 'adaptive' | null;
  screen: AmbilightScreenCue | null;
  roomConfirmedEmpty: boolean;
  /** Lugn has the rear off (or wants it off). */
  rearOff: boolean;
  /** A person set the rear by hand. */
  rearHeldByHand: boolean;
};

export type AmbilightWish = {
  preset: AmbilightPreset;
  reason: string;
  /** Ends a request at once instead of after the leave delay. */
  immediate: boolean;
};

/**
 * The table: only Dynamisk's adaptive mode asks for the ambilight; a game wins
 * over a film; the room being confirmed empty, the rear being off, or a hand on
 * the rear ends a request at once. Everything else (no film or game, music
 * mode) is a plain "off" that waits out the leave delay.
 */
export function ambilightWish(inputs: AmbilightInputs): AmbilightWish {
  if (inputs.dynamicMode !== 'adaptive')
    return {
      preset: 'off',
      reason: inputs.dynamicMode === 'music' ? 'music_mode' : 'not_dynamic',
      immediate: true,
    };
  if (inputs.roomConfirmedEmpty)
    return { preset: 'off', reason: 'room_empty', immediate: true };
  if (inputs.rearOff)
    return { preset: 'off', reason: 'rear_off', immediate: true };
  if (inputs.rearHeldByHand)
    return { preset: 'off', reason: 'rear_set_by_hand', immediate: true };
  if (inputs.screen?.kind === 'game')
    return { preset: 'gaming', reason: inputs.screen.reason, immediate: false };
  if (inputs.screen?.kind === 'film')
    return { preset: 'cinema', reason: inputs.screen.reason, immediate: false };
  return { preset: 'off', reason: 'nothing_on_screen', immediate: false };
}

export type AmbilightTiming = { enterMs: number; leaveMs: number };

export type AmbilightAnswer = {
  ambilight: AmbilightPreset;
  reason: string;
};

/**
 * Hysteresis over `ambilightWish`: a new preset must be wished for `enterMs`
 * before it is answered (also a switch between presets); a request ends after
 * the wish has been "off" for `leaveMs`, so a short pause or an alt-tab never
 * flaps the lamp. An immediate "off" ends it at once.
 */
export class AmbilightHysteresis {
  private answer: AmbilightAnswer = { ambilight: 'off', reason: 'starting' };
  private pending: { preset: AmbilightPreset; since: number } | null = null;

  constructor(private readonly timing: AmbilightTiming) {}

  get current(): AmbilightAnswer {
    return this.answer;
  }

  /**
   * Feeds the wish at `now` (monotonic ms). Returns the answer and, while a
   * change is pending, how long until it can take effect.
   */
  step(
    wish: AmbilightWish,
    now: number,
  ): AmbilightAnswer & { recheckInMs: number | null } {
    const current = this.answer.ambilight;
    if (wish.preset === current || (wish.preset === 'off' && wish.immediate)) {
      this.pending = null;
      this.answer = { ambilight: wish.preset, reason: wish.reason };
      return { ...this.answer, recheckInMs: null };
    }
    if (this.pending?.preset !== wish.preset)
      this.pending = { preset: wish.preset, since: now };
    const delay =
      wish.preset === 'off' ? this.timing.leaveMs : this.timing.enterMs;
    const left = this.pending.since + delay - now;
    if (left <= 0) {
      this.pending = null;
      this.answer = { ambilight: wish.preset, reason: wish.reason };
      return { ...this.answer, recheckInMs: null };
    }
    return { ...this.answer, recheckInMs: left };
  }
}
