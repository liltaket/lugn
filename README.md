# Lugn

**A local-first room controller for lights, music, presence and room displays.**

Lugn combines fast room-presence events with a deterministic state engine. It
controls configured Home Assistant devices, remembers lighting and logical music intent across
restarts, and serves a purpose-built dashboard to Nest Hubs through DashCast.
It is designed to be understandable when an automation makes a decision and
safe to use alongside physical controls and Home Assistant.

> **Current scope:** a working local runtime, custom Hub dashboard and
> responsive control panel with optional Clerk sign-in, visual routine editing,
> disabled Good Night/Good Morning templates, conservative computer suggestions
> and local Home Assistant artwork. Direct WiiM transport remains outside the
> current runtime. See [Lugn 2 delivery evidence](docs/lugn-2/VERIFICATION.md).

## What works

| Area          | Current behavior                                                                                                                                                                                                                    |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Room presence | Consumes normalized STL27L occupancy and prelight events over MQTT. `occupied`, `confirmed_empty` and `unknown` stay distinct.                                                                                                      |
| Home/away     | Reads a configured Home Assistant `person.*` or `device_tracker.*` entity. The example defaults to `device_tracker.lustigkurre`. Explicit `away` blocks automatic room activation and music; unknown status does not count as away. |
| Lights        | Home Assistant light mappings, room presets, temporary prelight, confirmed-empty shutoff, scene convergence and retries, and persisted logical lighting intent.                                                                     |
| BILRESA       | Button 1 toggles room scenes and Sleep; Button 2 short press toggles volume automation, and long press toggles Bilresa mode.                                                                                                        |
| Music         | HA player mappings, DJ/Optical presets, controls, volume curve and owner/target status; STL27L count above one adds a 10-point reduction.                                                                                           |
| Hub dashboard | Custom Bed/Desk DashCast pages with room occupancy and count.                                                                                                                                                                       |
| Room data     | Temperature, humidity, CO₂ and PM2.5 from configured Home Assistant sensor mappings.                                                                                                                                                |
| Local API     | Loopback-only HTTP health, state and typed capability routes.                                                                                                                                                                       |

### Automatic behavior

- A confirmed empty room turns configured lights off and pauses configured
  music while retaining room intent for a short return. A short return does not
  start DJ if no owned pause can be resumed. Manual volume returns to Auto after
  20 minutes of confirmed absence.
- A confirmed occupied event restores the current light scene, including at
  night. **Helt släckt** remains off, and Home Assistant **Borta** blocks
  automatic activation.
- Prelight is temporary and works at any hour when the room is dark because
  nobody is there. It is suppressed if someone is in the room, the room is
  already lit, the selected scene is fully off (**Helt släckt**, sleep), every
  light it would turn on was switched off by hand, or Home Assistant reports
  **Borta**. Lights switched off by hand stay dark, as they do on entry.
- An explicit Home Assistant `away` state pauses playing music and blocks
  presence-driven music starts and automatic volume adjustments. Home status
  `unknown` is shown separately and does not itself block room automation.
- Manual dashboard actions remain available while away. The gate applies to
  automatic actions only.
- Music never starts or resumes automatically from 23:00 until 06:00
  (Europe/Stockholm), including after midnight. The daily
  volume curve lowers the baseline overnight and early morning; two or more
  people in the room add a further 10 percentage-point reduction.

See [Music](docs/MUSIC.md) and [Presence](docs/PRESENCE.md) for exact rules.
For stubborn lights, per-light `lightingControlModes` can opt into continued
enforcement of the desired state; see [Lighting](docs/LIGHTING.md#lighting-control-modes).

### Built-in light presets

The room dashboard offers these large buttons:

| Preset      | Effect                                                                        |
| ----------- | ----------------------------------------------------------------------------- |
| Helt släckt | Turns every configured room light off.                                        |
| Mysljus     | Warm, low accent lights; ceiling light off.                                   |
| Vardagsljus | Brighter warm accent lights; ceiling light off.                               |
| Filmkväll   | Warm accents dim; ceiling/front light/Cleverio bar off; monitor backlight on. |
| Fokus       | All configured lights on at 100% and 4000 K.                                  |
| Musik       | Accent lamps take the colours of the playing track's artwork.                 |
| Dynamisk    | Adapts to computer activity, room and music (exploratory).                    |

The exact semantic light target for the ceiling is selected from configured
targets; if no target looks like a ceiling light, Lugn uses the first configured
target.

## Quick start

Requires Node.js 22 or newer.

```sh
npm ci
cp config.example.json config.json
npm run onboard
npm run config:check
npm run build
npm start
```

The onboarding wizard writes configuration and a protected local environment
file. It discovers Home Assistant lights and asks for MQTT details, but it
does not call device services, publish MQTT, or start the service. Review the
generated config and update entity mappings to match your installation before
starting Lugn. See [Running Lugn](docs/OPERATIONS.md) for full setup, systemd,
Hub and recovery instructions.

For interactive first-time setup, run `npm run onboard`. The wizard discovers
current Home Assistant lights, lets you assign semantic IDs, configures the
STL27L MQTT feed and optional entry lighting, and stores credentials in a
protected local env file. It does not send device commands or start Lugn. Run
`npm run config:check` to validate the generated configuration without
contacting Home Assistant, MQTT or a device. See [Running Lugn](docs/OPERATIONS.md#interactive-first-run-setup).

To use an existing protected `lugn.env` for a local run:

```sh
chmod 600 lugn.env
node --env-file=./lugn.env dist/runtime/main.js
```

The standard capability API listens on `127.0.0.1:8787`. The optional custom
Nest Hub display listener is configured separately (example port `8788`) and
is intended for the trusted local network only.

## Home Assistant configuration

The example configuration maps home status to:

```json
"homePresence": {
  "entity": "device_tracker.lustigkurre"
}
```

Change that ID to the `person.*` or `device_tracker.*` entity that represents
the resident for your installation. Home/away is independent from STL27L room
occupancy: a person can be home while the room is empty, or away while a stale
room signal still says occupied. Lugn seeds the value from Home Assistant's
initial state query and follows later WebSocket state changes.

Credentials are referenced by environment variable name in the JSON config;
keep token and broker values in a protected environment file or service secret
store. Do not commit `config.json` or `lugn.env`.

## Dashboard

The Hub view prioritizes Bed or Desk actions, with a clock/date, live room count,
home status, temperature, humidity, CO₂, PM2.5, and compact music controls.
Music buttons start Spotify DJ preset 1 or Optical preset 4; volume controls
change by 5 percentage points. The primary screen fits without scrolling; music
Details separates controller authority, reported/requested values and typed
reasons in a secondary scrollable pane.

For a local STL27L sensor dashboard, optionally configure
`"presenceControl": { "baseUrl": "http://127.0.0.1:8080" }` to show
“Sätt till 1 person” on both Hub roles. It corrects the sensor's persistent
ledger via `/api/manual`; MQTT then supplies the resulting room state.
The button reports success only after the sensor acknowledges count 1.

The same URL also adds **Inställningar → Närvaro** to the control panel at
`/ui/`: a live radar and status for the sensor, count correction, background
recalibration and the sensor's settings (geometry, motion filter, passage
deadtime, prelight mode). Lugn relays the sensor's data and edits; the sensor
still owns its configuration. See [Presence](docs/PRESENCE.md#sensor-page-in-the-control-panel).

The Närvaro page also holds an optional exit grace (lights and music wait a
set number of seconds after the sensor sees the room empty, and a return cancels
it) and a quiet entry/exit chime played from the sensor's host; see
[Exit grace and chime](docs/PRESENCE.md#exit-grace-and-chime).

Each Hub has a separate role and private path token. Lugn starts DashCast on
configured Cast receivers, yields while another cast is active, and can restore
its dashboard after the receiver is idle. DashCast control confirms that Lugn
started the cast app; it does not prove that the browser rendered the page.
See [UI, Nest Hubs and DashCast](docs/UI.md).

## Development

```sh
npm ci
npm run build
npm run typecheck
```

The core and runtime use typed state and capability schemas. The runtime keeps
physical observations separate from logical intent. Its local lighting
snapshot persists the selected scene, desired values, property-level overrides
and confirmed-empty continuity deadline. It does not restore old observations
or replay pending device commands after restart.

## Documentation

- [Running Lugn](docs/OPERATIONS.md) — onboarding, config, startup, dashboards
  and operational boundaries
- [Behavior model](docs/BEHAVIOR.md) — desired state, observed state and
  overrides
- [Presence and continuity](docs/PRESENCE.md) — room occupancy versus home
  status, prelight and short absences
- [Lighting](docs/LIGHTING.md) — presets, scene behavior and fast path
- [Dynamic lighting](docs/DYNAMIC-LIGHTING.md) — Musik and Dynamisk,
  following artwork colours and computer activity
- [Music](docs/MUSIC.md) — presets, away gate, 23:00 rule and volume curve
- [UI, Nest Hubs and DashCast](docs/UI.md) — custom dashboard and receiver
  lifecycle
- [Hub rules](docs/HUB-RULES.md) — what each Hub shows depending on home/away,
  the room, the computer and the time
- [Integrations](docs/INTEGRATIONS.md) — Home Assistant, STL27L/MQTT and
  supported boundaries
- [Plex](docs/PLEX.md) — read-only Plex playback observation
- [Configuration and persistence](docs/CONFIGURATION.md)
- [MVP status](docs/MVP.md)
- [Roadmap](docs/ROADMAP.md)
- [Decisions and open questions](docs/DECISIONS.md)
- [Testing strategy](docs/TESTING.md)
- [Music verification](docs/MUSIC-VERIFICATION.md) — scenario evidence, reset
  contract and pending physical-device protocol

## Desktop observations

The standalone [Linux desktop agent](agents/linux/README.md) publishes read-only
KDE Plasma/Wayland computer observations over MQTT. Installation, protocol schemas
and hardware-validation steps live alongside the Rust crate. Lugn-side consumption
is separate from this agent.

## License

Lugn is source-available under the [PolyForm Small Business License 1.0.0](LICENSE).
This is not an OSI-approved open-source license.
