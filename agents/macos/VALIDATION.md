# Validation evidence

Date: 2026-12-06. Hardware: MacBook Pro (Apple Silicon), macOS 27.2, on the home
network, publishing to the real broker. Rust stable on both macOS and Linux.

## Automated (Linux and macOS)

- `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` and
  `cargo test --locked` pass on Linux and on the Mac (25 tests). `bash tests/install.sh`
  and `shellcheck` pass.
- Tests cover the mode machine (sleep is passive at once, dark wake stays passive,
  waking away from home goes to Away, no home rule means never Away), the deadline-driven
  idle planner, the state reducer and classification, battery quantization, home-subnet
  matching, and conformance of every published snapshot, availability and event against
  the shared JSON Schemas in `agents/linux/protocol`.
- The installer test stubs `codesign`, `security` and `launchctl` and checks the bundle,
  plist substitution, file modes, preservation of an existing configuration, the ad hoc
  fallback, `--start` and refusal of a symlinked configuration.

## Observed on the Mac

- The agent, run by launchd from the signed app bundle, connects to the real broker and
  publishes retained `state` and `availability` that a separate subscriber receives, with
  the active application, lock state, idle time, audio, and the `device` block (display
  awake, lid, power, battery, home, camera, microphone).
- Resource use while Active at home and idle: 0.0 % CPU, about 4 threads, 10 idle
  wake-ups in the first 107 s of the process, about 30 MB RSS by `ps` (8 MB by `top`).
- Local Network access works once the app bundle has been approved; as a bare launchd
  binary it was refused with "No route to host".
- Away mode, simulated by pointing `[home].subnets` at a network the Mac is not on (the
  Mac stayed where it was): the agent published `home: false`, 60 s later (the configured
  grace) published `offline`, and then held no TCP connection, used 0.0 % CPU with 4
  threads, 6 idle wake-ups and about 34 MB RSS after 106 s. Restoring the configuration
  and restarting the agent returned it to Active with `home: true`. This exercises the
  decision and teardown, not a real move between networks.
- Camera/CoreMediaIO queries returned no crash after the property-call signature was
  corrected.

## Not yet observed

- A real system sleep/wake cycle with the agent running, and a dark wake. The behaviour is
  unit-tested; `display_awake` is sampled at publication because macOS does not reliably
  deliver display-sleep notifications to background processes, and wake handling checks
  the display twice after `HasPoweredOn` before treating it as a user arrival.
- Leaving the home network on real hardware (the transition was only simulated, see
  above) and the resource floor while Asleep.
- Local Network permission persistence across updates, which needs an Apple Development
  certificate (the test installs were signed ad hoc).
- Behaviour on macOS versions other than 27.2.
