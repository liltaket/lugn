import { describe, expect, it } from 'vitest';
import { PresenceSources } from '../src/application/presence-sources.js';
import { PresenceFeedback } from '../src/application/presence-feedback.js';
import { FakeClock } from '../src/core/clock.js';
import type { PresenceReport } from '../src/core/presence-comparison.js';
import { defaultPresenceFeedbackSettings } from '../src/core/presence-feedback.js';
import type { PresenceInputEvent } from '../src/core/schemas.js';

const doorway = (
  presence: 'occupied' | 'confirmed_empty' | 'unknown',
): PresenceInputEvent => ({
  type: 'presence.changed',
  presence,
  personCount: presence === 'occupied' ? 1 : null,
  occurredAt: 1_000,
  source: 'stl27l',
  localReceivedMonotonicAt: 12,
});
const radar = (
  state: 'occupied' | 'confirmed_empty' | 'unknown',
  count = 1,
) => ({
  state,
  count: state === 'occupied' ? count : null,
  observedAt: 2_000,
});

function fixture(radarConfigured = true) {
  const clock = new FakeClock(10_000);
  const engine: PresenceInputEvent[] = [];
  const log: PresenceReport[] = [];
  const holder: { sources?: PresenceSources } = {};
  const feedback = new PresenceFeedback({
    clock,
    forward: (event) => engine.push(event),
    save: async (settings) => settings,
    exitGraceSecondsOverride: () => holder.sources?.exitGraceSeconds(),
    initial: structuredClone(defaultPresenceFeedbackSettings),
  });
  const sources = new PresenceSources({
    clock,
    forward: (event) => feedback.accept(event),
    record: (report) => log.push(report),
    radarConfigured,
  });
  holder.sources = sources;
  const states = () =>
    engine.map((e) => (e.type === 'presence.changed' ? e.presence : e.type));
  return { clock, engine, log, sources, feedback, states };
}
const use = (
  f: ReturnType<typeof fixture>,
  source: 'stl27' | 'shelly',
  cooldown = 30,
) => {
  f.sources.configure({ source, cooldownSeconds: cooldown, showRadar: true });
  f.feedback.graceSourceChanged();
};

describe('presence sources', () => {
  it('acts on the doorway sensor by default and logs both sensors', () => {
    const f = fixture();
    f.sources.acceptStl27(doorway('occupied'));
    f.sources.acceptRadar(radar('confirmed_empty'));
    expect(f.states()).toEqual(['occupied']);
    expect(f.log.map((r) => [r.source, r.state])).toEqual([
      ['stl27', 'occupied'],
      ['shelly', 'confirmed_empty'],
    ]);
  });

  it('acts only on the radar once it is chosen, and holds its empty for the cooldown', () => {
    const f = fixture();
    use(f, 'shelly', 30);
    f.sources.acceptStl27(doorway('occupied'));
    f.sources.acceptRadar(radar('occupied', 2));
    expect(f.engine).toMatchObject([
      { presence: 'occupied', personCount: 2, source: 'shelly-presence' },
    ]);
    f.sources.acceptRadar(radar('confirmed_empty'));
    f.clock.advanceBy(29_000);
    expect(f.states()).toEqual(['occupied']);
    f.clock.advanceBy(1_000);
    expect(f.states()).toEqual(['occupied', 'confirmed_empty']);
  });

  it('cancels the cooldown when the radar sees someone again', () => {
    const f = fixture();
    use(f, 'shelly', 30);
    f.sources.acceptRadar(radar('occupied'));
    f.sources.acceptRadar(radar('confirmed_empty'));
    f.clock.advanceBy(20_000);
    f.sources.acceptRadar(radar('occupied'));
    f.clock.advanceBy(60_000);
    expect(f.states()).toEqual(['occupied', 'occupied']);
  });

  it('hands over the new sensor’s latest report at once when the choice changes', () => {
    const f = fixture();
    f.sources.acceptStl27(doorway('occupied'));
    f.sources.acceptRadar(radar('confirmed_empty'));
    use(f, 'shelly');
    // The radar's empty is held like any exit from an occupied room.
    f.clock.advanceBy(30_000);
    expect(f.states()).toEqual(['occupied', 'confirmed_empty']);
    use(f, 'stl27');
    const last = f.engine.at(-1);
    expect(last).toMatchObject({ presence: 'occupied', source: 'stl27l' });
    expect(last).not.toHaveProperty('localReceivedMonotonicAt');
  });

  it('lets the doorway approach signal through whichever sensor is chosen', () => {
    const f = fixture();
    use(f, 'shelly');
    f.sources.acceptStl27({ type: 'presence.prelight', active: true });
    expect(f.engine).toEqual([{ type: 'presence.prelight', active: true }]);
  });

  it('cannot choose a radar that is not configured', () => {
    const f = fixture(false);
    use(f, 'shelly');
    expect(f.sources.selected).toBe('stl27');
    expect(f.sources.snapshot().shelly).toBeNull();
    f.sources.acceptStl27(doorway('occupied'));
    expect(f.states()).toEqual(['occupied']);
  });

  it('tells listeners when either reading changes', () => {
    const f = fixture();
    let heard = 0;
    f.sources.subscribe(() => heard++);
    f.sources.acceptStl27(doorway('occupied'));
    f.sources.acceptRadar(radar('occupied'));
    use(f, 'shelly');
    expect(heard).toBe(3);
    expect(f.sources.snapshot()).toMatchObject({
      selected: 'shelly',
      stl27: { state: 'occupied' },
      shelly: { state: 'occupied', count: 1 },
    });
  });
});
