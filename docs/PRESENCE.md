# Presence and room continuity

Presence answers "is the room active now?"

Continuity answers "should the room still remember what was happening before the absence?"

These must be separate concepts.

Home/away is a third, independent signal. It answers whether the resident's
configured Home Assistant person or tracker is at home; it does not replace
room occupancy.

## Home and room presence

The runtime reads one Home Assistant `person.*` or `device_tracker.*` entity,
configured as `homeAssistant.homePresence.entity`. The example defaults to
`device_tracker.lustigkurre`. Its state is normalized to `home`, `away` or
`unknown` and displayed separately from STL27L room occupancy.

Only a confirmed `away` state blocks automatic room activation. It suppresses
presence-triggered scene reconciliation, prelight and music automation. If
music is already playing, Lugn pauses it. Confirmed-empty still turns lights
off and pauses music. Home status `unknown` is not treated as away.
When `away` clears to `home` or `unknown` while the room is occupied, lighting
reconciles immediately, including at night, without another sensor entry.

The state keeps when the status last changed (`presence.home.since`) and when
the resident last came home (`arrivedAt`: `away` followed by `home`; a first
answer after a restart, or one that follows `unknown`, is not an arrival, and
leaving clears it). [Hub rules](HUB-RULES.md) use them, for example for what a
screen shows during the first minutes at home.

The gate applies to automation. Explicit dashboard scene, light and music
requests remain usable while away. That lets a person intentionally control a
room remotely without allowing a passer-by sensor event to reactivate it.

## Normalized presence state

At minimum:

- occupied
- confirmed_empty
- unknown

Unknown must not be silently converted to empty.

Examples that can produce unknown:

- sensor communication failure
- tracking uncertainty
- restart before reliable state is established

## Occupied, count unknown

The STL27L reports a quality with its count. Anything but `CERTAIN` (a track
lost at the door, a person turning round in the doorway) used to make Lugn
treat the whole room as `unknown`, so lights and music behaved as if nobody was
home for as long as the sensor stayed unsure, which can be hours.

An unsure sensor that is alive and fresh and still counts at least one person
now keeps a room Lugn already knew was occupied, as **occupied with the count
unknown**. It is meant to be hard to satisfy, because a false "someone is here"
keeps lights on and music playing in an empty room:

- The sensor must be alive and fresh (not offline, not stale) and count at
  least one person. An unsure sensor that counts nobody stays `unknown`.
- Lugn must have been told the room was occupied by that same sensor while it
  was sure. An unsure sensor never starts an occupancy, and one that is sure
  the room is empty ends it as usual, through the exit grace.
- It holds for 30 minutes after the sensor was last sure, longer only while
  the radar (when one is configured) reports that someone is there. The radar
  reporting nobody never ends a hold early.
- The count stays unknown, so everything that reacts to several people (the
  quieter music volume, the chime) does not run on the sensor's unsure guess.

A sensor that merely goes quiet (a late heartbeat on the busy Pi expires the
snapshot after 7 s) is bridged the same way, but only for 20 seconds, only over
a room that was occupied, and silence never extends itself.

The Hub reads this as "Antal okänt".

## Person count

Person count can be known or unknown independently from occupancy. The current
MQTT adapter reads the STL27L snapshot count; a different sensor integration
should preserve unknown count when it cannot count people rather than invent
one.

When occupied state includes a valid count, Lugn shows that count on the Hub
dashboard and labels the music adjustment with the same number. If an event
does not include a count, Lugn clears the prior count and shows it as unknown
instead of reusing a stale value. A confirmed-empty event with no count is
normalized to zero people.

An optional `presenceControl.baseUrl` enables "Sätt till 1 person" on both
authenticated Hub dashboards. The `presence.setCountOne` capability corrects
the STL27L sensor's persistent ledger through `POST /api/manual` and requires
an acknowledgement of count 1. Dashboard provenance uses the authenticated
Hub role, independently from occupancy. Neither accepting the correction nor
the sensor's HTTP acknowledgement updates Lugn's presence: MQTT remains the
source of reported room state and automatic lighting/music decisions. The
dashboard therefore confirms the ledger acknowledgement while waiting for
sensor status. An unavailable sensor or invalid acknowledgement reports a
failure; the control stays hidden when no URL is configured.

On every Hub page except Hem, Info and Inställningar, the same correction is a small chip in
the top left corner that is always there; when the sensor sees nobody, or Lugn
is waiting out the exit grace, it says **Jag är här** or **Jag är kvar** with
the seconds left and one tap sets the count to 1 (see
[UI](UI.md#the-presence-chip)).

### Correction blackbox

With `presenceControl.baseUrl` configured, Lugn continuously keeps the preceding
60 seconds of validated radar frames and connection status in RAM, even with
no dashboard open. Both “Sätt till 1 person” and a count edit to 1 freeze this
window **before** posting the correction. Successful and failed corrections
are saved separately with an `acknowledged` label; the requested count describes
the human's correction at that instant, not ground truth for every earlier frame.

Clips live in `<statePath>.presence-captures/`, beside the persistent lighting
state, outside release directories. Each private (0600) `*.jsonl.gz` file starts
with schema-versioned capture metadata, followed by `frame`/`status` records.
Records contain the local receive time, monotonic milliseconds relative to the
button press, and sensor data including sensor timestamps, scan IDs when provided,
points, tracks, clusters, count/quality, and the streamed sensor configuration.
Metadata reports startup history and buffer truncation; frame timing and status
records expose missing data. Empty/offline windows are still saved.

The archive uses the same single upstream stream as the radar view, requesting
5 frames/s and every eighth point. This is sampled radar data, not full raw
serial scans; these limits and any missing history must be considered when
training or comparing models. Older sensors may ignore the requested limits.
The RAM window is additionally capped at 400 records / 16 MiB, with at most two
pending captures. Gzip level 1 and asynchronous file I/O run only on correction;
ordinary frames cause no disk writes. The correction does not wait for storage.
Write failures or a full capture queue produce a warning in the service journal.

The archive retains up to 500 clips / 128 MiB compressed, deleting the oldest
owned clips on the next save when necessary. Export clips periodically to a
separate training dataset to retain them permanently; copy the `.jsonl.gz` files
without adding them to Git. For inspection, `gzip -dc <clip>.jsonl.gz` prints the
JSONL. No dataset HTTP route is exposed. The in-memory minute starts fresh after
a service restart; existing clips survive release changes and restarts.

## Sensor page in the control panel

With `presenceControl.baseUrl` set, **Inställningar → Närvaro** shows the
sensor live and edits it. The page is Lugn's; the sensor service remains the
owner of its configuration, ledger and perception.

- **Live radar and status.** The browser opens `GET /ui/api/presence-sensor/stream`
  (server-sent events). Lugn keeps one WebSocket to the sensor's `/ws/stream`
  shared with the correction blackbox, validates each frame, and drops fields the
  page does not draw (the Home Assistant door entity and the serial port).
  A slow viewer skips frames instead of queueing them. Leaving the page closes
  the browser stream while the blackbox stays connected. The sensor's processing thread runs close to capacity on its Pi, so
  Lugn asks for 5 frames/s and every 8th point (`?max_fps=5&point_step=8`),
  about a tenth of the overhead of the sensor's own page; a sensor that predates
  these options ignores them and streams at full rate.
- **Settings.** The form is built from the sensor's `GET /api/v1/config`
  (keys, ranges, units) and saved with `PUT /api/v1/config`, so ranges are
  defined once, in the sensor. The sensor validates the whole request before
  it applies anything and rejects unknown keys. Lugn sends only changed keys.
- **Recalibration.** Changing geometry or motion settings makes the sensor
  learn its background again; the page asks for confirmation first, and while
  it relearns the sensor's quality is not `CERTAIN`, which Lugn already maps
  to `unknown` rather than empty.
- **Count correction.** −1, +1 and Nollställ write the sensor's ledger through
  `/api/manual`. As with "Sätt till 1 person", Lugn's own presence state
  still follows MQTT.

These actions are typed capabilities (`presence.getSensorConfig`,
`presence.updateSensorConfig`, `presence.recalibrate`, `presence.setCount`) and
use the panel's session, same-origin and CSRF checks. They are not exposed on
the Hub dashboards. The prelight and confirmed-occupancy path stays on MQTT
and does not depend on this page.

## STL27L role

The STL27L path may provide:

- occupancy
- person count
- possible pre-entry signal
- door/passage context
- last reliable position
- movement direction / trajectory when reliable
- sensor health
- source/session/sequence information

Raw LiDAR processing belongs in the sensor side, not inside lighting or music logic.

## Stillness is not absence

For a people-counting / tracking model:

> No motion is not equivalent to an empty room.

A stationary user must not disappear merely because there has been no movement event.

Likewise:

> Unchanged person count is not evidence that the sensor is dead.

Heartbeat/health and count changes are different observations.

## Immediate physical behavior

Confirmed transition to empty can trigger immediate physical actions:

- lighting off
- music pause

There should not be a long grace period before the room visibly shuts down.
By default there is none. An optional short exit grace (below) lets a quick
trip out of the room pass without lights and music following it.

## Exit grace and chime

Both live in **Inställningar → Närvaro → Utgång och ljud** (the page appears
with `presenceControl.baseUrl`), are saved next to
the lighting intent (`<state>.presence-feedback.json`) and apply without a
restart. They sit between the sensor's MQTT adapter and the engine.

- **Exit grace** (`exitGraceSeconds`, 0–600, default 0). When the sensor
  reports confirmed empty after a confirmed occupied, the engine is told only
  after this many seconds. If the sensor reports occupied first, the engine
  never hears about the exit, so lights do not flicker and music does not
  pause and resume. A repeated empty report does not extend the wait. `unknown`
  cancels it and is forwarded: unknown never shuts a room down, and the next
  confirmed empty starts a new wait. Entry, prelight, count corrections and the
  first report after a restart are never delayed. Changing the setting re-times
  a wait that is already running from its original start. Presence itself
  therefore still reads occupied during the wait. The wait is its own state,
  `presence.exitPending` (`startedAt`, `until`), set when the wait starts or is
  re-timed and cleared by the next presence report. The control panel shows it
  as "Rummet verkar tomt" with a countdown (on the server's clock, so a wrong
  browser clock does not matter), a banner with a progress bar on the Närvaro
  page, and "släcker snart" on the Hub displays. Engine diagnostics record
  `presence.exit_pending`.
- **Chime** (`chime.enabled`, `entry`, `exit`, `volume`, `style`). A short,
  quiet two-note blip (rising for entry, falling for exit) played from
  BrunoCAM. Three styles: `glass` (soft bell-like blip, the default), `soft`
  (rounder, more muted) and `tick` (short and dry). Every style is scaled to the
  same peak, so a style change does not change the loudness, and moving the
  volume or picking a style on the page plays it at once.
  It follows what the sensor reported, not the grace, so it still confirms an
  exit that Lugn has not acted on yet. A higher person count is an entry and a
  lower one an exit, so it also answers when the room stays occupied. It is
  silent for `unknown` (the count is not compared across one), for the first
  report after a restart, and for repeats. The audition buttons play the
  volume currently on screen, saved or not.

The chime runs in its own `aplay` process, started after the engine has been
given the event, so playback cannot delay lighting. All voices are rendered at
startup, so an event only scales one to the volume (about 2 ms on the Pi) and
starts `aplay`; the sound begins 20 ms of silence after the device opens. Blips closer than 1.5 s
apart are dropped, never queued. Optional
`presenceFeedback.audioDevice` in `config.json` names the ALSA device
(`aplay -L`); without it the system default is used. A failing player is
logged at most once every five minutes and never affects presence.

## Continuity after leaving

Logical context remains for a configurable period.

Example:

    occupied
      -> confirmed_empty
      -> lights OFF immediately
      -> music PAUSE immediately
      -> scene + overrides + media context remain remembered

If the user returns shortly:

    restore effective scene
    restore remembered media context
    continue same room continuity

If confirmed absence lasts long enough:

    the visit's continuity ends (room session and media context expire
    according to their policies)
    selected scene and light adjustments stay
    next entry brings the room back the way it was left

A short bathroom break should therefore not be treated as returning home hours
later, but lighting never changes only because time passed. The configured
default scene applies when there is no remembered lighting at all.

## Decay only from trustworthy absence

Decay timers should normally begin from confirmed_empty, not from unknown.

An `unknown` sample between two `confirmed_empty` samples does not count as a
second exit: it must not extend the continuity deadline or reset the music
resume window. A real exit is based on the last confirmed room state, so
`occupied -> unknown -> confirmed_empty` still starts one.

Sensor tracking loss must not cause:

- clearing overrides
- starting a new room session
- unwanted Spotify autostart on rediscovery
- shutting down a monitor while someone is watching or playing

After a restart, remembered lighting is restored however long Lugn was down,
but its positive light output waits for a fresh confirmed occupied event.
After the continuity deadline, intent that is off everywhere is safe to
reassert while presence is unknown.

## Last known position

Track separately:

- current position, if reliable
- last reliable position
- last seen timestamp

If the sensor last saw a person enter a desk area and then tracking becomes uncertain, that may remain useful context.

It is evidence, not permanent truth.

## Prelight

Prelight is separate from confirmed occupancy.

Desired behavior:

    possible entry -> preview the on-lights of the remembered light only
    confirmed entry -> apply the remembered light, including explicit off states
    preview OFF -> keep the temporary output until entry is confirmed or the
                    existing maximum duration expires
    no confirmation by timeout -> restore the physical state observed before prelight

Prelight shows what a confirmed entry will apply: the selected scene with its
adjustments (or the configured default scene while that is still pending), so
arrival changes nothing on the lamps already previewed. It switches with as
little fade as each lamp allows: a 0.1 s Home Assistant transition and no WLED
crossfade. Lamps running a Govee effect or zone mode wait for the confirmed
entry. When nothing is remembered, prelight uses the Vardagsljus preset. It
must never use a static target list that can turn on a light excluded by that
scene. The prelight snapshot gives current device observations precedence over
remembered desired state, and timeout restoration is sent even when the preview
receives no device feedback. Occupancy and explicit user intent take over only
after any restore already in flight completes, then reconcile the final scene
so an old restore cannot leave the room off.

Prelight must not:

- start music
- increment person count
- clear manual overrides
- pretend occupancy is confirmed

In addition, prelight is suppressed when Home Assistant explicitly reports
away, when the room is occupied, when the active scene requests all
configured lights off, when every light it would turn on was switched off by
hand, or when a configured room light is already on. Prelight is not limited
by the time of day. The exact gate is reported in the runtime diagnostics.

## Shelly radar next to the doorway sensor

A Shelly Presence Gen4 added to Home Assistant can be read next to the STL27L
doorway sensor, to judge whether it is worth keeping. Lugn only listens to it:

```json
"homeAssistant": {
  "shellyPresence": {
    "occupancyEntity": "binary_sensor.shellypresence_<id>_room_belaggning",
    "objectsEntity": "sensor.shellypresence_<id>_room_upptackta_objekt"
  }
}
```

`objectsEntity` is optional. Without `shellyPresence` nothing below exists.

- **Which sensor Lugn acts on.** Both are read all the time; only one reaches
  the engine (lights, music, display power). Choose on every Hub's
  Inställningar page, **Närvaron styrs av** (STL27 or Radar), saved in
  `<lighting intent path>.hub-settings.json` as `presenceSource`. The default
  is STL27. A change hands the engine the new sensor's latest report at once.
  The doorway sensor's approach signal (prelight) still comes from the STL27L:
  a radar cannot replace it. The count correction ("Jag är här", "1 person")
  talks to the doorway sensor, so it is offered only while STL27 is chosen.
- **Radar cooldown** (`radarCooldown`, **Radarn: släck efter**, 0–600 s,
  default 30). While the radar is the sensor in use, its "empty" waits this
  long before the engine hears it, with the same countdown as the exit grace;
  it replaces the exit grace (it does not add to it) and a radar that sees
  someone again cancels it. The STL27 keeps using the exit grace above.
- **Two bubbles.** Hem draws the doorway sensor's count and, next to it, the
  radar's (0, a count, a dot when it sees someone without a count, `?` when
  unknown). The sensor Lugn acts on has an accent ring. **Visa radarns
  närvaro** (`radarBubble`) hides the radar's bubble.
- **Comparison log.** Every report of either sensor is appended to
  `<lighting intent path>.presence-comparison.jsonl` (one JSON line each:
  `t`, `source`, `state`, `count`; moved to `.1` past 4 MB), whichever sensor
  is in use. Read it with

  ```sh
  npm run build
  node scripts/presence-compare.mjs <lighting intent path>.presence-comparison.jsonl [hours]
  ```

  It prints how often the two agree, which one saw someone first and which one
  let go first (with the median lead, in seconds), and which one was alone and
  then took it back: "falskt tänd" is a sensor that said occupied while the
  other said empty and then returned to empty, "falskt släckt" the reverse.
  Differences shorter than 2 s are counted as simultaneous and credit nobody.
  Which of the two is right is not known to the log: a sensor that says empty
  alone and is then followed by the other was right; one that takes it back
  alone was probably wrong.

## Future computer-intent inference

Presence alone should not mean "turn the monitor on."

A future experimental intent layer may combine:

- desk-zone information
- movement toward desk
- last reliable position
- recent keyboard/mouse activity
- PC lock/idle state
- fullscreen/media/game context

Mouse/keyboard activity remains a reliable fallback for waking the display.

Trajectory-based prewake is explicitly optional and should not be required for the core system to work.
