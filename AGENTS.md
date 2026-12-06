# Lugn agent guide

Lugn is a local Node.js/TypeScript room-control service with a Linux desktop agent and a browser extension around it. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: its design priorities and architecture rules are the contract, and the docs below hold the behavioral contracts per area.

## Layout

| Path                                                                      | What it is                                                                                                                 |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `src/core/`                                                               | Pure domain logic and schemas (`schemas.ts`), no device protocols                                                          |
| `src/application/`                                                        | Engine and controllers that apply policy (`lugn-engine.ts`, `music-controller.ts`, `dynamic-lighting.ts`, `routines.ts`)   |
| `src/adapters/`                                                           | Device and service protocols: Home Assistant, WiiM, Govee, MQTT presence, computer MQTT, DashCast                          |
| `src/runtime/`                                                            | Wiring: `main.ts`, config loading (`config.ts`), HTTP servers, stores, services                                            |
| `src/ui/`                                                                 | The Nest Hub display pages (`display.html`, `pages.js`, per-page `*.js`/`*.css`)                                           |
| `web/`                                                                    | The operator control panel served at `/ui/`                                                                                |
| `tests/`                                                                  | `vitest` files named for the area (`music-*`, `hub-*`, `govee-*`, `computer-*`, …); fixtures in `tests/fixtures/`          |
| `agents/linux/`, `agents/linux/hub-pointer/`, `agents/linux/photo-brain/` | Rust crates, each with its own `README.md`; the desktop agent also has `VALIDATION.md`, hub-pointer `PROTOCOL.md`          |
| `agents/linux/protocol/`                                                  | Canonical MQTT wire contracts and JSON schemas/examples for the desktop agent (`README.md`, `BROWSER.md`, `CONTROL.md`, …) |
| `agents/browser-extension/`                                               | Firefox/Zen extension (see its `README.md`)                                                                                |
| `deploy/`, `scripts/`, `bench/`                                           | Service/proxy installers; build and loopback `preview-*.mjs` fixtures; latency and Govee benchmarks (`bench/README.md`)    |
| `config.example.json`, `config.govee-effects.example.json`                | Example configs (tests read `config.example.json`); keep them valid when the config surface changes                        |
| [PRODUCT.md](PRODUCT.md)                                                  | Users, tone and design context for UI work                                                                                 |

## Commands

- `npm run check` runs format, lint, typecheck and tests; `npm test` runs vitest plus the install-script tests.
- `npm run config:check` builds and validates a config; `npm run build` compiles `src/` to `dist/` and copies the web assets.
- `npm run onboard`, `npm run preflight` and `npm run ha:discover` are the commissioning tools described in [OPERATIONS](docs/OPERATIONS.md); `npm run bench:lighting` runs the latency simulator.
- Rust crates under `agents/linux/`: build and test commands are in each crate's `README.md` (the desktop agent uses `cargo test --locked`).

## Which doc to open

Open the doc for the area you change, plus [GLOSSARY.md](docs/GLOSSARY.md) when a term is unclear. The six largest docs (UI, MUSIC, OPERATIONS, COMPUTER, LIGHTING, DYNAMIC-LIGHTING) start with a "Where to look" list; use it to find the sections for your change, and read a doc whole when the task is about that doc. Default to the first column's doc only; the others are on demand.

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
| Desktop agent, computer control              | [COMPUTER](docs/COMPUTER.md), then `agents/linux/README.md` and `agents/linux/protocol/`                           |
| Hub mouse bridge                             | [OPERATIONS § Desktop pointer on a Hub](docs/OPERATIONS.md#desktop-pointer-on-a-hub), `agents/linux/hub-pointer/`  |
| Photos                                       | [PHOTO-BRAIN](docs/PHOTO-BRAIN.md), [PHOTO-INTELLIGENCE](docs/PHOTO-INTELLIGENCE.md)                               |
| Capabilities and tool API                    | [TOOLS](docs/TOOLS.md)                                                                                             |
| Routines                                     | [ROUTINES](docs/ROUTINES.md), then [lugn-2/ROUTINES](docs/lugn-2/ROUTINES.md) for the implementation               |
| Test strategy                                | [TESTING](docs/TESTING.md)                                                                                         |
| Status and plans                             | [MVP](docs/MVP.md), [ROADMAP](docs/ROADMAP.md), [FUTURE](docs/FUTURE.md), [DELIVERY_MAP](docs/DELIVERY_MAP.md)     |

Docs that couple, so open both when a change crosses them: Dynamisk reads the computer's browser and window context (DYNAMIC-LIGHTING and [COMPUTER § Browser and window context](docs/COMPUTER.md#browser-and-window-context)); Hub pages and Hub rules (UI and HUB-RULES); music volume (MUSIC, OPTICAL-VOLUME, WIIM-DIRECT); display power (COMPUTER, OPERATIONS, UI).

`docs/lugn-2/` holds implementation notes for the routines, web panel, Hub UI, artwork and computer-intelligence workstreams ([HUB-UI](docs/lugn-2/HUB-UI.md), [WEB](docs/lugn-2/WEB.md), [ARTWORK](docs/lugn-2/ARTWORK.md), [COMPUTER-INTELLIGENCE](docs/lugn-2/COMPUTER-INTELLIGENCE.md)); the main docs link to them where they apply. Its `DELIVERY`, `VERIFICATION` and `LIVE-TEST` files are the October delivery contract and evidence.

Dated measurement and verification reports (`GOVEE-PERFORMANCE`, `GOVEE-VERIFICATION`, `MUSIC-VERIFICATION`, `docs/optimization/`, `docs/lugn-2/VERIFICATION.md`, `docs/lugn-2/LIVE-TEST.md`) record past evidence; open them only when a task asks about that evidence.

## Working rules

- Keep device-protocol details out of domain logic; follow the architecture rules in CONTRIBUTING.
- Update the owning doc in the same change when you settle a behavior it describes.
- A new or changed config option touches `src/runtime/config.ts` (and `src/core/schemas.ts` for shared schemas), `config.example.json` when it has an example, and [CONFIGURATION](docs/CONFIGURATION.md) or the owning doc.
- Validate with the smallest check that answers the question (a focused `vitest` file before `npm run check`), and report what was and was not run against physical devices.
