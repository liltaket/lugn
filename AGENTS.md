# Lugn agent guide

Lugn is a local Node.js/TypeScript room-control service with a Linux desktop agent and a browser extension around it. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: its design priorities and architecture rules are the contract, and the docs below hold the behavioral contracts per area.

## Layout

- `src/core/` (pure domain logic, schemas), `src/application/` (engine and controllers), `src/adapters/` (device and service protocols), `src/runtime/` (wiring, `config.ts`, HTTP, stores).
- `src/ui/` is the Nest Hub display; `web/` is the operator control panel at `/ui/`. Do not mix them up.
- `agents/linux/` (desktop agent), `agents/linux/hub-pointer/`, `agents/linux/photo-brain/` are Rust crates with their own README, as is `agents/linux/ambilight/` (monitor light bar: ambilight client, web UI and firmware); `agents/linux/protocol/` holds the MQTT wire contracts; `agents/browser-extension/` is the Firefox/Zen extension.
- `deploy/` installers, `scripts/` build and loopback `preview-*.mjs` fixtures, `bench/` benchmarks. [PRODUCT.md](PRODUCT.md) has design context for UI work.

## Commands

- `npm run check` runs format, lint, typecheck and tests; `npm test` runs vitest plus the install-script tests; `npm run test:coverage` writes a v8 coverage report to `coverage/`. Shared test builders and fakes are in `tests/support/` ([TESTING](docs/TESTING.md#test-layout-and-ci)).
- `npm run config:check` validates a config; `npm run build` compiles `src/` to `dist/`.
- Rust crates: build and test commands are in each crate's `README.md`.

## Which doc to open

Open the doc for the area you change, plus [GLOSSARY.md](docs/GLOSSARY.md) when a term is unclear. UI, MUSIC, OPERATIONS, COMPUTER, LIGHTING and DYNAMIC-LIGHTING start with a "Where to look" list of their sections.

| Area                                         | Doc                                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Core model, module boundaries, state signals | [ARCHITECTURE](docs/ARCHITECTURE.md), [BEHAVIOR](docs/BEHAVIOR.md), [DECISIONS](docs/DECISIONS.md)                 |
| Config surface, persistence, validation      | [CONFIGURATION](docs/CONFIGURATION.md)                                                                             |
| Running, deploying, services, ports          | [OPERATIONS](docs/OPERATIONS.md)                                                                                   |
| Home Assistant, MQTT, adapters               | [INTEGRATIONS](docs/INTEGRATIONS.md)                                                                               |
| Lighting scenes and latency                  | [LIGHTING](docs/LIGHTING.md), [DYNAMIC-LIGHTING](docs/DYNAMIC-LIGHTING.md)                                         |
| Govee effects, presets, Party                | [GOVEE-PRESETS](docs/GOVEE-PRESETS.md), [GOVEE-EFFECTS](docs/GOVEE-EFFECTS.md), [GOVEE-PARTY](docs/GOVEE-PARTY.md) |
| Music, WiiM transport, optical volume        | [MUSIC](docs/MUSIC.md), [WIIM-DIRECT](docs/WIIM-DIRECT.md), [OPTICAL-VOLUME](docs/OPTICAL-VOLUME.md)               |
| Presence and room continuity                 | [PRESENCE](docs/PRESENCE.md)                                                                                       |
| Hub screens, rules, UI, DashCast             | [UI](docs/UI.md), [HUB-RULES](docs/HUB-RULES.md), [BEDTIME](docs/BEDTIME.md), [CAMERAS](docs/CAMERAS.md)           |
| Desktop agent, computer control              | [COMPUTER](docs/COMPUTER.md), `agents/linux/README.md`, `agents/linux/protocol/`                                   |
| Hub mouse bridge                             | [OPERATIONS § Desktop pointer on a Hub](docs/OPERATIONS.md#desktop-pointer-on-a-hub), `agents/linux/hub-pointer/`  |
| Duolingo reminder (Duo on the Hub, red lamp) | [DUOLINGO](docs/DUOLINGO.md)                                                                                       |
| Photos                                       | [PHOTO-BRAIN](docs/PHOTO-BRAIN.md), [PHOTO-INTELLIGENCE](docs/PHOTO-INTELLIGENCE.md)                               |
| Capabilities and tool API                    | [TOOLS](docs/TOOLS.md)                                                                                             |
| Routines                                     | [ROUTINES](docs/ROUTINES.md), [lugn-2/ROUTINES](docs/lugn-2/ROUTINES.md) (implementation)                          |
| Test strategy                                | [TESTING](docs/TESTING.md)                                                                                         |
| CI size and time budgets                     | [PERFORMANCE-BUDGETS](docs/PERFORMANCE-BUDGETS.md), `perf/budgets.json`                                            |
| Status and plans                             | [MVP](docs/MVP.md), [ROADMAP](docs/ROADMAP.md), [FUTURE](docs/FUTURE.md), [DELIVERY_MAP](docs/DELIVERY_MAP.md)     |

Dynamisk also depends on [COMPUTER § Browser and window context](docs/COMPUTER.md#browser-and-window-context), and Hub pages on HUB-RULES. The other `docs/lugn-2/` files ([HUB-UI](docs/lugn-2/HUB-UI.md), [WEB](docs/lugn-2/WEB.md), [ARTWORK](docs/lugn-2/ARTWORK.md), [COMPUTER-INTELLIGENCE](docs/lugn-2/COMPUTER-INTELLIGENCE.md)) are implementation notes the main docs link to.

Dated reports (`GOVEE-PERFORMANCE`, `GOVEE-VERIFICATION`, `MUSIC-VERIFICATION`, `docs/optimization/`, `docs/lugn-2/DELIVERY.md`, `VERIFICATION.md`, `LIVE-TEST.md`) record past evidence; open them only when a task asks about it.

## Working rules

- Update the owning doc in the same change when you settle a behavior it describes.
- A new config option touches `src/runtime/config.ts`, `config.example.json` when it has an example, and [CONFIGURATION](docs/CONFIGURATION.md) or the owning doc.
- Validate with the smallest check that answers the question (a focused `vitest` file before `npm run check`), and report what was and was not run against physical devices.
