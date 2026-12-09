# Testing strategy

Lugn's core behavior should be reproducible without physical devices.

For implemented music ownership, restart, clock and reconnect coverage, see
[Music verification](MUSIC-VERIFICATION.md). The scenarios below also describe
future capabilities; source-context ownership and durable routines are not
implemented guarantees.

## Test layout and CI

Tests live in `tests/` as one vitest file per subject (`*.test.ts`, a few
`.test.mjs` for plain-JavaScript scripts), plus the shell tests
`tests/install-*.test.sh`. Shared builders and fakes are in `tests/support/`;
use them instead of copying a setup into a new file:

| Module                            | Gives                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `async.ts`                        | `flush(rounds)` microtask turns, `deferred()`                                                                             |
| `net.ts`                          | `freePort()` (TCP) and `freeUdpPort()` on 127.0.0.1                                                                       |
| `browser-script.ts`               | `runBrowserScript(context, 'web/x.js')`: runs a browser script in a vm context under its file name, so coverage counts it |
| `lighting.ts`                     | the engine builder for lighting, scene and presence tests                                                                 |
| `music.ts`                        | `musicRoom()`: an engine with music players on a `FakeClock`, simulated or Home Assistant adapter                         |
| `govee-engine.ts`                 | the Govee preset engine and socket stack                                                                                  |
| `mqtt.ts`                         | fake MQTT port and runtime subscribers                                                                                    |
| `runtime.ts`                      | the whole runtime with fake Home Assistant, MQTT and config directory                                                     |
| `hub-dom.ts`, `hub-server.ts`     | fake DOM for `src/ui/display.js`, display server on a free port                                                           |
| `panel-dom.ts`                    | fake DOM for the `web/` panel scripts                                                                                     |
| `photo-camera.ts`                 | operator server, panel sign-in and camera stack                                                                           |
| `fake-lamp15.ts`, `fake-lb100.ts` | the lamp firmwares on a fake LAN                                                                                          |

`npm run check` runs format, lint, typecheck, vitest and the install-script
tests. `npm run test:coverage` runs vitest with v8 coverage over `src/`,
`web/` and the browser extension (`coverage/index.html`). Tests that cut
functions out of `web/app.js` run edited text, so that file is not counted.

GitHub Actions run on pull requests and pushes to `main`, each only when its
paths change, and cancel a run superseded by a newer push:

- **Node** (`.github/workflows/node.yml`): `npm run check`, and in parallel
  the coverage run, whose report is uploaded as the `coverage` artifact with
  totals on the run page. Changes that touch only Rust, C or Python skip it.
- **Linux desktop agent** (`linux-agent.yml`): the `agents/linux` crate with
  its MQTT, D-Bus and install tests.
- **Hub pointer agent**, **Photo brain**, **Ambilight**: `cargo fmt --check`,
  `clippy -D warnings` and `cargo test` for each crate; Ambilight also runs the
  web UI Python tests and the LB100 and lamp15 firmware host tests.

## Deterministic domain tests

Use an injectable clock and simulated events.

Core scenarios:

### Scene and override

1. activate Cozy;
2. all simulated lights converge;
3. externally change desk brightness;
4. only desk brightness becomes overridden;
5. another scene-owned property remains controlled;
6. Reapply Cozy clears the relevant override and reconverges.

### Short absence

1. Cozy active with manual desk adjustment;
2. person leaves;
3. lights physically turn off immediately;
4. logical Cozy + desk override remain;
5. person returns before continuity expiry;
6. prior effective state is restored.

### Long absence

Same setup, first confirm the room empty, then advance the original continuity
deadline while presence becomes `unknown`. Verify the visit expires with a
published state-stream update while the remembered scene and overrides stay and
are restored on the next entry; an early occupied return cancels expiry. Unknown presence alone must never start that deadline.

### Presence uncertainty

1. occupied;
2. sensor becomes unknown;
3. no destructive empty-room behavior occurs;
4. unknown alone does not start a continuity reset; an existing confirmed-absence
   deadline is not renewed or cancelled by uncertainty;
5. recovery does not create a false new visit.

### Device failure

1. activate scene;
2. device ignores commands;
3. retry with configured backoff;
4. stop aggressive retry after convergence timeout;
5. expose degraded/unreachable state;
6. device returns;
7. reconcile toward current effective desired state.

## Randomised room simulations

Two seeded simulations run the real engine with simulated lamps through long,
random sequences of realistic events, and check the documented rules on every
command and at the end of each run. A failing seed replays exactly.

- `tests/room-presence-scenarios.test.ts`: presence that is occupied,
  confirmed empty or unknown, scene selection, hand adjustments from Lugn and
  from the lamps themselves, lamps that answer within 0-1.2 s and lost
  feedback. Checks: unknown presence never switches a lamp off that should be
  on, presence alone never changes the remembered scene or adjustments, an
  empty room is dark except for lamps a person switched on while it was empty,
  and an occupied room converges on the remembered look.
- `tests/dynamic-lighting-scenarios.test.ts`: Musik and Dynamisk with the
  computer and browser context (working, idle, locked, a film playing and
  paused, video in a window, the video site's home page, mail or another
  application in front of a paused video, full-screen and windowed games,
  the computer offline), music, presence, home/away, scenes, hand adjustments
  and a Govee app effect, with lamps that answer within 0-1.5 s on every
  other run and the time-of-day curve on every third. Checks on each command
  the controller sends: the scene is a dynamic one, the room is occupied and
  someone is home, the lamp has no hand adjustment and no external control,
  and the lamp's commands are at least `glide.stepMs` apart. After an hour and
  ten minutes without changes the lamps match the plan for the current inputs
  (within the day curve's 2 % / 100 K step), and the next ten minutes send
  nothing (in the evening, only the curve's own small steps).

Each runs 12 seeds by default. `LUGN_FUZZ_SEEDS` and `LUGN_FUZZ_BASE` choose
more or other seeds, for example
`LUGN_FUZZ_SEEDS=300 npx vitest run tests/dynamic-lighting-scenarios.test.ts`.
They prove the software rules, not lamp behaviour.

## Music tests

### Self-generated fade

1. observed volume 30;
2. request an automatic fade to 50 without an existing human hold;
3. feed back values along the expected trajectory with realistic delay/rounding;
4. verify no manual ownership is created from its own feedback. An explicit
   human fade intentionally claims manual volume ownership at request time.

### Manual interruption

1. fade 30 -> 50;
2. feed expected feedback;
3. inject a clear external move away from trajectory;
4. verify future fade steps are cancelled;
5. new volume is respected.

### Future source-context ownership

1. PC context requests Optical;
2. user chooses a preset;
3. verify PC automation does not immediately switch back;
4. advance continuity/reset policy;
5. verify behavior according to configured expiry.

### Quick return

1. media context active;
2. room becomes empty -> pause;
3. return quickly;
4. verify context resumes rather than starting unrelated default music.

## Future durable-routine tests

- delayed steps can be cancelled;
- restart restores durable routine state safely;
- old queued work does not execute after invalidation;
- dynamic time input is validated;
- manual scene/action can interact with routine ownership predictably.

## Input tests

BILRESA bindings should be testable as pure input events.

Contextual binding tests must verify that the same physical action remains predictable for each explicit context.

## DashCast tests

- dashboard starts when desired;
- dropped dashboard is restored;
- deliberate external cast causes Lugn to yield;
- Lugn does not repeatedly fight an active external cast;
- dashboard returns after the external session ends.

## Performance tests

Instrument at least:

- sensor receipt -> decision
- decision -> command dispatch
- command dispatch -> observed feedback
- scene selection -> full convergence

The fast lighting path should be benchmarked independently from database/UI workload.

## Hardware validation

### Missing music feedback: software checks

`music-command-recovery.test.ts` covers current-state matches without fabricated
feedback or hold changes, exact timeout/backoff/deadline boundaries, at most two
retries, deferred reads/dispatches, physical and equal-timestamp direct intent,
publication-subscriber reentrancy, ledger pruning, stale/invalid/failed reads,
automatic empty/away/unknown/quiet-hours/person/day gates, explicit versus
temporary automation handback, fade exclusion and disposal. `music-status-read`
tests target mapping, timestamps and pure reads that preserve subscription
watermarks. `hub-volume` checks typed stages/reasons and separate verification
versus ordinary reported values without inferring device confirmation.

These checks use FakeClock and synthetic adapters/HA reports. They do not prove
WiiM execution, sound, real service latency or the physical meaning of a cached
HA report. Recovery is process-local, not replayed after restart; existing
persisted volume/Pause intent remains independent and must retain its age and
absolute continuity expiry. A read matching the request leaves the command
unconfirmed unless ordinary feedback subsequently confirms it.

### Missing music feedback: physical protocol (not yet performed)

On an authorized test instance, record the HA service log, command metadata and
HA entity subscription alongside the device itself:

1. Delay/drop subscription feedback after accepted volume or Pause. At the
   default 10-second feedback timeout, verify a targeted HA status read happens
   before any retry. This endpoint returns HA's stored report, not a direct
   hardware poll. If it matches, expect no resend and a separate HA-kontroll
   message, while physical execution remains independently checked.
2. Keep the stored report different with its prior update timestamp. Expect at
   most two retries, with 2/5-second backoff and another read before each. Read
   failures, unknown property values, later contradictory timestamps or player
   unavailability must stop retries. Count real POSTs; do not infer them merely
   from an attempt that started and was vetoed before dispatch.
3. Change WiiM volume physically, press Play, choose Optical/preset, or change
   room/home state during a delayed GET, backoff and dispatch. Verify newer
   intent/changed policy vetoes every future retry. An already sent service call
   cannot be recalled; observe whether integration cancellation affects it.
4. Test the original 60-second deadline with slow GET/POST completion and verify
   no recovery continuation issues later commands. Check manual Pause and volume
   holds remain independent, including temporary BILRESA restore and an explicit
   automation handback. Restart during recovery: no GET/POST replay, while saved
   holds still follow their existing persistence and absence policy.
5. Confirm source/preset timeouts produce a read only; playback reported Playing
   must not assert which preset was selected. Fades must use their existing
   feedback deadlines without generic retries or read-induced interruption.

Keep actual HA report timestamps, POST acceptance, subscription changes and
physical outcome separate in the report. Retry/read limits are software bounds;
measure physical behavior rather than promoting the HA match to causal proof.

Simulators prove logic, not device behavior.

Real hardware tests are still needed for:

- STL27L event timing and uncertainty
- light response/feedback latency
- WiiM volume feedback cadence
- WiiM fade tolerances
- source/preset behavior
- DashCast lifecycle
- BILRESA event behavior
- HASS.Agent state/action behavior
- optional monitor power thresholds

Document measured values rather than turning guesses into permanent constants.
