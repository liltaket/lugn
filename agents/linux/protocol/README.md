# Computer MQTT contract v1

Canonical contract shared by the standalone Linux publisher (PR1) and the
separate Lugn ComputerMqttAdapter (PR2). JSON schemas and example fixtures in this
directory define exact wire names. No Lugn integration is included in PR1.

## Topics and deliveries

Default prefix: `lugn/computers`; device ID: 1–64 ASCII letters, digits, `_`, `-`, starting with a letter or digit.
Configure a unique device ID per computer and use one publisher per device.

- `{prefix}/{device_id}/state`: QoS 1, retained, complete state snapshot.
- `{prefix}/{device_id}/availability`: QoS 1, retained, online/offline.
- `{prefix}/{device_id}/events`: QoS 1, **not retained**, `state_changed`
  notification. No event history or offline queue. An event points to a state
  snapshot with the same session, sequence and timestamp; it carries no authority.

In default observation-only mode, the publisher subscribes to **no MQTT topics**;
broker ACLs need publish access only to those three topics. Separate opt-in
[CONTROL v1](CONTROL.md) adds targeted Pause/owned Resume without changing any
observation v1 schema or delivery rule.

All fields shown in the schemas are required, including nullable fields. `null`
means unknown/unavailable, never false. `media: []` means discovery succeeded and
found no players; `media: null` means discovery failed. Unknown API state is
cleared on connection loss; supported sources retain unchanged observations while
their subscriptions remain healthy. `active_application: null` also covers no
focused window (including desktop focus). No window captions or raw URLs are published. Artwork collection is disabled
by default (`collect_artwork = false`). Media titles/artists/albums are published; protect broker access.

## Liveness, clocks, sessions and ordering

`schema_version` is 1. `device_id` must match the topic. Each process start creates
a random UUID `session_id`, unchanged across MQTT reconnects. `sequence` starts
at 1 and increases for **every state publication**, including heartbeat and
reconnect. Values are positive integers within JSON's safe integer range.
QoS 1 duplicates have the same session/sequence; delivery is not exactly once.

`timestamp_ms` is wall-clock UTC Unix milliseconds when the agent assembles the
publication. It is neither elapsed time nor a per-input-event timestamp.
`heartbeat_interval_ms` defaults to 30000 (configurable 5000–300000).
`reason` is `startup`, `change`, `heartbeat`, or `reconnect`. The initial broker
connection publishes startup; subsequent connections publish reconnect, using
the **current** snapshot. Changes while offline are coalesced, never replayed.
Heartbeat renews the publication timestamp and sequence even if inputs do not
change. The publisher must re-send the retained state at least once per
`heartbeat_interval_ms`, so the retained snapshot is never older than one
interval while the publisher runs; consumers rely on this at subscription. Pending changes during a slow PUBACK are coalesced into the latest state.
Events accompany only live `change` snapshots; startup/reconnect/heartbeat do not
emit events. Consumers must not depend on receiving every transition.

Availability has exactly `schema_version`, `device_id`, `session_id`, `status`.
Status is `online` or `offline`. Retained Last Will is offline, QoS 1; it is
configured before CONNECT. Graceful shutdown attempts offline and waits for its
PUBACK before DISCONNECT. Availability has **no timestamp**: a Last Will cannot
know its emission time. MQTT keepalive is 20 seconds; broker LWT timing follows
MQTT failure detection, not an immediate physical power/network event.

The publisher queues online before state, but consumers must tolerate either
arrival order across subscriptions. On a new online session, invalidate previous
state. Offline for an older session must not invalidate a newer online session.
On broker reconnect invalidate local liveness; wait for a fresh state and
matching online availability. Availability itself may be retained. A retained
state may stand in for a live one only when the consumer holds no state yet, its
session has not gone offline, it advances the session's sequence, and it is no
older than its own `heartbeat_interval_ms` plus the future-skew allowance: a
running publisher republishes at least once per heartbeat. This holds at
startup and after a consumer reconnect alike: an unseen, recent retained state
counts, while one already received is not reused. Older retained state is a
cache only and never proves liveness.

Recommended consumer rules:

1. Validate topic identity, schema, session and safe-integer sequence/timestamp.
   Ignore unknown schema versions. Handle duplicates separately per topic.
2. Require online availability with matching session before using state. Either
   message may arrive first. Buffer at most the latest candidate state.
3. Bound wall-clock age (for example 3 heartbeat intervals) and future skew
   (for example 5 seconds). Also expire by monotonic elapsed time since the last
   accepted fresh snapshot. Do not accept out-of-order sequence within a session;
   switching sessions requires matching online availability.
4. Drop retained events; events never refresh state freshness, replace a snapshot,
   or revive an offline computer. Deduplicate events independently of state.
5. Offline, missing availability, expired state or malformed input is unavailable,
   not proof the user left the room. Published `network_online` describes
   NetworkManager Internet connectivity, separate from agent availability.

## Observations versus inference

`locked`: KDE ScreenSaver GetActive/ActiveChanged. `idle`: compositor idle
notification at the configured threshold (v1 respects idle inhibitors). Idle
begins relative to subscription creation; startup does not reconstruct elapsed
idle time. `network_online`: NetworkManager Connectivity full=true,
none/portal/limited=false, unknown=null. No active network probes are requested.
`active_application`: KWin desktopFileName (`app_id`), resourceClass and fullscreen.
`audio`: running PipeWire Stream/Output/Audio nodes, with reported application
names and media roles. Running is stream state, not proof samples are audible;
muted/zero-volume/silent streams may count. Capture and sink device nodes do not.
`media`: MPRIS players sorted by bus name; metadata can be null. Optional `artwork`
is either `{ "provider": "spotify", "id": "<40 lowercase hex characters>" }` or
`{ "provider": "inline", "data": "<base64 JPEG>" }`. Old publishers omit it.
When explicitly enabled, only `mpris:artUrl` is inspected: exact Spotify CDN image
URLs become opaque IDs without fetching, while Firefox can provide a thumbnail
from its own native or Snap MPRIS cache below `$HOME` (`.mozilla/firefox/firefox-mpris`
or `snap/firefox/common/.mozilla/firefox/firefox-mpris`). Only direct numeric
`<number>_<number>.png` files owned by the current user are accepted; symlinked
files/directories, files over 2 MiB and images over 4096×4096 are rejected.
PNG decoding is allocation-bounded and runs off the async runtime. Thumbnails
are resized to at most 240×240 and re-encoded to a JPEG of at most 24 KiB
(32768 base64 characters). No arbitrary file URL, external image fetch, local
path, raw URL or browser history is emitted. Artwork can reveal viewed content;
protect broker access. Collection does not enable targeted playback controls.
Artwork is dropped before metadata if the 96 KiB media wire budget is reached.
Playback status is Playing/Paused/Stopped or null. `content_type` is explicit xesam:contentType,
not inferred from URL, title or browser identity.

`inference` is advisory, separate from observations. Precedence:
locked/idle → idle; configured active game app ID or a game resource class (`steam_app_*`, `*.x86_64`, `*.exe`, `gamescope`)
→ gaming; configured video/music app ID plus playback evidence → video/music;
playing MPRIS explicit video/audio content type → video/music; focused app →
desktop; otherwise unknown. Fullscreen alone does not establish video/gaming.
Rules match exact KWin app IDs, case sensitive. No process scans or title matching.

Producer bounds: metadata strings ≤512 UTF-8 bytes; artwork IDs ≤40 characters
and inline JPEG base64 ≤32768 characters; media ≤64, artists per player ≤64,
audio applications/roles ≤128 each; aggregate serialized media and audio each
≤96 KiB. Full
snapshots remain below 256 KiB. Truncation limits telemetry, not desktop behavior.

## Browser and window context (optional, additive)

Two optional observation fields, `browser` and `visible_applications`, carry the
state of the browser's active tabs (from the Lugn browser extension, through a
native messaging host and a private Unix socket) and which windows are visible on
screen. They are off by default, never contain URLs or titles, and old consumers
ignore them. See [BROWSER.md](BROWSER.md) for the wire format, bounds and privacy
rules.

## Device facts (optional, additive)

An optional `observations.device` object describes the machine itself: `platform`,
a `form` hint (`laptop`/`desktop`), `display_awake`, `lid_closed`,
`external_displays`, `power_source`, `battery_percent`, `battery_charging`,
`input_idle_ms` (age of the last keyboard or pointer input when the snapshot was
assembled, so a consumer can tell "typing now" from "idle for four minutes"),
`camera_in_use`, `microphone_in_use` (booleans only, never content) and `at_home`
(the agent's own verdict on whether it is on the home network). Every field is
required inside the object and nullable; `null` is unknown, never false. A
publisher that does not know any of this omits the whole object. Old consumers
ignore it. The macOS agent publishes it; the Linux agent does not.
