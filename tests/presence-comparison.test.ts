import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  comparePresence,
  type ComparedState,
  type PresenceReport,
  type PresenceSourceId,
} from '../src/core/presence-comparison.js';
import { PresenceComparisonLog } from '../src/runtime/presence-comparison-log.js';

const at = (
  seconds: number,
  source: PresenceSourceId,
  state: ComparedState,
): PresenceReport => ({
  t: seconds * 1000,
  source,
  state,
  count: state === 'occupied' ? 1 : null,
});
const E = 'confirmed_empty';
const O = 'occupied';

describe('comparing two presence sensors', () => {
  it('measures agreement over the time both sensors report', () => {
    const result = comparePresence(
      [
        at(0, 'stl27', O),
        at(0, 'shelly', O),
        at(60, 'shelly', E),
        at(70, 'stl27', E),
      ],
      100_000,
    );
    // 60 s both occupied, 10 s disagree, 30 s both empty.
    expect(result.bothKnownSeconds).toBe(100);
    expect(result.agreementPercent).toBe(90);
    expect(result.onlyStl27OccupiedSeconds).toBe(10);
    expect(result.bothEmptySeconds).toBe(30);
  });

  it('says who let go first when the other one followed', () => {
    const result = comparePresence(
      [
        at(0, 'stl27', O),
        at(0, 'shelly', O),
        at(60, 'shelly', E),
        at(75, 'stl27', E),
      ],
      100_000,
    );
    expect(result.shelly.offFirst).toBe(1);
    expect(result.shelly.medianOffLagSeconds).toBe(15);
    expect(result.stl27.offFirst).toBe(0);
  });

  it('calls a release that was taken back a false one', () => {
    const result = comparePresence(
      [
        at(0, 'stl27', O),
        at(0, 'shelly', O),
        at(60, 'shelly', E),
        at(70, 'shelly', O),
      ],
      100_000,
    );
    expect(result.shelly.falseOff).toBe(1);
    expect(result.shelly.offFirst).toBe(0);
    expect(result.stl27.falseOff).toBe(0);
  });

  it('says who lit first, and a light nobody else saw is a false one', () => {
    const followed = comparePresence(
      [
        at(0, 'stl27', E),
        at(0, 'shelly', E),
        at(10, 'stl27', O),
        at(14, 'shelly', O),
      ],
      100_000,
    );
    expect(followed.stl27.onFirst).toBe(1);
    expect(followed.stl27.medianOnLagSeconds).toBe(4);
    const alone = comparePresence(
      [
        at(0, 'stl27', E),
        at(0, 'shelly', E),
        at(10, 'shelly', O),
        at(20, 'shelly', E),
      ],
      100_000,
    );
    expect(alone.shelly.falseOn).toBe(1);
  });

  it('does not credit either sensor for reacting together', () => {
    const result = comparePresence(
      [
        at(0, 'stl27', O),
        at(0, 'shelly', O),
        at(60, 'stl27', E),
        at(60.5, 'shelly', E),
      ],
      100_000,
    );
    expect(result.simultaneous).toBe(1);
    expect(result.stl27.offFirst + result.shelly.offFirst).toBe(0);
  });

  it('keeps an unfinished disagreement open and ignores unknown readings', () => {
    const open = comparePresence(
      [at(0, 'stl27', O), at(0, 'shelly', O), at(60, 'shelly', E)],
      100_000,
    );
    expect(open.shelly.openOff).toBe(1);
    const lost = comparePresence(
      [at(0, 'stl27', O), at(0, 'shelly', E), at(30, 'shelly', 'unknown')],
      100_000,
    );
    expect(lost.bothKnownSeconds).toBe(30);
    expect(lost.recentEpisodes[0]?.outcome).toBe('lost');
  });
});

describe('presence comparison log', () => {
  it('writes one line per report and a restart picks the tally up again', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'lugn-cmp-')), 'cmp.jsonl');
    let now = 100_000;
    const log = new PresenceComparisonLog(file, undefined, () => now);
    log.record(at(0, 'stl27', O));
    log.record(at(0, 'shelly', O));
    log.record(at(50, 'shelly', E));
    await log.flush();
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(3);

    const again = new PresenceComparisonLog(file, undefined, () => now);
    await again.load();
    expect(again.summary().shelly.openOff).toBe(1);
    now = 100_000;
    // Only the last minute: the state before it still counts.
    expect(again.summary(60_000).bothKnownSeconds).toBe(60);
  });
});
