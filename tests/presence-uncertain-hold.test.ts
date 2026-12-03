import { describe, expect, it } from 'vitest';
import { PresenceSources } from '../src/application/presence-sources.js';
import { PresenceFeedback } from '../src/application/presence-feedback.js';
import { FakeClock } from '../src/core/clock.js';
import { defaultPresenceFeedbackSettings } from '../src/core/presence-feedback.js';
import { calculateMusicVolume } from '../src/core/music-volume-settings.js';
import { defaultMusicVolumeSettings } from '../src/core/music-volume-settings.js';
import type { PresenceInputEvent } from '../src/core/schemas.js';

const HOLD_MS = 30 * 60_000;

const sure = (
  presence: 'occupied' | 'confirmed_empty',
  count = 1,
): PresenceInputEvent => ({
  type: 'presence.changed',
  presence,
  personCount: presence === 'occupied' ? count : 0,
  source: 'stl27l',
  localReceivedMonotonicAt: 5,
});
/** The doorway sensor is alive but unsure, and guesses `count` people. */
const unsure = (count?: number): PresenceInputEvent => ({
  type: 'presence.changed',
  presence: 'unknown',
  personCount: null,
  ...(count === undefined ? {} : { uncertainCount: count }),
  source: 'stl27l',
  localReceivedMonotonicAt: 6,
});
const radar = (state: 'occupied' | 'confirmed_empty' | 'unknown') => ({
  state,
  count: state === 'occupied' ? 1 : null,
  observedAt: 1,
});

function fixture(radarConfigured = false) {
  const clock = new FakeClock(1_000_000);
  const engine: PresenceInputEvent[] = [];
  const notes: string[] = [];
  const holder: { sources?: PresenceSources } = {};
  const feedback = new PresenceFeedback({
    clock,
    forward: (event) => engine.push(event),
    save: async (settings) => settings,
    exitGraceSecondsOverride: () => holder.sources?.exitGraceSeconds(),
    initial: structuredClone({
      ...defaultPresenceFeedbackSettings,
      exitGraceSeconds: 0,
    }),
  });
  const sources = new PresenceSources({
    clock,
    forward: (event) => feedback.accept(event),
    record: () => undefined,
    radarConfigured,
    note: (message) => notes.push(message),
  });
  holder.sources = sources;
  const seen = () =>
    engine.map((e) =>
      e.type === 'presence.changed'
        ? `${e.presence}:${e.personCount ?? 'null'}`
        : e.type,
    );
  return { clock, engine, sources, seen, notes };
}

describe('an unsure doorway sensor that still counts people', () => {
  it('keeps a room it knew was occupied, but with the count unknown', () => {
    const f = fixture();
    f.sources.acceptStl27(sure('occupied', 3));
    f.sources.acceptStl27(unsure(3));
    expect(f.seen()).toEqual(['occupied:3', 'occupied:null']);
    expect(f.sources.snapshot().stl27Held).toBe(true);
    expect(f.notes).toHaveLength(1);
  });

  it('never starts an occupancy: Lugn never knew the room was occupied', () => {
    const f = fixture();
    f.sources.acceptStl27(unsure(2));
    expect(f.seen()).toEqual(['unknown:null']);
    f.sources.acceptStl27(sure('confirmed_empty'));
    f.sources.acceptStl27(unsure(1));
    expect(f.seen()).toEqual([
      'unknown:null',
      'confirmed_empty:0',
      'unknown:null',
    ]);
  });

  it('does not hold when the sensor guesses nobody, or says nothing (offline, stale)', () => {
    const f = fixture();
    f.sources.acceptStl27(sure('occupied'));
    f.sources.acceptStl27(unsure());
    // The silence is bridged for a moment (see below), not held as a guess.
    f.clock.advanceBy(21_000);
    expect(f.seen()).toEqual(['occupied:1', 'occupied:null', 'unknown:null']);
    expect(f.sources.snapshot().stl27Held).toBe(false);
  });

  it('lets go after the hold time unless the radar says someone is there', () => {
    const f = fixture();
    f.sources.acceptStl27(sure('occupied'));
    f.sources.acceptStl27(unsure(1));
    f.clock.advanceBy(HOLD_MS - 1_000);
    expect(f.seen()).toEqual(['occupied:1', 'occupied:null']);
    f.clock.advanceBy(2_000);
    expect(f.seen()).toEqual(['occupied:1', 'occupied:null', 'unknown:null']);
    expect(f.sources.snapshot().stl27Held).toBe(false);
  });

  it('keeps holding while the radar sees someone, and lets go when it stops', () => {
    const f = fixture(true);
    f.sources.acceptStl27(sure('occupied'));
    f.sources.acceptStl27(unsure(1));
    f.sources.acceptRadar(radar('occupied'));
    f.clock.advanceBy(HOLD_MS * 3);
    expect(f.seen()).toEqual(['occupied:1', 'occupied:null']);
    f.sources.acceptRadar(radar('confirmed_empty'));
    expect(f.seen().at(-1)).toBe('unknown:null');
  });

  it('a radar that sees nobody never ends a hold early, nor extends it', () => {
    const f = fixture(true);
    f.sources.acceptStl27(sure('occupied'));
    f.sources.acceptStl27(unsure(1));
    f.sources.acceptRadar(radar('confirmed_empty'));
    f.clock.advanceBy(10 * 60_000);
    expect(f.seen()).toEqual(['occupied:1', 'occupied:null']);
    f.clock.advanceBy(HOLD_MS);
    expect(f.seen().at(-1)).toBe('unknown:null');
  });

  it('is replaced at once by what the sensor says when it is sure again', () => {
    const f = fixture();
    f.sources.acceptStl27(sure('occupied', 2));
    f.sources.acceptStl27(unsure(2));
    f.sources.acceptStl27(sure('confirmed_empty'));
    expect(f.seen()).toEqual([
      'occupied:2',
      'occupied:null',
      'confirmed_empty:0',
    ]);
    expect(f.sources.snapshot().stl27Held).toBe(false);
    f.clock.advanceBy(HOLD_MS * 2);
    expect(f.seen()).toHaveLength(3);
  });

  it('stays out of the way when the radar is the chosen sensor', () => {
    const f = fixture(true);
    f.sources.configure({
      source: 'shelly',
      cooldownSeconds: 30,
      showRadar: true,
    });
    f.sources.acceptStl27(sure('occupied'));
    f.sources.acceptStl27(unsure(2));
    expect(f.seen()).toEqual([]);
  });

  it('hands a held room over without receipt timing when the choice returns to the doorway sensor', () => {
    const f = fixture(true);
    f.sources.acceptStl27(sure('occupied'));
    f.sources.acceptStl27(unsure(1));
    f.sources.configure({
      source: 'shelly',
      cooldownSeconds: 30,
      showRadar: true,
    });
    f.sources.configure({
      source: 'stl27',
      cooldownSeconds: 30,
      showRadar: true,
    });
    const last = f.engine.at(-1);
    expect(last).toMatchObject({ presence: 'occupied', personCount: null });
    expect(last).not.toHaveProperty('localReceivedMonotonicAt');
  });

  it('gives nothing to react to several people with: the count is unknown', () => {
    const f = fixture();
    f.sources.acceptStl27(sure('occupied', 4));
    f.sources.acceptStl27(unsure(4));
    const held = f.engine.at(-1);
    expect(held).toMatchObject({ personCount: null });
    // The music volume's several-people reduction needs a known count above one.
    const settings = defaultMusicVolumeSettings;
    const known = calculateMusicVolume(settings, 0.3, 600, 4);
    const unknown = calculateMusicVolume(settings, 0.3, 600, null);
    expect(known.personOffset).not.toBe(0);
    expect(unknown.personOffset).toBe(0);
  });

  it('bridges a short silence over an occupied room, for 20 seconds at most', () => {
    const f = fixture();
    f.sources.acceptStl27(sure('occupied', 2));
    f.sources.acceptStl27(unsure());
    expect(f.seen()).toEqual(['occupied:2', 'occupied:null']);
    f.clock.advanceBy(19_000);
    // More silence does not stretch it.
    f.sources.acceptStl27(unsure());
    expect(f.seen()).toEqual(['occupied:2', 'occupied:null']);
    f.clock.advanceBy(2_000);
    expect(f.seen()).toEqual(['occupied:2', 'occupied:null', 'unknown:null']);
    f.sources.acceptStl27(unsure());
    expect(f.seen().at(-1)).toBe('unknown:null');
    expect(f.seen()).not.toContain('confirmed_empty:0');
  });

  it('never bridges silence over a room that was not occupied', () => {
    const f = fixture();
    f.sources.acceptStl27(unsure());
    f.sources.acceptStl27(sure('confirmed_empty'));
    f.sources.acceptStl27(unsure());
    expect(f.seen()).toEqual([
      'unknown:null',
      'confirmed_empty:0',
      'unknown:null',
    ]);
  });

  it('a sensor that is sure again ends a bridge and the next silence starts a new one', () => {
    const f = fixture();
    f.sources.acceptStl27(sure('occupied'));
    f.sources.acceptStl27(unsure());
    f.clock.advanceBy(10_000);
    f.sources.acceptStl27(sure('occupied'));
    f.clock.advanceBy(60_000);
    f.sources.acceptStl27(unsure());
    expect(f.seen().at(-1)).toBe('occupied:null');
  });
});
