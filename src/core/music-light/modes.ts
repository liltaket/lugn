/**
 * Light programs ("modes") as data. A mode is a resting level and a set of
 * named layers; each layer reacts to a trigger with an effect, shaped by an
 * envelope. Triggers are grid beats (from the BeatClock) and discrete events
 * from the computer; the continuous effects follow the beat phase, except
 * `spectrum` and `level`, which show the measured band levels and loudness
 * (smoothed, never a flash).
 *
 * Every layer can be overridden per lamp or globally (`musicReactive.modes`,
 * `musicReactive.lamps.<target>.modes`) by name: its numbers, triggers,
 * colour, curve, direction and effect; a name the mode lacks adds a layer
 * (it then needs an `effect`).
 */

export const MUSIC_MODES = [
  'album',
  'andas',
  'puls',
  'trummor',
  'snurr',
  'fest',
  'hihat',
  'spektrum',
  'niva',
] as const;
export type MusicModeName = (typeof MUSIC_MODES)[number];

/** Swedish names for the Hub. */
export const MUSIC_MODE_LABELS: Record<MusicModeName, string> = {
  album: 'Albumfärger',
  andas: 'Andas i takt',
  puls: 'Mjuk puls',
  trummor: 'Trummor',
  snurr: 'Snurr',
  fest: 'Fest',
  hihat: 'Hi-hat',
  spektrum: 'Spektrum',
  niva: 'Nivå',
};

/** Grid triggers come from the BeatClock; the others are events. */
export const LAYER_TRIGGERS = [
  'beat',
  'downbeat',
  'offbeat',
  'kick',
  'snare',
  'hat',
  'note',
  'drop',
] as const;
export type LayerTrigger = (typeof LAYER_TRIGGERS)[number];
export const GRID_TRIGGERS: ReadonlySet<LayerTrigger> = new Set([
  'beat',
  'downbeat',
  'offbeat',
]);

export const LAYER_EFFECTS = [
  /** Whole-lamp level: up by `amount` on a hit (negative dips). */
  'swell',
  /** Continuous: the level dips by `amount` between beats. */
  'breathe',
  /** Colour mixed towards `colour` on a hit, in a region (`width`) or all. */
  'accent',
  /** The palette steps on to its next colour on a hit; overlay `amount`. */
  'step',
  /** A few LEDs (`density`) whiten briefly on a hit. */
  'sparkle',
  /** A bright band travels from the centre or the ends on a hit. */
  'wave',
  /** Continuous: a bright spot runs along the bar with the beat phase. */
  'chase',
  /** Continuous: the palette gradient turns along the bar with the phase. */
  'rotate',
  /**
   * Continuous: the band levels along the bar, mirrored (bass at `from`);
   * a one-zone lamp follows the bass. Not on the beat: a display.
   */
  'spectrum',
  /** Continuous: a level meter from `from` outwards with the loudness. */
  'level',
] as const;
export type LayerEffect = (typeof LAYER_EFFECTS)[number];

export type LayerColour = 'accent' | 'warm' | 'white' | 'next';

export type MusicLayer = {
  effect: LayerEffect;
  /** For hit effects; continuous effects (breathe, chase, rotate) take none. */
  triggers?: readonly LayerTrigger[];
  /** Level share (swell, wave, chase, breathe) or mix share (colour). */
  amount: number;
  /** Rise before the hit's peak; the peak lands on the hit. */
  attackMs?: number;
  /** Fall after the peak, in ms or in beats (beats win when the tempo is known). */
  decayMs?: number;
  decayBeats?: number;
  /** `sharp` falls fast at first; `soft` lingers at the peak. */
  curve?: 'soft' | 'sharp';
  /**
   * Events snap to the grid (1 beats, 2 eighths, 4 sixteenths) while it is
   * trusted; an event off the grid is then ignored. 0 = as they come.
   */
  quantize?: 0 | 1 | 2 | 4;
  /** Grid triggers: only every n-th beat. */
  every?: number;
  /** Events weaker than this are ignored (0..1). */
  minStrength?: number;
  /** How much the event's strength scales the hit (0 = not at all). */
  velocity?: number;
  /** How much the section energy scales the amount (0 = not at all). */
  energy?: number;
  /** How much the loudness now (smoothed, 0..1) scales the amount. */
  loudness?: number;
  /** Spectrum, level: how much the palette colours the bands (0..1). */
  tint?: number;
  /** Level: a falling peak marker, whitened by this share. */
  peak?: number;
  colour?: LayerColour;
  /** Spatial width as a share of the bar (accent region, wave, chase). */
  width?: number;
  from?: 'centre' | 'ends';
  /** A wave reaches the far side in this many beats. */
  travelBeats?: number;
  /** Share of LEDs a sparkle lights. */
  density?: number;
  /** Rotate: beats per turn; chase: beats per lap. */
  beatsPerTurn?: number;
  direction?: 1 | -1;
  /** Rotate: 0 turns evenly, towards 1 moves in a short step on each beat. */
  step?: number;
  /** Rotate: a fixed offset along the bar (0..1). */
  offset?: number;
  /** Breathe: extra dip before the downbeat (share of `amount`). */
  downbeat?: number;
  /** Step: the cross-fade to the next colour, in beats. */
  fadeBeats?: number;
};

export type MusicMode = {
  /** Level while the music plays and nothing hits (1 = the calm look). */
  rest: number;
  layers: Readonly<Record<string, MusicLayer>>;
};

/** The numbers a configuration may override per layer. */
export const LAYER_NUMBER_KEYS = [
  'amount',
  'attackMs',
  'decayMs',
  'decayBeats',
  'quantize',
  'every',
  'minStrength',
  'velocity',
  'energy',
  'loudness',
  'tint',
  'peak',
  'width',
  'travelBeats',
  'density',
  'beatsPerTurn',
  'direction',
  'step',
  'offset',
  'downbeat',
  'fadeBeats',
] as const satisfies ReadonlyArray<keyof MusicLayer>;
/** The other keys a configuration may set per layer. */
export const LAYER_CHOICE_KEYS = [
  'effect',
  'triggers',
  'colour',
  'curve',
  'from',
] as const satisfies ReadonlyArray<keyof MusicLayer>;
export type LayerOverride = {
  [
    K in (typeof LAYER_NUMBER_KEYS)[number] | (typeof LAYER_CHOICE_KEYS)[number]
  ]?: MusicLayer[K] | undefined;
};
export type ModeOverride = {
  rest?: number | undefined;
  layers?: Readonly<Record<string, LayerOverride>> | undefined;
};
export type ModeOverrides = Partial<Record<MusicModeName, ModeOverride>>;

/**
 * The built-in programs, subdued by default: andas dips at most 12 %, puls
 * lifts at most about 30 %, fest is livelier but capped by the lamp.
 */
export const BUILTIN_MODES: Readonly<Record<MusicModeName, MusicMode>> = {
  album: { rest: 1, layers: {} },
  andas: {
    rest: 1,
    layers: {
      // 8 % between beats, 12 % before the downbeat.
      breathe: { effect: 'breathe', amount: 0.08, downbeat: 0.5 },
    },
  },
  puls: {
    rest: 0.9,
    layers: {
      // Half a beat long; a kick on the grid and the grid beat are one swell.
      swell: {
        effect: 'swell',
        triggers: ['beat', 'kick'],
        amount: 0.25,
        attackMs: 50,
        decayBeats: 0.5,
        curve: 'soft',
        quantize: 1,
        minStrength: 0.4,
        velocity: 0.3,
      },
      snare: {
        effect: 'accent',
        triggers: ['snare'],
        colour: 'warm',
        amount: 0.15,
        attackMs: 20,
        decayMs: 250,
        curve: 'soft',
        quantize: 2,
        minStrength: 0.4,
      },
    },
  },
  trummor: {
    rest: 0.85,
    layers: {
      kick: {
        effect: 'wave',
        triggers: ['kick'],
        from: 'ends',
        amount: 0.45,
        attackMs: 10,
        decayMs: 320,
        curve: 'sharp',
        travelBeats: 0.5,
        width: 0.14,
        quantize: 2,
        minStrength: 0.4,
        velocity: 0.5,
      },
      snare: {
        effect: 'accent',
        triggers: ['snare'],
        colour: 'accent',
        width: 0.18,
        amount: 0.45,
        attackMs: 10,
        decayMs: 220,
        curve: 'sharp',
        quantize: 2,
        minStrength: 0.4,
        velocity: 0.4,
      },
      hat: {
        effect: 'sparkle',
        triggers: ['hat'],
        amount: 0.25,
        density: 0.08,
        attackMs: 0,
        decayMs: 90,
        curve: 'sharp',
        quantize: 4,
        minStrength: 0.3,
      },
    },
  },
  snurr: {
    rest: 1,
    layers: {
      // One turn per two bars, a short step on every beat.
      turn: {
        effect: 'rotate',
        amount: 0.85,
        beatsPerTurn: 8,
        direction: 1,
        step: 0.6,
        offset: 0,
      },
      // The next colours on the downbeat, in the same short step.
      next: {
        effect: 'step',
        triggers: ['downbeat'],
        amount: 0,
        fadeBeats: 0.4,
      },
    },
  },
  fest: {
    rest: 0.75,
    layers: {
      colour: {
        effect: 'step',
        triggers: ['beat'],
        amount: 0.6,
        fadeBeats: 0.2,
        energy: 0.4,
      },
      flash: {
        effect: 'swell',
        triggers: ['kick', 'beat'],
        amount: 0.5,
        attackMs: 15,
        decayBeats: 0.4,
        curve: 'sharp',
        quantize: 2,
        minStrength: 0.4,
        velocity: 0.4,
        energy: 0.5,
      },
      chase: {
        effect: 'chase',
        amount: 0.35,
        beatsPerTurn: 2,
        direction: 1,
        width: 0.1,
        energy: 0.6,
      },
      hat: {
        effect: 'sparkle',
        triggers: ['hat'],
        amount: 0.35,
        density: 0.1,
        attackMs: 0,
        decayMs: 80,
        curve: 'sharp',
        quantize: 4,
        minStrength: 0.3,
        energy: 0.5,
      },
      drop: {
        effect: 'wave',
        triggers: ['drop'],
        from: 'centre',
        amount: 0.7,
        attackMs: 20,
        decayBeats: 2,
        curve: 'soft',
        travelBeats: 1,
        width: 0.2,
      },
    },
  },
  hihat: {
    rest: 0.9,
    layers: {
      // The hi-hats (and other short high sounds) as sparkles on the 16ths.
      hat: {
        effect: 'sparkle',
        triggers: ['hat'],
        amount: 0.5,
        density: 0.12,
        attackMs: 0,
        decayMs: 120,
        curve: 'sharp',
        quantize: 4,
        minStrength: 0.25,
        velocity: 0.5,
      },
      // A faint lift with each, so a one-zone lamp ticks along too.
      tick: {
        effect: 'swell',
        triggers: ['hat'],
        amount: 0.08,
        attackMs: 5,
        decayMs: 100,
        curve: 'sharp',
        quantize: 4,
        minStrength: 0.25,
        velocity: 0.5,
      },
    },
  },
  spektrum: {
    rest: 0.45,
    layers: {
      bands: { effect: 'spectrum', amount: 1.2, tint: 0.5, from: 'centre' },
    },
  },
  niva: {
    rest: 0.45,
    layers: {
      level: {
        effect: 'level',
        amount: 1.2,
        width: 0.08,
        peak: 0.4,
        tint: 0.4,
        from: 'centre',
      },
    },
  },
};

/** A mode with the overrides applied, global first, then the lamp's. */
export function resolveMode(
  name: MusicModeName,
  ...overrides: ReadonlyArray<ModeOverrides | undefined>
): MusicMode {
  const base = BUILTIN_MODES[name];
  let rest = base.rest;
  const layers: Record<string, MusicLayer> = {};
  for (const [id, layer] of Object.entries(base.layers))
    layers[id] = { ...layer };
  for (const table of overrides) {
    const o = table?.[name];
    if (!o) continue;
    if (o.rest !== undefined) rest = o.rest;
    for (const [id, layer] of Object.entries(o.layers ?? {})) {
      const current = layers[id] ?? (layer.effect ? NEW_LAYER : undefined);
      if (current)
        layers[id] = {
          ...current,
          ...(definedOnly(layer) as Partial<MusicLayer>),
        };
    }
  }
  return { rest, layers };
}

/** What a layer a configuration adds starts from. */
const NEW_LAYER: MusicLayer = { effect: 'swell', amount: 0.3 };

function definedOnly<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(value))
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}
