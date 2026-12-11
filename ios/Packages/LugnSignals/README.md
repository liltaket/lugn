# LugnSignals: phone signals

The phone sends context to the Lugn server as **hints**. The LiDAR sensor
stays the only source of room presence; no phone event decides occupancy, and
missing phone data means "unknown", not "away". The wire contract is the
server's paired-device API (`docs/api/openapi.v1.yaml` and `src/core/phone.ts`
on the server that serves it, not yet on `main`); its phone fixtures are copied
in `ios/Fixtures/api/phone-observations-*.json`.

Status: **queue, hub, heartbeat, geofence, power and network are built and
tested.** Focus, wake alarm, motion, HealthKit, AlarmKit and any push are
deferred (below).

## Layout

```text
Sources/LugnSignals/
  Core/      SignalID (the server's signal names), WakeReason, drafts, skip reasons,
             SignalClock (+ ManualSignalClock for tests), JSONFile (atomic writes)
  Queue/     EventQueue actor: disk-backed, idempotent, per-signal coalescing
  Hub/       SignalHub actor, preferences, server link, heartbeat report,
             transparency log (ActivityLog)
  Monitors/  GeofenceMonitor (+ CLMonitor and Simulator systems), PowerMonitor,
             NetworkMonitor
  System/    iOS glue: PhoneSignalsRuntime.bootstrap(), beginBackgroundTask
             runner, BGAppRefresh, wake-time environment, two-step location auth
Tests/LugnSignalsTests/   59 Swift Testing tests (fake clock, fake server)
Simulator/                GPX routes for Xcode location simulation
```

The app's side is one bootstrap line in `LugnApp.init`, one row in
Inställningar, and `App/Features/PhoneSignals/` (plain system styling; a
design pass restyles it). All logic is in this package.

## What goes on the wire

`POST /api/v1/phone/observations` through the app's existing `LiveTransport`
and Keychain credentials. The token only goes to the server that issued it.

| Signal     | Sent                                                                          | When                                                                                                    |
| ---------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `app`      | `state`: `foreground`, `background`, `heartbeat`                              | every wake (launch, foreground, background, region event, BG refresh, network change, 5 min while open) |
| `geofence` | `zoneId: "home"`, `transition: enter/exit`. **No coordinates**                | CLMonitor event; the first determination after placing home is sent too                                 |
| `power`    | `charging` (bool/null), `batteryLevel` 0–1/null                               | snapshot on every wake, live changes while running; unknown readings are skipped                        |
| `network`  | `kind` wifi/cellular/none/unknown, `homeNetwork` (paired LAN server answered) | snapshot on every wake; no SSID is read (free team cannot, and Lugn does not want it)                   |

Each event has a UUID `eventId`, a `sequence` that increases within the app
session that created it (one `sessionId` per launch), and `observedAt` in
**whole** epoch milliseconds.

**Heartbeat diagnostics stay on the phone.** The server's `app` observation is
`.strict()`: `{type, state}` plus the envelope. An extra field is a 400
(checked against `npm run device-sim`: `Unrecognized key: "wakeReason"`). The
wake reason, location permission and precision, background refresh, low
power, app version and build, iOS version, provisioning-profile expiry, queue
depth and CLMonitor diagnostics are therefore recorded in a local
`HeartbeatReport`, shown in "Visa vad som skickas". **Contract proposal:** an
optional `diagnostics` object on `app` observations would let the server warn
"Appen slutar fungera i morgon" and tell "disabled" from "stale".

## Queue semantics

- **Durable first.** `append` writes the whole queue atomically
  (`Data.write(.atomic)`, file protection
  `completeUntilFirstUserAuthentication`) before it returns. No network or
  main-actor work happens before the write.
- **Crash safety.** Nothing about an in-flight batch is stored. A kill between
  the write and the server's answer resends the same events (same ids, same
  session, same sequences); the server answers `duplicate`.
- **Order.** Batches hold one session, ascending `sequence`, oldest session
  first. The wall clock never decides order.
- **Coalescing.** Geofence transitions are all kept. `app` keeps the latest
  unsent value. `power` and `network` skip unchanged values for 30 minutes,
  and battery level steps under 5 points count as unchanged. Charging on/off is
  a transition and is kept. Events in flight are never replaced.
- **Answers.** `applied`, `duplicate` and `superseded` are delivered.
  `rejected` and `ignored` are dropped and not retried (contract). An event
  with no result stays queued.
- **Errors.**
  - 400/413/415 halve the batch until the poison event is alone, then drop it.
  - 401 halts sending until a new pairing; the new device id discards the old
    queue.
  - 429 waits for `Retry-After`; a wake does not cut that short.
  - Transport errors and 5xx back off 15 s, 1, 2, 5, then 15 min.
  - 403, 421 and 404 wait 15 min.
- **Triggers.** A transport backoff yields to triggers that bring new
  information: foreground, a region event, BG refresh, a network change,
  "Skicka nu". Live changes and the coalescing timer wait for it.
- **Bounds.** Events older than the server's `maxObservationAgeSeconds` are
  dropped locally as `expired`. The queue holds at most 2,000 events and
  evicts snapshots before edges.

## Flags

A signal is collected only when all of these hold:

- "Skicka telefonsignaler" is on (off by default).
- The app is paired.
- The per-signal toggle is on.
- `GET /api/v1/phone/config` does not say `false`.
- For geofence only: a home is placed and location is When-In-Use or Always.

The config is refreshed hourly, on foreground (after 5 min), and after a
`signal_disabled` answer. Turning a signal off purges its unsent events.
While signals are off the hub does not contact the server at all.

## Simulator geofence demo

Verified on 2026-11-17 on the iOS 27.2 Simulator against `npm run device-sim`
(a script of the device API server, not on `main`).

1. `npm ci && npm run device-sim -- --scenario off --dev-code --state-dir /tmp/lugn-devsim`
   (the scenario is quiet, so only the app's events show; the state dir keeps
   the app's token across restarts).
2. Build, install and pair (see `ios/README.md`):
   `xcrun simctl openurl <udid> "lugn://pair?server=http%3A%2F%2F127.0.0.1%3A8789&code=DEV0-0000"`,
   accept, **Para ihop**.
3. Set the simulated location to home:
   `xcrun simctl location <udid> set 59.3293,18.0686`.
4. Inställningar › Telefonsignaler: turn on **Skicka telefonsignaler**, then
   **Placera hemmet** › Fortsätt (allow While Using) › Spara › Fortsätt
   (Ändra till Tillåt alltid). The first determination is sent as
   `geofence home enter`.
5. Leave: `xcrun simctl location <udid> set 59.3347,18.0686` (600 m
   north). Come back: `… set 59.3293,18.0686`. For a route, use
   `xcrun simctl location <udid> start --speed=10 --interval=1 59.3293,18.0686 59.3309,18.0686 59.3305,18.0686 …`
   or the GPX files in `Simulator/` from an Xcode scheme.
6. Check the server. Pair an inspector client with the dev code and read the
   `phone` section:

   ```sh
   TOKEN=$(curl -s -X POST -H 'content-type: application/json' \
     -d '{"code":"DEV0-0000","name":"inspector","platform":"ios"}' \
     http://127.0.0.1:8789/api/v1/pair | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
   curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8789/api/v1/state \
     | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["phone"],indent=1))'
   ```

   You see `geofence.home.inside` flip to `false` and back, and the app state.
   The device-sim console does not narrate phone ingest. Inside the app,
   "Visa vad som skickas" shows each edge with **Skickad HH:MM** and its exact
   JSON.

**On the Simulator the geofence source is a stand-in.** CLMonitor reports
`.unmonitored` with `conditionUnsupported` for circular geographic conditions
there, with When-In-Use and with Always. `SimulatorGeofenceSystem` (compiled
only for the Simulator) derives the same events from location updates and
tags them `simulatorFallback`, which is visible under "iOS rapporterar". The
demo therefore proves mapping, dedupe, queue, upload and server ingest, but
**not** CLMonitor or background wakes. Those need an iPhone.

## Free personal team

- No entitlements are added. `UIBackgroundModes` (`location`, `fetch`) and
  `BGTaskSchedulerPermittedIdentifiers` are Info.plist keys, not
  capabilities. An unsigned `generic/platform=iOS` build succeeds with them.
  A free-team profile on this Mac carries only `application-identifier`,
  `team-identifier`, `get-task-allow` and `keychain-access-groups`. Apple's
  capability matrix lists Background Modes as available to free accounts.
- **Not verified:** a signed device build of `se.lugn.app` with the free team.
  It would register a new App ID on the account, counted against the 10-per-7-days limit, so it
  was not done unasked. Always authorization is an OS permission, not an
  entitlement; the prompt flow worked on the Simulator.
- Not available on a free team, so not used: SSID (Access WiFi
  Information), `INFocusStatusCenter` (Communication Notifications), APNs and
  silent push, Network Extension Local Push.
- Profiles expire after 7 days; then nothing launches, including background
  wakes. The expiry is read from `embedded.mobileprovision` into the local
  heartbeat report. It shows "Okänt" on the Simulator, which has no profile.

## Real-iPhone checks still needed

- CLMonitor enter/exit with the app **suspended**, **terminated by the
  system** and **force-quit**, with the phone locked. Measure latency
  (crossing → `observedAt` → server `receivedAt`).
- Whether the region-wake window fits the send. Look for `cancelled` flush
  outcomes and use the background-task runner logs.
- Reboot without unlocking, then unlock. Queue file and Keychain token are
  `…AfterFirstUnlock`.
- "Always" surviving an iOS update (the downgrade banner).
- `BGAppRefreshTask` frequency over 48 h, with Low Power Mode on and off.
  The Simulator does not run BG tasks.
- Battery over 48 h, all signals versus geofence only. Region monitoring
  should be cheap, but that is unmeasured.
- Local Network prompt and the home-network probe on real Wi-Fi.
  `NWPathMonitor` kind with a VPN up.
- Day 8 of the free profile.

## Deferred (documented, not built)

- **Focus:** a `SetFocusFilterIntent` filter plus reading `current` on wake.
  It maps to `focus.mode` sleep/dnd/other/none.
- **Wake alarm:** a Shortcuts automation running a `ReportNextAlarmIntent`
  (→ `wake_alarm`, source `shortcut`). No public API reads Clock alarms.
- **Motion:** a `CMMotionActivityManager` history query on each wake
  (→ `motion`). The server ships `motion: false` by default.
- **HealthKit, AlarmKit, APNs / silent push, Local Push:** not started.
  AlarmKit on a free team is unverified.
- The background `URLSession` fallback for sends that do not fit a wake
  window.
- `significantChange` / visits as extra wakes ("Extra väckningar").
- An exportable log and onboarding screens beyond the home flow.
