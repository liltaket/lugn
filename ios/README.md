# Lugn for iOS

Native SwiftUI app for the Lugn room controller. It shows and controls the
room through the server's paired-device API (`/api/v1`). The UI is Swedish
only and always dark.

## Server requirement

The app talks only to the paired-device API: pairing (`POST /api/v1/pair`),
`GET /api/v1/me`, `GET /api/v1/state`, the event stream
(`GET /api/v1/events`, SSE with `Last-Event-ID`), commands
(`POST /api/v1/commands`, idempotent by `requestId`), settings writes
(`POST /api/v1/settings`) and phone hints (`/api/v1/phone/*`,
`/api/v1/health/days`).
**That API is not on `main` yet.** It runs on a server built from the device
API branch, which also owns `docs/api/openapi.v1.yaml` and the contract
fixtures. Against a server without it the app stays on "Inte ihopparad" or
shows the last cached room as offline. Mock mode needs no server.

`Fixtures/api/` holds the app's copy of that contract (state, events,
commands, settings, pairing, phone signals). The contract tests decode every
file and re-encode it, so a model change that drops or renames a field fails.
`Fixtures/mock/` holds the app's own scenarios in the same shape.

## Layout

```text
ios/
  project.yml              XcodeGen spec (source of truth for Lugn.xcodeproj)
  Config/Signing.xcconfig  signing; optional, gitignored Config/Local.xcconfig
  App/                     app target: shell, tabs, sheets, AppModel, copy, Info.plist, assets, strings
  Packages/LugnKit/        models, command pipeline, RoomStore, transports, cache
  Packages/LugnDesign/     colour, type and spacing tokens, haptics, base components
  Packages/LugnSignals/    phone signals: queue, hub, geofence, power, network
  Packages/LugnSelf/       health, sleep and places for Jag (on the phone only)
  Fixtures/api/            contract fixtures of the paired-device API
  Fixtures/mock/           mock scenarios
  LugnTests/               unit tests (Swift Testing)
  scripts/sync-strings.py  merges compiler-extracted strings into the catalogs
```

`Lugn.xcodeproj` is generated and gitignored. Run `xcodegen generate` after
adding, moving or removing files.

## Requirements

- Xcode 27.2 with the iOS 27.2 simulator runtime. Deployment target iOS 26.0.
- XcodeGen (`brew install xcodegen`).
- Swift 6 language mode with complete strict concurrency. Warnings are errors
  in the app, the tests and the packages.
- A personal (free) Apple team is enough for a device. There are no
  entitlements and no paid capabilities.

## Build and test

Run from `ios/`, with the UDID of an iPhone simulator on the iOS 27.2 runtime:

```sh
xcodegen generate
xcodebuild -project Lugn.xcodeproj -scheme Lugn \
  -destination "platform=iOS Simulator,id=$SIM" \
  -derivedDataPath build/DerivedData build
xcodebuild -project Lugn.xcodeproj -scheme Lugn \
  -destination "platform=iOS Simulator,id=$SIM" \
  -derivedDataPath build/DerivedData test
```

`test` runs the app's tests (`LugnTests`) and those of the local packages.
Add `-configuration Release` for a Release build. The app lands in
`build/DerivedData/Build/Products/<Config>-iphonesimulator/Lugn.app`.

### Strings

All copy is in `App/Resources/Localizable.xcstrings` (and
`App/Features/Me/Me.xcstrings` for Jag), with Swedish as the source language
and Swedish literals as keys. `xcodebuild` does not write new keys back to the
catalogs, so after a build run:

```sh
python3 -I scripts/sync-strings.py          # add new keys, mark unused as stale
python3 -I scripts/sync-strings.py --check  # exit 1 if a key is missing
```

The script reads every configuration under `build/DerivedData`. Rebuild Debug
and Release, or delete the old one, before trusting the stale list.
Server-written text (scene names, `why` lines, suggestions) is data and shown
verbatim.

### Launch arguments

Settings live in `UserDefaults`, so `-Key value` launch arguments override
them for one launch:

| Argument                                                | Effect                                                 |
| ------------------------------------------------------- | ------------------------------------------------------ |
| `-LugnTransport mock` / `live` (default)                | fixtures, or the paired server                         |
| `-LugnScenario evening\|away\|busy\|slowLamps\|offline` | mock scenario                                          |
| `-LugnMockReadOnly YES`                                 | mock without `settings:write`: settings show read-only |
| `-LugnServerURL http://192.168.1.20:8789`               | prefill Inställningar › Server                         |

Mock mode is labelled "Exempel" and keeps its own cache file, so fixture data
never shows up as the real room.

## On an iPhone

The phone needs Developer Mode and a pairing with the Mac. Create
`Config/Local.xcconfig` with `DEVELOPMENT_TEAM = <team id>` (and
`LUGN_BUNDLE_ID` only if the default id is taken), run `xcodegen generate`,
then build and run the Release configuration on the phone from Xcode, or:

```sh
xcodebuild -project Lugn.xcodeproj -scheme Lugn -configuration Release \
  -destination "id=$PHONE" -derivedDataPath build/DerivedData \
  -allowProvisioningUpdates build
xcrun devicectl device install app --device "$PHONE" \
  build/DerivedData/Build/Products/Release-iphoneos/Lugn.app
```

Installing over an existing copy with the same bundle id keeps its data,
including the pairing in the Keychain. With a free team the profile expires
after 7 days; build again to renew it.

## Pairing and the address policy

Every route ends in the same confirmation sheet, **Para ihop?**, which shows
the server's `host:port`, warns when the connection is unencrypted or
replaces an existing pairing, and lets the user edit the names. Nothing is
sent before **Para ihop** is pressed.

- **Link or QR code** from the control panel:
  `lugn://pair?server=<percent-encoded origin>&code=XXXX-XXXX`. The app
  registers the `lugn` scheme; **Skanna QR-kod** uses VisionKit.
- **Manual:** address and code in Inställningar › Server.

Links and scans are untrusted (`PairingLink.parse`): only `lugn://pair` with
exactly `server` and `code` is accepted, `code` must match the contract's
format, and `server` must be a bare origin accepted by `ServerAddress`.
The token is stored in the Keychain with the origin that issued it, and the
live transport is built from that pair only, so a typed or linked URL never
receives an existing token. A `401` discards the token.

`ServerAddress` allows `https://` to any host and `http://` only to loopback
and the local network (RFC 1918, link-local, `*.local`, single-label names).
`Info.plist` sets only `NSAllowsLocalNetworking` under ATS, plus the Swedish
local-network and camera usage strings. The server must list the app's
`host:port` in its allowed hosts, otherwise it answers `421`.

## Architecture

- **Models** (`LugnKit/Models`) mirror the contract's field names, nesting and
  nullability. Server enums decode leniently: an unknown value becomes
  `.unknown`, not a blank screen.
- **`LugnTransport`** has `fetchState`, `events(lastEventID:)` and
  `send(_:id:)`. `MockTransport` follows the server's semantics (intent first,
  lamps catch up in a later patch); `LiveTransport` adds pairing, bearer auth,
  idempotent retries and SSE with a 45 s silence timeout.
- **`RoomStore`** (`@Observable`, main actor) is cache-first: the last state is
  read before the first frame, then fetch → stream with backoff. It stops in
  the background and restarts when active.
- **`CommandPipeline`** is a pure state machine: `sending → waiting →
confirmed | failed`, plus `slow` after 3 s and a 30 s timeout. The UI shows
  the intended value with its phase (`App/Shared/Intended.swift`); observed
  values change only when the server reports them.
- **Copy** lives in `App/Shared/Copy.swift`, the only place that turns models
  into Swedish.

## Screens

The shell (`App/Shell/MainShell.swift`) has a header, the page, a mini player
and four tabs: **Hem**, **Ljus**, **Musik** and **Rutiner**.

- **Header:** the page title, a connection pill when the stream is not live,
  **Enheter** (grid icon) and **Inställningar** (gear). Enheter lists every
  device and links to **Jag** and Inställningar; Inställningar links back to
  Enheter and Jag.
- **Hem:** the current scene as the main control (Dynamisk usually). Opening
  the app or the chooser never sends a scene; a tap sends one only when it
  differs. The line under it explains the real state: a command in flight,
  lamps changed by hand ("Återställ scen" puts the scene back), Dynamisk's
  computer context, or the server's last `why`. The face on Hem and Ljus
  uses the reported lights for its power action. Tap to turn everything off
  or return to Dynamisk (another configured scene if Dynamisk is absent).
  It reapplies the current scene if necessary to clear manual changes.
  Hold for Godnatt, choose a time and confirm a sunrise, the God morgon
  button or skipping the morning wake. Dismissal leaves the schedule alone.
  An active night or a ready morning opens the routine controls.
  Below:
  one row per lamp (the disc switches it, the name opens its page with
  brightness, colour, temperature and the **Enhet** section), the next
  routine with the wake skip, and the printer when it runs.
- **Följ takten:** the face changes expression and colour with lighting,
  computer activity, playback, cover, volume and bedtime. During music,
  tapping Följ takten requests microphone access for that session. A local
  onset detector weights low frequencies and pulses on transients in the
  room. This can pick up other sounds and needs audible music. No audio
  is saved or transmitted. Stop with Stäng av mikrofon. Pausing playback,
  leaving the face, opening another page, losing the live connection or
  leaving the foreground ends the session. Reduce Motion and Low Power Mode
  disable motion and listening. There is no microphone access on launch.
- **Ljus:** all scenes, reapply, the computer context as reported, and routes
  to the scene editor and the window light.
- **Musik:** the full player (cover, seek, queue, volume, playlists, place).
- **Rutiner:** the schedule by day, skipped runs, Godnatt and God morgon, and
  routes to each routine's settings. The API has no command to create a
  routine, so there is no "Ny rutin".
- **Mini player:** above the tabs on every page but Musik: cover, title,
  swipe for next or previous track, play/pause, next and volume.

### Devices and adapters

Each device sheet shows what the state reports and ends with
`DeviceSettingsSection` (`Features/Devices/DeviceSettings.swift`), drawn from
the state's `settings` section and the token's scopes. A lamp page ends with
**Enhet** (`Features/Lighting/LampIdentity.swift`): id, availability, the
controlling integration, reported versus intended state, and the adapter's
firmware kind, link and version when the server reports them. Names and
adapters are set on the server, which has no write for them, so that section
says so and is read-only. Settings writes are not optimistic: a row waits for
the server; a stale generation (`409`) reloads; without `settings:write` the
rows are disabled.

## Design

- Always dark: page `#17181E`, ink `#F4F4FA`, secondary `#A9ADBE`, soft
  surface `#282931`, lilac accent `#C0B9FF` (tokens in
  `Packages/LugnDesign/Sources/LugnDesign/Tokens/Colors.swift`). There is no
  appearance setting.
- Type: Familjen Grotesk (variable TTF, SIL OFL, in `App/Resources/Fonts`),
  with SF as the fallback.
- Motion is soft and short, and respects Reduce Motion.
- Honesty rules: observed values may differ from requested ones; `unknown`
  presence is neither empty nor away; phone signals are hints only.

## Not done

- No UI tests.
- The local-network permission prompt, QR scanning with a real camera and
  geofence wakes can only be checked on a device.
- HTTPS against a real server is untested; the app's address policy allows it.
