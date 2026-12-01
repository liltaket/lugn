#!/usr/bin/env node
// Compares the doorway sensor (STL27) with the Shelly radar from the log Lugn
// keeps next to its state file (<statePath>.presence-comparison.jsonl).
//
//   node scripts/presence-compare.mjs <log file> [hours]
//
// Needs `npm run build` first. Reads only; prints a summary in Swedish.
import { readFile } from 'node:fs/promises';
import { comparePresence } from '../dist/core/presence-comparison.js';

const [file, hoursArg] = process.argv.slice(2);
if (!file) {
  console.error('Usage: presence-compare.mjs <log file> [hours]');
  process.exit(2);
}
const hours = hoursArg === undefined ? undefined : Number(hoursArg);
if (hours !== undefined && !(hours > 0)) {
  console.error('hours must be a positive number');
  process.exit(2);
}

const now = Date.now();
const from = hours === undefined ? 0 : now - hours * 3_600_000;
const all = (await readFile(file, 'utf8'))
  .split('\n')
  .filter(Boolean)
  .flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
// The state in force when the window opens comes from the last report before it.
const carried = ['stl27', 'shelly'].flatMap((source) => {
  const before = all.findLast((r) => r.source === source && r.t < from);
  return before ? [{ ...before, t: from }] : [];
});
const result = comparePresence(
  [...carried, ...all.filter((r) => r.t >= from)],
  now,
);

const hms = (seconds) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h} h ${m} min` : `${m} min ${seconds % 60} s`;
};
const when = (t) => new Date(t).toLocaleString('sv-SE');
const name = { stl27: 'STL27', shelly: 'Radar' };
const lag = (v) => (v === null ? '–' : `${v} s`);

console.log(
  `Period: ${result.from ? when(result.from) : '–'} → ${when(result.to)}`,
);
console.log(
  `Båda hade värde i ${hms(result.bothKnownSeconds)}, överens ${result.agreementPercent ?? '–'} %`,
);
console.log(
  `  båda närvaro ${hms(result.bothOccupiedSeconds)} · båda tomt ${hms(result.bothEmptySeconds)}`,
);
console.log(
  `  bara STL27 såg någon ${hms(result.onlyStl27OccupiedSeconds)} · bara radarn såg någon ${hms(result.onlyShellyOccupiedSeconds)}`,
);
console.log(`  samtidiga byten (< 2 s): ${result.simultaneous}`);
for (const source of ['stl27', 'shelly']) {
  const s = result[source];
  console.log(`\n${name[source]}`);
  console.log(
    `  tände först (andra följde): ${s.onFirst}, median ${lag(s.medianOnLagSeconds)} före`,
  );
  console.log(
    `  släppte först (andra följde): ${s.offFirst}, median ${lag(s.medianOffLagSeconds)} före`,
  );
  console.log(
    `  falskt tänd (ensam, tog tillbaka): ${s.falseOn} · falskt släckt (ensam, tog tillbaka): ${s.falseOff}`,
  );
  if (s.openOn + s.openOff > 0)
    console.log(
      `  pågående avvikelse nu: tänd ${s.openOn}, släckt ${s.openOff}`,
    );
}
if (result.recentEpisodes.length > 0) {
  console.log('\nSenaste avvikelser');
  for (const e of result.recentEpisodes.slice(-15))
    console.log(
      `  ${when(e.startedAt)}  ${name[e.leader]} ${e.kind === 'on' ? 'såg någon' : 'såg ingen'} först · ${e.outcome} · ${Math.round(e.durationMs / 1000)} s`,
    );
}
