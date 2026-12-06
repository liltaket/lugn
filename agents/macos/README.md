# macOS desktop agent

A standalone Rust observation publisher for a MacBook or iMac. It publishes the same
computer state v1 as the [Linux agent](../linux/README.md) (schemas and examples in
[`../linux/protocol`](../linux/protocol/README.md)) and does not depend on the Lugn
runtime. It is observation-only: it never controls media, windows, the display or
anything else. Lugn-side use of the data is separate.

## What it observes

| Observation | Source |
| --- | --- |
| Active application (bundle id, name) and whether it fills a display | `NSWorkspace` activation notifications |
| Lock state, screen saver, fast user switching | distributed notifications |
| Idle (no keyboard/pointer input for `idle_secs`) | HID idle time, sampled only at publication and by a deadline-driven planner |
| Audio output by application | CoreAudio per-process running-output listeners |
| Camera / microphone in use (booleans only) | CoreMediaIO / CoreAudio "in use" properties |
| Battery level (quantized to 5 %), AC power, charging | `IOPS` run-loop source |
| Lid closed, external displays, display awake | IOKit / `CGDisplay`, sampled at publication |
| Home or not | interface IPv4 subnets (and optionally the default gateway) from `SCDynamicStore` |

Not collected: window titles, screen content, URLs, microphone or camera content, the
Wi‑Fi network name (so no Location permission is needed), keystrokes.

## Energy model

The agent is event-driven and has no steady polling loop.

- **Supervisors**, always on and idle until the OS wakes them: network changes
  (`SCDynamicStore`), system sleep/wake (`IORegisterForSystemPower`) and user arrival.
- **Collectors** (workspace, audio, camera, battery, displays) are registered only while
  the agent is **Active**.
- **Modes.** *Active*: awake and at home, publishing. *Away*: on a network that is not
  home for `away_grace_secs` — the agent publishes `offline`, closes the broker
  connection and removes every collector, then waits for a network change. *Asleep*:
  system sleep is acknowledged at once, the agent goes passive before the broker
  connection can stall sleep, and a dark wake (maintenance wake without a user) stays
  passive. A returning user, or a network change that lands at home, reactivates it.
- While idle the planner sleeps until a deadline; it checks for returning input every
  `idle_resume_secs` only while the Mac is awake, unlocked and idle. Otherwise nothing
  runs. Publications are debounced (`debounce_ms`), carry a 60 s heartbeat and a
  45 s MQTT keepalive, and each active period is a new MQTT session so Lugn sees a
  clean offline/online boundary.

## Install

Needs Rust 1.85+ and the Xcode command line tools. Developed and exercised only on macOS 27.2 (Apple Silicon); other versions are untested.

```sh
cd agents/macos
cargo build --release --locked
./scripts/install.sh
editor ~/.config/lugn-macos-agent/config.toml
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.lugn.macos-agent.plist
tail -f ~/Library/Logs/lugn-macos-agent/agent.log
```

The installer places the binary inside `~/Applications/Lugn Agent.app`, signs it, writes a
mode-0600 example configuration **only if absent**, and installs a LaunchAgent. It does
not start the agent unless `--start` is given. To stop it:
`launchctl bootout gui/$(id -u)/com.lugn.macos-agent`.

Set a unique `device_id`, the broker and credentials. Prefer the broker password in
`~/.config/lugn-macos-agent/environment` (mode 0600, `LUGN_MQTT_PASSWORD=...`) over the
configuration file. Fill `[home].subnets` with the home network (for example
`192.168.1.0/24`); without it the agent never goes passive on its own.

### Local Network permission

macOS refuses LAN access ("No route to host") to a bare binary run by launchd. The agent
therefore runs inside a signed app bundle that carries a usage description, and macOS
asks once for **Local Network** access (System Settings → Privacy & Security → Local
Network → Lugn Agent). With an Apple Development certificate in the login keychain the
installer signs with it and the permission survives updates. Without one (for example over
SSH, where the keychain is locked) it signs ad hoc and the identity changes with every
build, so the permission has to be granted again after each update. Set
`LUGN_CODESIGN_IDENTITY` to choose a certificate by hash.

## Configuration notes

- `heartbeat_secs` (default 60): set Lugn's `maxAgeMs` for this computer to at least three
  times this (`180000`).
- `gaming_app_ids`, `video_app_ids`, `music_app_ids`: exact bundle identifiers; empty by
  default until verified (`osascript -e 'id of app "Name"'`).
- `ignore_idle_blockers`: process names (case-insensitive) of keep-awake utilities. Their
  "prevent display sleep" assertion would otherwise look like somebody watching a video.
- `report_camera_microphone`: booleans only; turn off to omit them.

## Tests

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
bash tests/install.sh
```

These run on Linux and macOS: the mode machine, idle planner, reducer, debounce, session
handling and wire output are platform independent, and conformance tests validate every
snapshot against the shared JSON Schemas. The macOS-specific collectors (`src/mac/`) only
build and run on macOS. See [VALIDATION.md](VALIDATION.md) for what has and has not been
observed on real hardware.
