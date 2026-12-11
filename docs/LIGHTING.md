# Lighting

## Where to look

The sections to open instead of the whole file:

- [Goals](#goals) — what lighting must guarantee
- [Scenes](#scenes) — room-wide presets, including dedicated WLED CCT white strips
- [Monitor light bar on native firmware (lamp15)](#monitor-light-bar-on-native-firmware-lamp15), [Cleverio LB100 strip on native firmware](#cleverio-lb100-strip-on-native-firmware) — lights Lugn drives directly over UDP, the LB100's device details; [the bar's wireless dial](#the-wireless-dial-a-whole-room-control) as a whole-room control
- [Music-reactive light](#music-reactive-light) — the rear and the LB100 moving with the rhythm: modes, tuning per lamp, timing, choosing per scene and situation
- [Automatic entry policy](#automatic-entry-policy) — confirmed entry at any hour, the `away` gate, when temporary prelight is suppressed
- [Lighting control modes](#lighting-control-modes) — `respect_manual` (default) and `enforce`
- [Scene definitions](#scene-definitions), [Scene application](#scene-application) — scene names, what selecting a scene does
- [Fade curves](#fade-curves) — which curve each light's fades follow, and who times them
- [Manual adjustment after scene application](#manual-adjustment-after-scene-application), [Where manual control can come from](#where-manual-control-can-come-from) — how overrides are recognized and kept
- [Leaving the room](#leaving-the-room) — what happens on confirmed empty
- [Fast path](#fast-path) and [Prelight](#prelight) — latency-critical code path and prelight
- [Measurement](#measurement) — timing instrumentation, and [what each lamp's report time contains](#lamp-response-paths)
- [Explicit RGB and return to white](#explicit-rgb-and-return-to-white) — `rgb` versus `colorTemperature`
- [Outward-facing window light](#outward-facing-window-light) — `windowLighting`: dusk, quiet hours, Christmas season
- [Govee app effects](#govee-app-effects) — handoff to the [Govee effects companion](GOVEE-EFFECTS.md)

Lighting is one of Lugn's most latency-sensitive and user-visible domains.

## Goals

- light should appear immediately when needed for entry/navigation;
- lights should turn off immediately when the room is confirmed empty;
- selected scenes should reliably reach their target state;
- manual adjustments should be respected;
- short absence should not destroy carefully adjusted state;
- the behavior must remain understandable and debuggable.

## Scenes

The runtime adds these room-wide presets for the configured light targets:

| Preset      | Current behavior                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------- |
| Helt släckt | All configured lights off.                                                                         |
| Mysljus     | Accent lights at 12% and 2700 K; ceiling light off. WLED is 18%.                                   |
| Vardagsljus | Accent lights at 55% and 2700 K; ceiling light off. WLED is 61%.                                   |
| Filmkväll   | Accents at 6% and 2700 K; ceiling/front light/Cleverio bar off; monitor backlight on. WLED is 12%. |
| Fokus       | All configured lights on at 100% and 4000 K. WLED is 100%.                                         |
| Musik       | Follows the playing track's artwork colours; see [Dynamic lighting](DYNAMIC-LIGHTING.md).          |
| Dynamisk    | Adapts to computer activity, room and music; see [Dynamic lighting](DYNAMIC-LIGHTING.md).          |

Vardagsljus keeps the ceiling lamp off even after it has been edited: a saved or
newly saved Vardagsljus has its ceiling entry, including any Govee zones or
effect, replaced with OFF. A zoned ceiling lamp (the Govee H60A6) lights its
main panel whenever it is powered on, so a ring-only setting still lit the whole
lamp. On restart, the Vardagsljus baseline is corrected before Lugn can
resume it. Explicit manual overrides are preserved.

Musik and Dynamisk are the built-in fallbacks (accents at 35% and 2400 K, or
40% and 2700 K; ceiling off) until the dynamic controller has something to
follow. They replace the former Party preset.

Map the WLED CCT white strip as a normal Home Assistant light, for example:

```json
"lighting.wled_cct": "light.wled_cct"
```

The built-in room presets include every configured light target, so the WLED
strip follows the same scene at 0% for Helt släckt, 18% for Mysljus, 61% for
Vardagsljus, 12% for Filmkväll, and 100% for Fokus. The WLED entity must expose
color-temperature support in Home Assistant for its scene color temperature to
be applied. When WLED is active in a scene, its configured brightness gets a
6-point increase, capped at 100%; if brightness is omitted, Lugn starts at
12%. Helt släckt is unchanged. For any scene with active lights and an
explicit color temperature, Lugn synchronizes every active light (power not
explicitly off) to the most common Kelvin value among active scene entries
(ties use the first value in scene order), clamped to the installed room's
common 2700–6500 K range. This keeps room CCT synchronized: an external
per-light color-temperature change is reconciled back to the shared value, and
an explicit color-temperature adjustment applies to every active light in the
current scene. Power and brightness overrides keep their existing behavior.
Dashboard-created and edited presets use the same Kelvin synchronization when
saved and loaded. Active entries with no temperature inherit the scene's shared
Kelvin; a preset with no active temperature defaults to 2700 K. This completion
does not repeat WLED brightness boosts or change OFF entries. Legacy applied
presets also gain missing Kelvin on restart while preserving their applied
brightness and existing manual temperature, rather than applying newer edits.

Every active scene correction includes its desired Kelvin, even when only
brightness differs from the last reported state. In HA's Tuya integration a
brightness-only command can select a cached colour mode and hue after a white
command has physically succeeded. Including `color_temp_kelvin` explicitly
selects white mode. This applies to scene transitions, retries and enforcement;
OFF commands still contain no colour or brightness fields.
Kelvin readback is accepted within an inclusive 1% of the requested value
(2700 K accepts 2673–2727 K). Confirmation, convergence, retries, enforcement,
and prelight completion share this tolerance. Reported Kelvin remains visible
unchanged, and the requested Kelvin remains the goal. Brightness readback is
accepted within an inclusive two percentage points (55% accepts 53–57%) to
allow HA/device quantization. The actual readback remains visible while the
exact requested brightness remains the goal. This same rule is used for
command feedback, convergence, retries, enforcement and dashboard confirmation.
Reports within the window are treated as feedback, including small physical
adjustments; after the pending-command window, a brightness change outside
that window is a manual override in normal control mode. Successive small
changes cannot move the window away from the desired value. Power feedback
and pending-command intent comparisons remain exact.
Custom scenes should specify their own WLED brightness and color temperature
when the strip should stay on.

### Dedicated WLED CCT white strips

A PWM CCT strip has a separate white-channel level in addition to master and
segment brightness and color temperature. Home Assistant can expose only
`color_temp` for this hardware, hiding the white-channel level. A strip can
therefore report `on` with normal brightness while its white channel is zero.
Older HA WLED integrations leave that channel unchanged when setting brightness
or color temperature. Newer integrations restore it on color-temperature
commands, but brightness-only and power-only commands can still retain it.

For a dedicated white-only WLED with exactly one segment, opt into direct
control under `homeAssistant` while keeping its existing light mapping:

```json
"entities": {
  "lighting.wled_cct": "light.brunos_rum_wled"
},
"wledCct": {
  "lighting.wled_cct": {
    "baseUrl": "http://192.168.10.184",
    "segmentId": 0
  }
}
```

Use the WLED device's own address, not Home Assistant's address. `segmentId`
defaults to 0. Lugn must be able to reach that address. The mapping is empty by
default; normal HA lights keep their existing transport. Restart Lugn after
enabling it. This mode requires a single white+CCT segment (`lc & 7 == 6`);
RGB strips, missing segments and multi-segment devices are rejected before
writing. Keep WLED's RGB-derived auto-white/CCT options disabled for a dedicated
white strip. This mode owns steady white light and selects the Solid effect.

Commands for these targets use WLED's JSON API. One ON update enables master
and segment power, restores segment and white-channel levels to 255, and sets
master brightness and CCT. A color-temperature-only update preserves the
effective brightness; an explicit ON can recover a zero white channel. OFF and
brightness zero disable master power without erasing white or CCT settings.
No Home Assistant credentials are sent to WLED.

WLED state is read on HA light events and every 30 seconds while the adapter
has subscribers. A write reads the state first, unless the strip returned it
(a write's answer or such a read) within the last 2 s; a write that does not
answer clears it. The steps of a dial turn therefore cost one request each. Observed brightness includes master, segment and white-channel
levels. A zero white/segment level while powered ON is treated as a channel
fault (unavailable), preserving the desired scene for normal bounded recovery
rather than installing a manual zero-brightness override. Deliberate master
power OFF and ordinary nonzero brightness changes retain the existing manual
control rules. Recovery still obeys occupancy/home-away gates and retry limits;
polling itself never writes. A new availability loss grants one fresh bounded
recovery window even after a long-running scene; repeated unavailable feedback
does not reset those limits. Device-reported values confirm commands, not
physical light output. CCT follows HA's nominal 2000–6535 K mapping; WLED's
8-bit quantization is matched back to the last requested Kelvin value when
the reported code agrees.

### Monitor light bar on native firmware (lamp15)

The Yeelight monitor light bar (`lamp15`) can run its own native firmware
(UDP control with a status reply, and realtime rear frames). Lugn then
drives its front white and rear RGB directly over UDP, with the same logical
targets as before. Both targets stay mapped in `homeAssistant.entities`: those
stock-firmware entities are the fallback while the native firmware does not
answer (a reset in the first 30 s after an update boots stock firmware: the
native firmware confirms itself after 30 s of healthy running).

```json
"lamp15": {
  "front": { "target": "lighting.yeelight_monitor_front" },
  "rear": { "target": "lighting.yeelight_monitor_back" }
}
```

Optional settings and defaults:

- `host` (optional IPv4): the address tried first. Without it, and whenever
  the lamp stops answering where it was, Lugn broadcasts a status request on
  UDP 21325 (to 255.255.255.255 and each interface's subnet broadcast) and
  follows the lamp to its new address. With several answering bars it keeps
  the current one, else `host`, else the lowest address, and logs the choice.
- `discover` (true): `false` uses `host` only.
- `pollMs` (5000): status poll. Two missed polls followed by a search that
  finds nothing, or an unanswered command (300 ms, one retry, one search),
  switch both targets to the Home Assistant entities;
  they first report `unavailable`, so the change is a recovery and never a
  manual override. A later reply switches back the same way and the engine
  re-applies the scene.
- `front.transitionMs`, `rear.transitionMs` (500): the lamp's own fade for
  ordinary commands, eased in and out by firmware 1.1.0 and later (see
  [Fade curves](#fade-curves)); `immediate` commands (entry prelight) use 0.
- `front.minPermille` (1), `front.maxPermille` (1000), `front.gamma` (2.2):
  Lugn's brightness is linear light, as for other lights; the firmware's
  permille already applies gamma 2.2, so 1 % is the dimmest stable glow and
  12 % is about 12 % of full light (369 permille). Below 100 permille the
  firmware lights only the warm bank by design. `gamma: 1` sends the
  percentage straight through instead.
- `rear.maxBrightness` (100): light at Lugn's 100 %, for the solid colour and
  for streamed frames. A colour temperature on the rear is shown as that white
  tint.
- `rear.flip` (true): the wire starts at the right end as mounted.
- `rear.multiColour` (`automatic`): spread one accent colour as a gentle,
  still three-tone gradient. `automatic` does it for colours Lugn picks itself
  (Dynamisk), `always` also for scene and hand-set colours, `off` never.
- `boot`: firmware runtime settings pushed when Lugn first reaches the lamp
  and after every reboot (uptime going backwards), by the firmware's parameter names:
  `profile` (`name`, `dither`, `dither_floor`, `dither_max`, `rise_ms`,
  `fall_ms`, `tick_hz`, and `fade`: `smooth` or `linear`, firmware 1.1.0),
  `calib`, `front` and `back` parameters. The lamp keeps
  them in RAM only.
- `music`: see below.
- `dial`: the wireless dial, see below.

State comes from the status reply (target values, so a fade reads as its end
point). Values Lugn sent read back exactly; a clamped colour temperature reads
back as the one requested. A change made by another client on the LAN shows up within one poll as an external change.

From firmware 1.2.0 the status reply also carries operating information
(PROTOCOL.md "0x84 status reply", bytes 30-35): the reset reason, the board
ADC, the free heap and the dial's event counter, so Lugn needs no HTTP for
them. Older replies (30 bytes) still work; the new values are then unknown.
Lugn decodes them, and the RSSI (byte 24, also on older firmware); what the
board ADC measures is not known (a steady raw ~115), so it is not read as a
temperature. Lugn does not read `GET /ops`.

#### The wireless dial: a whole-room control

The bar's wireless dial (the "puck") reaches the lamp, and firmware 1.2.0
sends each event as a 0x85 datagram to every client that asked for its status
in the last 30 s; Lugn's status poll keeps it one. Lugn takes events only from
the lamp it uses, drops the second copy of each (deduplicated on the event
counter) and never replays a missed one: a jump in the counter, in an event or
in a status reply (counted once it has stayed ahead for 1 s), is only counted.
The lamp itself does nothing with the dial. Lugn turns it into whole-room
actions through the capability layer, as a physical remote (`actor
physical_remote`, id `lamp15-dial`, source `lugn.dial`), so every action is a
human one with the same override and hold rules as a Hub tap. `layout` picks
what the knob is. `music` (the default) makes it a volume knob:

| Gesture                     | Action                                                                                        | Capability                           |
| --------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------ |
| Turn right / left           | The music player's volume, `volumeStep` (2) percentage points per detent, kept within 0-100 % | `music.setVolume`                    |
| Press                       | Pauses what plays, else plays. It waits `doublePressMs` (300 ms) for a second press first     | `music.pause` / `music.play`         |
| Double press                | Next track                                                                                    | `music.skipTrack` `{ step: "next" }` |
| Long press                  | `longPressScene` (Dynamisk), as below                                                         | `lighting.activateScene`             |
| Press and turn right / left | Every light that is on, brighter or dimmer: the `lights` layout's turn, below                 | `lighting.setMany` `{ brightness }`  |

The player is `musicTarget`, else the first configured one. A turn starts from
the volume the dial set within the last 2 s, else the reported one, and sends
its first click at once and the clicks after it at most every 100 ms; a press
decides between play and pause the same way, so a second press before the
player has reported the first one still toggles. On the computer input the
press and the next track go to the desktop player
([COMPUTER § Previous, next and seek](COMPUTER.md#previous-next-and-seek)), and
whether it plays is that player's playback, not the receiver's. Without a player, or with an
unavailable one or one that reports no volume, the Hub says so and nothing is
sent; a refused command (a source that cannot skip, say) shows as a note on the
Hub. The music policy treats every dial command as a human one, like the Hub's
volume buttons.

The `lights` layout makes it a light knob:

| Gesture                     | Action                                                                                                                                                                                                                                                      | Capability                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Turn right / left           | Every light that is on, `brightnessStep` (5) percentage points brighter or dimmer per detent, kept within 1-100 %                                                                                                                                           | `lighting.setMany` `{ brightness }` |
| Press                       | Any light on: Helt släckt (`scene.all_off`); otherwise `pressScene` (Dynamisk). While browsing: selects the highlighted scene at once                                                                                                                       | `lighting.activateScene`            |
| Long press                  | `longPressScene` (Dynamisk), also when it is already the scene: a new revision takes every light back from manual changes (a press reaches Dynamisk too)                                                                                                    | `lighting.activateScene`            |
| Press and turn right / left | Browses the scenes in the Hub's order (Mysljus, Vardagsljus, Filmkväll, Fokus, Musik, Dynamisk, then other scenes by name), one per `sceneDetentsPerStep` (2) detents, wrapping, without selecting; Helt släckt and the sleep scene are left out. See below | `lighting.activateScene`            |

A light counts as on when Lugn wants it on (or, without an intent, reports it
on) and it is not unavailable; the outward-facing window light is never
counted or dimmed, and neither is the bar's rear light while the screen
ambilight or the music artwork stream runs on it (a brightness override on the
rear would count as setting it by hand and stop the ambilight). A turn is the
same request as a lamp slider on the Hub, for every lit light at once
(`lighting.setMany`): it becomes a brightness override on each light (Dynamisk
then leaves the light as it is until a scene, or Dynamisk again, is selected)
and never switches a light on or off. `lighting.adjust` is not used because it
starts from the reported brightness, which lags behind a fast turn: the dial
starts from the value it set itself within the last 2 s. A turn event's
`step` is its signed detent count: ±1 for a slow turn, ±2 or ±3 on a fast one
(seen on the bar), counted up to 5; the gesture gives the direction. A press
may carry a step (it reads −1) and is a press all the same.

A turn's first click goes to the lights at once; while the knob keeps turning,
the clicks since the last change go out at most every 80 ms (about 12 changes
a second), and a quiet 80 ms ends the turn, so the next click is immediate
again. The lights wait only for the Hubs: each view is handed to the Hub
streams first (it waits for nothing else) and the light change follows once it
is on its way, at most 20 ms later. A light change's engine work is
synchronous and would otherwise hold the Hubs' bytes back (measured on a
desktop: 0.2 ms from datagram to the Hub sockets instead of 1.8 ms, more on
the Pi). A turn's changes (reason `Wireless dial turn`) carry their own short
fade instead of each lamp's usual one, `turnFadeMs` (100 ms, about one change
interval), so the steps blend into a smooth ramp while the light still keeps
up with the knob: lamp15 and LB100 fade for that long, WLED gets it as `tt` in
its 100 ms steps, and Home Assistant (Govee lights included) as `transition`,
at least 0.1 s. A lamp without fade control switches at once. `turnFadeMs: 0`
sends turns `immediate`, as the entry prelight is sent. Scenes the dial
selects keep their usual fades.

Lamps take a new value at that rate without a backlog: the lamp15 bar, the
LB100, WLED strips and Govee lights through Lugn's Govee companion each send
one command at a time per light and skip any that a newer one has replaced
before its turn, so at most one stale value is in flight. Home Assistant
lights have no queue in Lugn: each change is its own service call on the one
WebSocket, in order, so the last one wins. What stays is each path's own
round trip, which Lugn cannot shorten: Home Assistant's call to the device
(and the device's transition), and for Govee the companion's cancel request
before every write.

`lighting.setMany` exists for the dial's speed. One `lighting.set` per light
made the engine publish its state twice per light before the lamps were even
asked (each publication validates and copies the state and runs every
subscriber: dynamic lighting, the rear light, persistence, the Hub streams), so
on the Pi one turn over seven lights held Lugn for about 0.9 s and the clicks
piled up into 40 % jumps. `lighting.setMany` sets each light exactly as
`lighting.set` does, with the same overrides and commands, but publishes once
for the whole batch: 1 publication instead of 14 before the lamps are asked
(measured in `tests/room-dial.test.ts`; the synchronous part went from about
19 ms to 2-4 ms on a desktop). Each lamp's own answer is still one publication
when it arrives, and that is now the dial's main cost: turning steadily at 12
changes a second over seven lights makes about 170 publications a second,
which kept a desktop's event loop about a quarter busy, almost all of it the
engine handling lamp feedback (state validation about a third, scene
reconciliation about two fifths). On the Pi a long, fast turn can fill the
event loop; the dial then slows down by itself (late timers send more clicks
at once) rather than queueing. During a prelight `lighting.setMany` falls back
to one change after another.

Press-and-turn browses like iDrive, starting from the current scene, or from
either end when the current scene is not in the strip (the first event enters
it there). Every `sceneDetentsPerStep` detents (a fast event's ±2 or ±3 count
as that many) move the highlight one scene, but at most one scene per event
and per 100 ms; detents beyond that are dropped rather than saved, so a fast
spin never runs ahead of the strip, and a turn back starts the count again.
With the default 2, the first detent shows the strip on the current scene.
Nothing is selected while the knob moves; the highlighted scene is selected once the knob has been still for
700 ms, or at once with a press. A browse that ends on the current scene
selects nothing, and a plain turn drops the browse. A long press did not come
through in the first field session, so nothing depends on it alone: a press in
a dark room also selects Dynamisk. Scene selections run one at a time, in
order, and are answered once committed, like the Hub's. Each action is logged
as `lamp15 dial: <gesture> -> <action>`, and each event as how long it took
from its datagram to the Hub streams, for example `lamp15 dial: right +1
brightness on 2 Hub streams: decided 0.4 ms, written 0.9 ms after the
datagram` (decided: handed to the display server; written: on its way to the
sockets; `held` counts a slow Hub's stream that keeps it until it drains).
Once a turn has sent nothing for 1 s, one line gives each light's time from
the change being sent to the lamp's matching report, median/longest over the
changes it answered and answered/sent, and the lights that answered none:
`lamp15 dial: turn feedback desk 30/50 ms (9/12), govee_table 230/410 ms
(4/12); no feedback: bed`. It uses the lamps' own reports; a lamp that skipped
a replaced value answers fewer than it was sent. Lamps on Lugn's own firmware
report with their reply to the command, so their time is Lugn's queue plus one
UDP round trip, not the end of the fade.

Every Hub that is open shows what the dial does
([UI § The dial on the Hub](UI.md#the-dial-on-the-hub)): the volume the turn
sets with what is playing, the brightness (the mean of the lit lights after
the click, not their lagging reports) with the number of lights, the scene
strip while browsing, and a short note for a press or long press.

```json
"lamp15": {
  "dial": {
    "enabled": true,
    "layout": "music",
    "volumeStep": 2,
    "doublePressMs": 300,
    "brightnessStep": 5,
    "sceneDetentsPerStep": 2,
    "turnFadeMs": 100,
    "pressScene": "scene.dynamic",
    "longPressScene": "scene.dynamic"
  }
}
```

All settings are optional and default as shown; `musicTarget` (a music
target such as `music.room`) defaults to the first configured player.
`volumeStep` is 1-10 and `brightnessStep` 1-25 percentage points per detent,
`doublePressMs` 150-800 ms, `sceneDetentsPerStep` 1-4 (1 is the most
sensitive), `turnFadeMs` 0-400 ms. `enabled: false` turns the actions off
(Lugn still counts the events). A missing scene is logged and ignored.

#### Rear light: music and accent gradients

While music plays in the room, the rear shows the artwork of the current
track as a calm, moving light, streamed as DRGB16 (linear 16-bit) frames at
`music.fps` (25) with a 2 s timeout, so a stopped Lugn leaves the lamp on its
solid colour within 2 s. The artwork is read in OKLab: near-black, near-white
and grey pixels do not vote; up to five distinct colours keep their
left-to-right place in the cover and a share of the bar by the square root of
their area. The cover's character picks the motion:

| Cover                                 | Look                                                                  |
| ------------------------------------- | --------------------------------------------------------------------- |
| Monochrome or grey                    | warm (or slightly tinted) glow, breathing 7 % over 14 s               |
| One colour                            | three nearby hues, slowly drifting                                    |
| Duotone                               | two poles breathing against each other, soft moving boundary          |
| Vivid or high contrast (neon on dark) | gradient with two soft glints crossing in 26-34 s and a faint shimmer |
| Soft, pastel or many colours          | slowly drifting gradient (23 s and 37 s periods)                      |

With the mode `album` (the default) nothing follows the beat and the
largest change between frames is under 2 % of full light; the other modes
are in [Music-reactive light](#music-reactive-light). Tracks cross-fade over 2.5 s; a pause settles to a still gradient
at `music.pausedLevel` (0.45) of the light; a gap shorter than 8 s keeps the
look; when the music stops the rear fades back to its solid colour and the
stream ends. The light follows the rear's own Lugn brightness
(`music.brightness`, 1), so scenes and night dimming apply.

Music mode only runs while Lugn has the rear on, the native firmware answers
and no other sender streams (a screen ambilight that already streams keeps
the lamp). It steps aside while the room is
confirmed empty, during `music.excludeScenes`, when the rear's colour was set
by hand, and when switched off: `music.enabled` (true) in the configuration,
or the Hub setting "Bakljuset följer musiken". Turning the rear off ends
Lugn's stream with the fade at once. `music.speed` (1) and `music.intensity`
(0.7) scale the motion.

The accent gradient (`rear.multiColour`) uses the same stream as a still look,
refreshed twice a second.

#### Rear light: the screen ambilight, decided by Dynamisk

The desk computer's screen ambilight can ask Lugn whether it should run on the
rear, and with which preset. Lugn answers on the display server:

```json
"lamp15": {
  "ambilight": { "tokenEnv": "LUGN_LAMP15_AMBILIGHT_TOKEN" }
}
```

`GET /api/lamp15/ambilight` with `Authorization: Bearer <token>` (the
variable's value, at least 16 characters; a missing variable stops startup)
answers `200 {"ambilight":"off"|"cinema"|"gaming","reason":"<short>"}`
(plus `under`, below, when `lb100.ambilight` is set). A
missing or wrong token gets `401 {"error":"unauthorized"}`, compared in
constant time; other methods get 405; without `lamp15.ambilight` the path is a 404. The request needs the `Host` the display server accepts (its `publicUrl`
host) and no query string, like every display route. The `display` section is
required.

The decision, checked in this order:

| Situation                                                                          | Answer        | Reason                            |
| ---------------------------------------------------------------------------------- | ------------- | --------------------------------- |
| The scene is not Dynamisk (`adaptive`)                                             | `off` at once | `not_dynamic`                     |
| The Musik mode (`dynamic: music`)                                                  | `off` at once | `music_mode`                      |
| Room confirmed empty                                                               | `off` at once | `room_empty`                      |
| The rear is off in Lugn                                                            | `off` at once | `rear_off`                        |
| A person set the rear by hand                                                      | `off` at once | `rear_set_by_hand`                |
| A game is in front (unlocked, full screen or not)                                  | `gaming`      | `game_fullscreen` / `game`        |
| Dynamisk's cinema: full-screen or tiled video (also while a viewing hold keeps it) | `cinema`      | `fullscreen_media`, `tiled_media` |
| Anything else                                                                      | `off`         | `nothing_on_screen`               |

A new answer must hold for `enterMs` (3000) before it is given, also between
`cinema` and `gaming`; `cinema` or `gaming` ends only after the reason has
been gone for `leaveMs` (15000), so a pause or an alt-tab does not flap the
lamp. The "at once" rows end a request immediately. Music in the room under
Dynamisk keeps the artwork look above, unless a film or game wins.

While `cinema` or `gaming` is answered, Lugn's own rear stream steps aside and
Dynamisk sets the rear's solid colour underneath to 1 % at 2200 K (as an
automatic change, never a manual one; the rear must be one of
`dynamicLighting.targets`), so if the computer stops streaming the
lamp falls back to almost nothing within its 2 s timeout instead of a bright
accent. Every change of the answer is logged as
`screen ambilight: <answer> (<reason>)`, and Dynamisk's decision carries the
`screen` cue it follows.

**The LB100 under the desk.** The same answer can put the LB100 strip on the
screen ambilight too. It is one zone under the desk, so it shows one colour
sampled from the picture; which part of the picture is set per preset:

```json
"lb100": {
  "ambilight": { "cinema": "bottom", "gaming": "average" }
}
```

| Mode       | Colour                                                           |
| ---------- | ---------------------------------------------------------------- |
| `off`      | the strip keeps Lugn's own light (default for both presets)      |
| `bottom`   | the bottom quarter of the picture (`under_band` in the client)   |
| `average`  | the whole picture                                                |
| `weighted` | the whole picture, weighted towards the bottom                   |
| `top`      | the bar's own top edge measurement (follows what the rear shows) |

While the preset has a mode, the strip is on in Lugn, nobody set its colour
by hand and its address is known, the answer carries
`"under":{"mode":"bottom","host":"192.0.2.137"}`; otherwise `"under":null`.
The client then streams DRGB16 to the strip next to the rear (2 s timeout, so
it falls back to Lugn's colour when the client stops). It moves more slowly
than the rear and keeps its summed drive on one side of the strip's supply
step (see [Music-reactive light](#music-reactive-light)). `lb100.ambilight`
needs `lamp15.ambilight`.

The dashboard presents these presets as its primary controls. Other scenes
from configuration can still be exposed, but only the listed room presets
have these built-in room-wide definitions.

### Cleverio LB100 strip on native firmware

The Cleverio LB100 RGBCW strip (`lighting.cleverio_bar`) runs Lugn's own
firmware (`agents/linux/ambilight/firmware-lb100/`, its `PROTOCOL.md` is the
wire contract). Lugn drives it directly, as it drives the lamp15 front: white
and colour over binary UDP control on port 21326 with the status reply as the
ack, state from status polls, realtime frames on port 21324. There is no Home
Assistant entity and no fallback: the target must **not** be mapped in
`homeAssistant.entities`, and scenes, control modes, Dynamisk and the Hub name
it like any other light.

```json
"lb100": {
  "target": "lighting.cleverio_bar",
  "host": "192.0.2.137"
}
```

Optional settings and defaults:

- `host` (optional IPv4), `discover` (true): as for lamp15. The configured
  host is tried first; when it does not answer, Lugn broadcasts a status
  request on the control port and follows the strip to its new DHCP address.
- `mac` (optional, `aa:bb:cc:dd:ee:ff`): the strip's station MAC. Firmware
  0.1.25+ appends it to every status reply (58 bytes) and broadcasts that
  status frame as an announce every 30 s and right after joining Wi-Fi. With
  `mac` set, Lugn moves to the sender of a matching announce at once, keeps
  only matching strips from a search, and ignores a reply from another strip
  at the old address. This works even while the strip has stopped receiving
  broadcasts (a known firmware issue): the announce goes out from the strip.
  Without `mac` an announce counts only from the current address.
- `announcePort` (21327, or `false`): the UDP port Lugn listens on for the
  announces; the socket is shared (`SO_REUSEADDR`), so a probe can listen too.
- `controlPort` (21326), `streamPort` (21324), `httpPort` (80).
- `pollMs` (5000): status poll. Two missed polls followed by a search that
  finds nothing, or an unanswered command (300 ms, one retry, one search),
  report the light `unavailable`; an unanswered command fails as
  delivery-unknown. The next reply brings it back as a recovery.
- `infoPollMs` (60000, at least 10000): `GET /info` for the device details
  below, with a 2 s timeout; also right after first contact and every reboot.
- `transitionMs` (500): the strip's own fade for ordinary commands;
  `immediate` commands (entry prelight, Dynamisk's instant steps) use 0.
- `curve` (absent): `linear`, `smooth` or `smoother` sent with every command;
  absent leaves the firmware's default (`smoother`, the premium curve). A
  command mid-fade continues from the current value and speed either way.
- `brightness.minPermille` (1), `brightness.maxPermille` (1000),
  `brightness.gamma` (2.2): Lugn's brightness is linear light, the firmware's
  permille is perceptual, mapped as for the lamp15 front (12 % is 369 ‰).
- `boot.calib`: calibration pushed with `POST /calib` when Lugn first reaches
  the strip and after every reboot, by the firmware's key names (`period`,
  `d0_*`, `cap_*`, `total_cap`, `floor`, `split_on`, `split_off`, `gamma`,
  `wb_*`, `lum_cw`, `lum_ww`, `cold_k`, `warm_k`, `lum_norm`, `knee_lo`,
  `knee_hi`, `blend`, `blend_k`, `blend_gain`, `dither*`, `stream_max`,
  `stream_tau`). `warm_k`/`cold_k` (2700/6500 when absent) also bound the
  colour temperature Lugn sends. `boot.preferStreamSource` (IPv4) is pushed as
  `prefer`: that realtime sender takes over the strip at once.

Mapping: a colour temperature is a WHITE command (permille + kelvin, clamped to
the strip's white points); an RGB colour is a COLOR command with the gamma
undone into a linear 16-bit direction; off is OFF, which also ends a stream
Lugn itself sent in the last 3 s (another sender's stream is left alone). A
brightness-only change keeps the current white or colour; with nothing known
yet the strip keeps its own last values. State comes from the status reply's
targets (a fade reads as its end point); values Lugn sent read back exactly,
others are converted back (a raw drive from another client reads as on, mode
unknown).

**Reboots.** Settings and the light are RAM only on the strip. A `boot_id`
in a status reply other than the last one, or in `/info` (which then asks for
a status poll at once), means it restarted: Lugn reports the light
`unavailable`, pushes `boot.calib`, reads `/info`, and the engine re-applies
the scene as a recovery, never a manual change.

**Realtime.** `Lb100Controller.sendFrame` streams linear light (three channels
as DRGB16, five R, G, B, CW, WW as RGBCW16, or an LED strip's 3 × n frame as
its mean) while the strip answers, is on, and no other sender streams; after
the frame's timeout (1-10 s) the strip fades back to its own state. Lugn
streams to it only for the beat ([Music-reactive light](#music-reactive-light));
Dynamisk drives it with ordinary commands, and the desktop ambilight streams
to it directly, as its own one-zone light under the desk
([above](#rear-light-the-screen-ambilight-decided-by-dynamisk)) or as
`lugn-ambilight --target wled`.

**Device details.** The panel overview (`GET /ui/api/overview` and its event
stream) carries `deviceInfo`, keyed by Lugn device id; the panel shows it under
Belysning → "Om enheterna". For the LB100:

| Field                  | Meaning                                                           |
| ---------------------- | ----------------------------------------------------------------- |
| `kind`                 | `"lb100"`                                                         |
| `deviceId`, `host`     | Lugn device id; the address it answers at (null until found)      |
| `mac`                  | station MAC from the status reply (0.1.25+), else the configured  |
| `link`                 | `native`, `down` (missed polls) or `unknown` (before contact)     |
| `lastStatusAt`         | epoch ms of the last status reply                                 |
| `lastAnnounceAt`       | epoch ms of the last announce from this strip                     |
| `streamLive`           | a realtime stream drives the strip                                |
| `ownStream`            | that stream is Lugn's own (sent within 3 s)                       |
| `reachable`            | answers status requests now                                       |
| `lastSeenAt`, `infoAt` | epoch ms of the last status reply or `/info`; of the last `/info` |
| `firmware`, `uptimeS`  | e.g. `"0.1.19"`; seconds since boot                               |
| `bootId`               | random per boot                                                   |
| `resetReason`          | 0 power-on, 1 reboot, 2 watchdog, 5-10 crash                      |
| `rssiDbm`              | Wi-Fi signal                                                      |
| `confirmed`            | the running image is confirmed (a reset keeps it)                 |
| `temperatureC`         | chip temperature (the controller board, next to the drivers)      |
| `temperatureMaxC`      | highest since boot                                                |
| `thermalState`         | over-temperature guard: 0 normal, 1 derated (30 % cap), 2 off     |
| `thermalScalePermille` | the guard's output scale                                          |

Every field but `kind`, `deviceId`, `link`, `reachable` and `ownStream` may be null: before first
contact, or on firmware without that reading (0.1.18 has no guard fields).

## Music-reactive light

The monitor bar's rear and the LB100 can move with the music's rhythm: on the
beat grid, with the kicks, snares and hi-hats, never with an instantaneous
level, so nothing shimmers with a bass line. Two display modes (`spektrum`,
`niva`) show the spectrum and the loudness instead, smoothed. All analysis runs outside the
lamps: `lugn-audio` (agents/linux/ambilight) on the computer that plays the
music finds the beat grid (tempo, next beat, bar position, confidence) and
discrete events, and sends them to Lugn as LGAU v2 datagrams (UDP 21330;
analysis, wire format and engine in [lugn-2/MUSIC-LIGHT](lugn-2/MUSIC-LIGHT.md)).
Lugn only adds motion to the look a lamp already has; it never turns a lamp
on, and a missing or silent computer leaves every lamp on its calm look.
Music that plays on the WiiM directly (Spotify Connect) does not pass the
computer, so there is no grid and the lamps stay calm.

```json
"musicReactive": {
  "senders": ["192.0.2.20"],
  "speakerDelayMs": 110,
  "defaults": { "lighting.cleverio_bar": "puls" },
  "scenes": { "scene.party": { "lighting.cleverio_bar": "fest" } },
  "situations": {
    "music": { "lighting.yeelight_monitor_back": "snurr" },
    "cinema": { "lighting.cleverio_bar": "album" }
  },
  "lamps": {
    "lighting.yeelight_monitor_back": {
      "intensity": 0.8,
      "rotation": { "offset": 0.25, "direction": -1, "beatsPerTurn": 8 }
    }
  }
}
```

Without `musicReactive` Lugn opens no port and nothing follows the music.
`port` (21330), `senders` (IPv4 list, empty: anyone on the network; a
stranger can at most make a lamp pulse), `supplyStep` (0.135). The keys of
`defaults`, `scenes`, `situations` and `lamps` must be the lamp15 rear target
or the LB100 target.

| Mode (Hub name)        | Look                                                                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `album` (Albumfärger)  | the calm look as it is; nothing follows the music (default)                                                                                     |
| `andas` (Andas i takt) | breathes with the beat: 8 % dimmer between beats, 12 % before the downbeat, full on the beat                                                    |
| `puls` (Mjuk puls)     | rests at 90 %, a soft swell (+25 %) on each beat or kick, half a beat long; the snare a faint warm accent                                       |
| `trummor` (Trummor)    | rests at 85 %; kick: a flash from the bar's ends inwards; snare: the artwork's accent colour in the middle; hi-hat: faint sparkles              |
| `snurr` (Snurr)        | the artwork gradient turns along the bar, one turn per two bars, in a short step on every beat; the next colours on the downbeat                |
| `fest` (Fest)          | rests at 75 %; the next artwork colour on every beat, a flash on the kick, a chase, sparkles, a burst on a drop; scaled by the section's energy |
| `hihat` (Hi-hat)       | rests at 90 %; sparkles with the hi-hats and other short high sounds, on the sixteenths, and a faint lift with each                             |
| `spektrum` (Spektrum)  | rests at 45 %; the band levels along the bar, bass in the middle and highs at the ends, in the artwork's colours; the LB100 follows the bass    |
| `niva` (Nivå)          | rests at 45 %; a level meter from the middle outwards with the loudness, with a falling peak marker; the LB100 follows the loudness             |

Layers that follow the grid fade out over 2 s while the computer is unsure of
it, and back in when it is sure again; drum layers then take the events as
they come. Weak or off-grid kicks (a bass note) light nothing. While no
datagram arrives for 300 ms, or the computer says silent, every mode fades
to the calm look over a second. A one-zone lamp (the LB100) plays the same
modes reduced to one colour: a wave or chase becomes a swell, a turn moves
the colour through the palette.

**Tuning per lamp** (`lamps.<target>`, all optional): `delayMs` (below),
`intensity` (1, 0..2: scales every layer and the resting dip), `maxBoost`
(0.5: never more than 50 % above the calm look), `minLevel` (0.3: never
under 30 % of it), `saturation` (1) and `hueShiftDeg` (0) for the colours a
mode adds (not the calm look), `rotation` (`offset` 0..1 along the bar,
`direction` 1 or −1, `beatsPerTurn`) for the turning modes,
`halfTimeAboveBpm` (140; 0 = never: faster music counts half time, so a beat
layer pulses on the bar's 2 and 4, the snares in drum and bass, and drums on
the beats between light nothing in that layer), and `modes`:
per mode, `rest` and its layers by name: their numbers (`amount`,
`attackMs`, `decayMs` or `decayBeats`, `quantize`, `minStrength`, `width`,
`loudness` (0..1: the loudness scales the layer), `tint`, `peak`, …),
`triggers` (`beat`, `downbeat`, `offbeat`, `kick`, `snare`, `hat`, `note`,
`drop`), `colour`, `curve`, `from` and `effect`; the layer names are in
`src/core/music-light/modes.ts`, e.g.
`{"puls": {"layers": {"swell": {"amount": 0.2, "triggers": ["hat"]}}}}`.
A name the mode lacks adds a layer and then needs an `effect` (`swell`,
`breathe`, `accent`, `step`, `sparkle`, `wave`, `chase`, `rotate`,
`spectrum`, `level`). `musicReactive.modes` does the same for every lamp; a
lamp's own `modes` win.

**Timing.** The computer stamps every event and beat with its own clock;
Lugn maps that clock onto its own (the fastest datagram over 5 s sets the
offset, so network jitter never moves a beat) and draws each lamp
`delayMs` after the music left the computer: the speaker's delay after the
computer's output minus the lamp's own latency. Unset, `delayMs` is
`speakerDelayMs` (0) − 15, never below 0. The grid is predicted, so a flash
on the beat lands on it even with no delay; drum events arrive about 20 ms
after the computer played them, so with a delay under that a drum flash is
late by the difference. The computer measures what it sends to the optical
output; the WiiM's delay after that is not yet measured.

**Which mode.** First match wins: the Hub setting ("Bakljuset i takt med
musiken", "Ljuset under bordet i takt"; "Som scenen" passes on), then
`situations` while the scene is Dynamisk (Musik counts as `music`, else
Dynamisk's situation `desk`, `lounge`, `cinema` or `unknown`), then `scenes`
by scene id, then `defaults`, else `album`. A change is logged as
`beat profile <target>: <mode> (<from>)`. A mode change cross-fades over
0.6 s.

**The rear** follows the music only in its music look (artwork while music
plays, [above](#rear-light-music-and-accent-gradients)) and under the same
conditions; the mode works on the artwork gradient and its colours, with
frames every 16 ms while it moves.

**The LB100** takes the colour or white Lugn set as its base (Dynamisk's music
colour, a scene's colour) and streams the mode over it (frames every 10 ms,
1 s timeout); its colours come from the playing artwork, or from the base
colour's neighbouring hues. It streams only while datagrams arrive, the
strip is on and answers, the screen ambilight does not use it, the room is
not empty and nobody set its colour by hand; on a white base the white
channels swell and the mode's colours replace part of the white. When the
music stops the light fades out over a second and the stream ends; the strip
times out onto the same colour. Starts and stops are logged as
`LB100 beat stream on|off (<reason>)`.

**The supply step.** The LB100's power supply steps up about 50 % in light
when the summed linear drive of its five channels rises through about
`supplyStep` and falls back only well below. A pulse across that range would
jump at random beats, so the stream stays on one side: while low it is capped
at 0.85 × step until the wanted sum passes 1.2 × step, while high it is held
at least at 0.75 × step until the wanted sum falls under 0.45 × step. The
screen ambilight on the strip uses the same guard.

## Automatic entry policy

Confirmed entry activates the current/default lighting scene at any hour,
including 03:00. Automatic occupied-entry scene reconciliation is suppressed
when Home Assistant explicitly reports the resident away.
Unknown home status does not count as away. Manual dashboard scene/light
requests remain available while away. Confirmed-empty light-off remains active
regardless of home status.

If room entry was blocked by `away`, clearing that gate to `home` or `unknown`
reconciles the occupied room immediately. It does not wait for another count
change from the room sensor. An explicitly selected all-off or sleep scene
continues to apply its configured values on entry. Nighttime does not block
confirmed-entry lighting, device recovery or convergence retries.

Temporary prelight lights what a confirmed entry would light, with the
remembered brightness and colour and with (near) no fade, at any hour.
It is suppressed when the room is occupied, any configured light is already
on, the current scene requests every configured light off (all-off or sleep),
or the home-presence entity reports away. Lights the resident switched off by
hand (a retained activation hold or an external OFF override) are left out
of the prelight, and when nothing is left the prelight is suppressed as
`explicitly_off`. This prevents an entry hint from turning on additional
lights when the room already has a usable scene or was darkened on purpose.

## Lighting control modes

Lights default to `respect_manual`: external power/brightness changes become
overrides once ordinary command convergence finishes. For a light that is
never adjusted externally, set its semantic ID to `enforce` in `config.json`:

```json
"lightingControlModes": {
  "lighting.cleverio_bar": "enforce"
}
```

Every key must be a configured light (`homeAssistant.entities` or the `lb100`
target). Restart Lugn after
changing configuration. Saved desired values remain intact; select a scene
to replace any older overrides. This setting is opt-in and also works for other
lights; it does not depend on the Cleverio entity name.

In `enforce` mode, external observations update the actual state but do not
replace the desired state with manual overrides. Explicit Lugn scene and light
requests still set a new goal. After the usual bounded convergence attempts,
Lugn checks every 30 seconds and starts another bounded attempt for each
enforced light that still differs. Attempts continue until feedback confirms
the current goal, including OFF for a confirmed-empty room and unavailable
lights. Each batch retains the normal three-delivery limit; repeated mismatching
feedback cannot trigger unbounded rapid retries. Converged lights receive no
periodic commands. Automatic retries wait for an active transport call to finish,
even when state feedback arrives before its response. Explicit new goals can
still supersede an older command.

Home-away gating, restored intent waiting for confirmed occupancy, and active
temporary prelight still apply. Explicit power commands exempt only their
affected targets from automatic activation gates; OFF can always converge.
After restart, remembered ON targets still wait for confirmed occupancy unless
explicitly controlled in the new process. Confirmed-empty OFF enforcement retains the
remembered scene for a later return. Other lights keep their ordinary retry
budgets and manual overrides.

## Scene definitions

Configured scene names may include:

- Desk
- Cozy
- Movie
- Focus
- Clean
- Sleep

A scene should be data, not hardcoded control logic.

A scene primarily defines explicit per-device properties such as:

- power
- brightness
- color temperature
- color

Avoid making continuous adaptive-lighting mathematics a requirement for the first version.

## Scene application

When a scene is explicitly selected:

- clear relevant lighting overrides;
- create a new scene revision;
- dispatch commands immediately;
- verify observed state;
- retry devices that have not reached their target;
- retry unavailable devices at the normal retry interval instead of waiting
  until the convergence deadline;
- in the default `respect_manual` mode, stop retries at the convergence deadline or after three total delivery
  attempts per light and scene revision;
- default convergence window is 60 seconds, with a 2-second retry interval;
- surface devices that still fail as degraded/unreachable.

A later device recovery starts a fresh bounded convergence attempt for that
device only. It must not clear another light's retry count or degraded status;
a new scene or confirmed room entry starts a fresh room-wide attempt.

Home Assistant `unknown` and `unavailable` light states invalidate the last
observed values and mark the device unavailable. A later valid state restores
availability and starts a fresh convergence attempt. Home Assistant feedback
does not include Lugn command IDs, so values matching a command superseded in
the last 10 seconds are treated as delayed feedback while a different current
scene value is desired; older or unrelated values can still become manual
overrides.

Turning a scene light on includes its effective brightness and color
temperature, even if those values were observed before the light switched off.
An off light's remembered attributes do not prove what its next turn-on will
restore.

While a current command is pending, mismatching Home Assistant feedback for
its requested properties is treated as intermediate device state rather than
a new manual override. This protection ends when the command is confirmed or
its feedback deadline expires. Explicit Lugn user adjustments remain effective
during convergence. External adjustments become overrides after convergence as
before; during a pending command, unidentified external changes to its requested
properties cannot be distinguished from partial device feedback. Home Assistant's
`context.user_id` is not sufficient to resolve this ambiguity, because its
[REST service calls](https://github.com/home-assistant/core/blob/dev/homeassistant/components/api/__init__.py)
and WebSocket `call_service` frames also use the authenticated connection's
context. Partial
feedback from the final delivery attempt does not reset the retry budget;
complete feedback can still confirm that attempt and clear degraded status.
One case counts as recovery instead: the adapter could not confirm delivery
of the latest command (for example Home Assistant was unreachable), and the
report shows every property that command would change still at the value
observed before it was issued. The light did not move, so the report is not
partial feedback; it starts a fresh bounded convergence attempt, which sends
the current scene again. Any other value, including one between the old and
new level, stays partial feedback for the pending command and never becomes a
manual override, and once the light has reported such a value a later return
to the old one no longer counts: somebody may have set it back. A command that
only changes the colour mode (RGB to colour temperature or the reverse) at an
unchanged brightness has no property to compare, so it waits for the ordinary
retry triggers. This recovery is granted once per light and scene revision
until feedback confirms a command for that light, so an endpoint that fails
every call cannot turn repeated unchanged reports into unbounded retries.

## Fade curves

Lugn shapes only the fades it times itself: the lamp15 rear stream and
Dynamisk glides. An ordinary command leaves the fade to the light, which
follows its own curve. `immediate` commands (entry prelight) never wait for any
fade.

| Light and path                                                            | Timed by                                                                        | Curve                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lamp15 front white and rear solid colour, native firmware 1.1.0 and later | the lamp: `front.transitionMs`, `rear.transitionMs` (500 ms); 0 for `immediate` | Smooth ease in and out (smoothstep from rest) in the firmware's perceptual brightness, in mired for white and per channel for the rear. A command during a fade continues from the shown value, at its current speed when it moves on in the same direction. `boot.profile.fade: "linear"` restores linear ramps. Firmware 1.0.x: linear ramps. |
| lamp15 rear stream (music, accent gradients)                              | Lugn, frame by frame                                                            | Lugn cross-fades its stream (track changes over 2.5 s, the start and end of a look) with smoothstep; the lamp's own cross-fade back to its solid colour when a stream ends or times out follows the firmware curve.                                                                                                                             |
| Dynamisk glides, any light                                                | Lugn: about a dozen ordinary commands per glide                                 | A gentle ease (linear blended with 35 % smoothstep) in a gamma 2.2 brightness space, in mired for white ([DYNAMIC-LIGHTING](DYNAMIC-LIGHTING.md#smooth-transitions)). Each step is an ordinary command, so lamp15 fades between steps with its own curve and keeps moving across them.                                                          |
| Dedicated WLED CCT strips                                                 | the strip's own transition setting                                              | WLED's own crossfade; Lugn sends `tt: 0` only for `immediate`.                                                                                                                                                                                                                                                                                  |
| Other lights, including lamp15 on stock firmware                          | Home Assistant or the device                                                    | The integration's or device's own; through Home Assistant Lugn sends `transition: 0.1` only for an `immediate` turn-on.                                                                                                                                                                                                                         |

## Manual adjustment after scene application

Example:

    Cozy baseline:
      ceiling = on 60%
      desk    = on 30%
      strip   = warm

User turns desk light off externally.

Effective state becomes:

    ceiling = on 60%   [scene]
    desk    = off      [override]
    strip   = warm     [scene]

Lugn must not immediately "repair" the desk light back on.

If the user only changes desk brightness, power and color may remain scene-owned.

## Where manual control can come from

Manual/external behavior is not limited to Lugn's UI.

A change may come from:

- a physical button
- IKEA / vendor application
- Home Assistant
- a Bluetooth app
- another Matter controller
- a voice system
- a direct device interaction

If Lugn observes the resulting state and it cannot be attributed to a pending Lugn command, it can become an override.

An explicit user `power: true` command from the dashboard is allowed even while
presence is `confirmed_empty`. That light stays on until the user turns it off
or a new confirmed occupancy cycle begins. This exception does not infer room
occupancy and does not allow automatic presence-driven scenes to turn lights on
in an empty room. Brightness or color adjustments alone never turn a light on.

## Leaving the room

On confirmed empty:

    immediately turn physical lights off

But keep logical state:

    current scene
    per-property overrides
    continuity metadata

A return restores the prior effective scene and overrides, after a short break
and after a long absence alike. Selecting a scene replaces older overrides.

## Fast path

Entry/prelight should have the shortest possible code path:

    normalized sensor event
      -> minimal decision
      -> lighting command dispatch

Persistence, dashboards, diagnostics, and complete scene reconciliation happen afterward.

Prelight batches state-stream publication during its synchronous kickoff, so
every selected scene light starts its adapter request before history validation
and dashboard notification. Ledger updates, feedback attribution and policy
checks remain synchronous. The batch is flushed before waiting for any adapter;
later user actions publish normally, and lamp reports as described below.

The engine validates its initial full state once. Each published update then
validates its changed domains with the same domain schemas, without rechecking
unrelated room history.

Lamp reports publish at most about once per 100 ms
(`reportPublicationIntervalMs` in the runtime): a report publishes at once when
nothing was published for 100 ms, otherwise at the end of that interval,
together with every report that arrived meanwhile. Any other publication that
comes first carries them. The engine acts on each report when it arrives
(confirmation, overrides, retries); only the state stream and its subscribers
wait. A lighting publication clones and validates the lighting domain, the
command ledger and diagnostics (about 190 kB of state live) and wakes every
subscriber. On the Raspberry Pi 3 that cost more than a lamp's round trip: a
dial turn sent eight changes every 80 ms and got eight reports back, each
publishing on its own, and the event loop fell 100–500 ms behind, which
delayed the next sends for every lamp as well as the reports. Published data is still cloned to isolate stream history
and subscribers from later mutations.

## Prelight

Prelight should prioritize "I can see where I am going" rather than perfect scene fidelity.

It may use a small subset of critical lights with immediate transitions.

Once entry is confirmed, Lugn can apply the full effective scene.

## Measurement

Instrumentation should distinguish:

- sensor -> engine arrival
- decision time
- engine -> adapter dispatch
- device feedback latency
- full observed convergence

This makes perceived delay diagnosable instead of anecdotal.

Presence entry, confirmed-empty off and prelight dispatch every lighting command
before the event's state publication runs, so history cloning and UI
notification never delay the first or last lamp. Scene, routine and retry
paths still publish each command before its transport, which lets a newer
intent veto it. `npm run bench:lighting` replays seeded workloads through the
real engine and adapters against simulated MQTT and Home Assistant; see
[the latency report](optimization/lighting-latency-report.md).

### Lamp response paths

Per lamp, the time from a change being sent to the lamp's matching report (measured live on the Raspberry Pi 3, December 2026):

| Lamp                                      | Path                                                     | The report is                                                                          |
| ----------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `yeelight_monitor_front`/`_back` (lamp15) | Lugn UDP to the native firmware                          | the lamp's reply to the command: about 11 ms of network and firmware, the rest is Lugn |
| `cleverio_bar` (LB100)                    | Lugn UDP to the native firmware                          | the reply to the command, about 6 ms of network and firmware                           |
| `wled_cct`                                | Lugn HTTP to WLED (`homeAssistant.wledCct`)              | WLED's answer to the write, 12–25 ms per request                                       |
| `govee_table`, `govee_strip_2`            | HA `govee_light_local` (LAN UDP from HA)                 | HA's state after the lamp's own status reply; the lamp takes about 300 ms to show it   |
| `govee_ceiling` (H60A6), `desk` (H600D)   | HA Matter; Govee companion for effects and vendor colour | HA's Matter report; HA answers the call after the Matter command, about 150–180 ms     |

A report is not the moment the light changes. Lamp15, the LB100 and WLED
apply a command when it arrives, so their report time is close to it. A
Govee LAN lamp changes when HA's UDP command arrives, about 20 ms after Lugn
sends it, well before its report.

Every Govee target with companion capabilities goes through one queue per lamp
(`GoveePresetLightingAdapter`): drain the companion (about 3 ms), the HA call,
then any vendor write. A queued step that a newer one replaced is skipped. The
ceiling and the H600D also took a cloud colour write after every command,
which held the queue for hundreds of milliseconds; it is now sent only when
the colour changes ([GOVEE-PRESETS](GOVEE-PRESETS.md#h600d-static-color-after-an-app-effect)).
Going around HA to the Govee LAN API would save about 20 ms per command
([earlier comparison](GOVEE-PERFORMANCE.md#comparable-static-command-benchmark))
and is not used.

After `npm run build`, `node scripts/benchmark-prelight.mjs` measures the first
and last request starts for seven scene lights with populated runtime history.
It uses an isolated in-memory adapter and does not contact devices. Its results
measure engine dispatch overhead, not MQTT delay or visible lamp response.

## Explicit RGB and return to white

`LightingValues` accepts either `rgb: [red, green, blue]` (integer channels
0–255) or `colorTemperature` in Kelvin. Requesting both is invalid. RGB presets
are explicit configuration for known color-capable targets; a dedicated WLED
CCT mapping rejects RGB. HA lights with RGB, RGBW, RGBWW, HS or XY capability
use HA's existing `rgb_color` conversion. Static room lighting has no effect
loop; the optional Govee companion below sends app scene definitions to devices
that run their own animations.

A Party preset can mix RGB accent lights with dim white-only lamps. It is never
selected automatically on installation. Selecting a white scene clears RGB
intent and sends its Kelvin mode explicitly, even if a cached Kelvin attribute
happened to have the desired number while the lamp was in RGB. White presets also
remember Kelvin for their off lamps, so a later manual ON restores white rather
than a lamp's old Party color. Explicit all-off followed by manual ON uses the
configured/default white intent, not stale Party RGB. Observed color modes,
ownership, command confirmation and restart persistence retain this distinction.
RGB feedback allows at most two units of device quantization per channel;
persistent intent and concurrent-edit comparisons remain exact.

Example color entry in a manually selected configured scene:

```json
{
  "id": "scene.party",
  "name": "Party",
  "lighting": {
    "lighting.color_accent": {
      "power": true,
      "brightness": 45,
      "rgb": [170, 40, 255]
    },
    "lighting.white_strip": {
      "power": true,
      "brightness": 15,
      "colorTemperature": 2700
    }
  }
}
```

## Outward-facing window light

An optional window light follows the selected scene's colour but uses its own
fixed brightness and daylight and presence rules. Configure it with the
onboarding wizard or in `config.json`:

```json
"windowLighting": {
  "target": "lighting.window_strip",
  "presenceMode": "home",
  "brightness": 55,
  "maxSunElevation": 0
}
```

The target must be mapped in `homeAssistant.entities`. `presenceMode` is
`room`, `home`, or `always`. Unknown home presence is treated as home. The
light is permitted when Home Assistant's `sun.sun` elevation is at or below
`maxSunElevation` (degrees); lower values wait for a darker sky. Until the
first valid sun observation it stays off; a temporary loss retains the last
valid elevation. Helt släckt and the sleep scene still switch it off.
Existing RGB and white scene modes apply; simultaneous
independent RGB and white channels are not provided. Restart after changing
configuration. Dedicated WLED CCT mappings cannot be used as window lights.

### Brighter at dusk

`twilight` makes the window brighter while the sky is still light, where a dim
lamp disappears, and lets it fall back to `brightness` in darkness:

```json
"windowLighting": {
  "target": "lighting.window_strip",
  "presenceMode": "always",
  "brightness": 40,
  "maxSunElevation": 6,
  "twilight": { "brightness": 90, "brightElevation": 0, "darkElevation": -8 }
}
```

At or above `brightElevation` the lamp uses `twilight.brightness`, at or below
`darkElevation` it uses `brightness`, and between them it moves linearly in
steps of 5. A brightness set by hand wins until the next scene. A running Govee
effect rotation receives the new level together with its next step.

### Quiet hours: dark late at night, lit again at dawn

By default the window stays lit all night, until the sun is up. `quiet` keeps it
dark in the small hours instead:

```json
"windowLighting": {
  "target": "lighting.window_strip",
  "maxSunElevation": 6,
  "quiet": { "from": "23:30", "resumeElevation": -8 }
}
```

From `from` (Europe/Stockholm, `HH:MM`, after midnight is fine) the window and
its seasonal switches are off. In the morning they come back as soon as the sun
is **rising** and has reached `resumeElevation` (degrees, default `-8` or
`maxSunElevation` if that is lower; it may not be above `maxSunElevation`). From
there everything is as without `quiet`: the lamp follows the scene, presence
and twilight levels until daylight puts it out. The quiet period ends at noon
at the latest.

- The direction comes from the `rising` attribute of `sun.sun`; without it Lugn
  compares the last two elevation readings. Until the direction is known the
  window stays dark, which can only delay a morning start.
- The start time needs no sun event: Lugn checks it every 30 seconds.
- Quiet hours only ever switch the window off. They do not light it outside the
  schedule above, and Helt släckt and the sleep scene still win.
- As with daylight, switching the window on by hand during quiet hours does not
  stick; it is put out again on the next check.
- Restart after changing configuration.

### Season: Christmas loop and decorations

`seasonal` adds a yearly period in which the window runs a Govee app-effect loop
and on/off decorations follow the same schedule:

```json
"homeAssistant": { "switches": { "switch.window_candles": "switch.smart_plug" } },
"windowLighting": {
  "target": "lighting.window_strip",
  "brightness": 50,
  "seasonal": {
    "from": "11-20",
    "to": "01-13",
    "brightness": 65,
    "twilight": { "brightness": 95 },
    "intervalSeconds": 600,
    "effects": [
      "Classic Christmas",
      "Christmas red, green and white",
      "Breathing red",
      "Candy Cane",
      "Reading",
      "Christmas red, green and gold",
      "Breathing green",
      "Santa Hat",
      "Winter Twilight",
      "Still red and green"
    ],
    "switches": ["switch.window_candles"]
  }
}
```

`brightness` and `twilight` inside `seasonal` replace the window's own levels
during the season, for example to keep a strip visible beside candle arches in
the same window. Each is optional, and the ordinary value applies when it is
left out. A `twilight` given here replaces the whole ordinary one, so repeat any
elevations that differ from the defaults.

Dates are `MM-DD` in Europe/Stockholm, both inclusive, and may wrap the new year.
Effect names come from the lamp's own catalog through the
[Govee preset companion](GOVEE-PRESETS.md); names it does not offer are skipped,
and with fewer than two the window behaves as an ordinary window light.

While the season is active and the window is permitted to light:

- the loop replaces the scene's colour or effect in **every** scene, including
  Dynamisk, and the clock picks the effect it starts on;
- Helt släckt, sleep, daylight, presence rules, switching the lamp off by hand
  and external effect control still win;
- a colour chosen by hand replaces the loop until a scene is selected;
  brightness chosen by hand keeps the loop running at that level;
- colour temperature changes made through other lamps do not reach the window;
- a failed effect leaves the lamp lit and is requested again after one minute,
  backing off to ten minutes while it keeps failing.

The season is never saved with the lighting intent. When it ends the window
returns to the scene's own colour or animation.

#### Choosing calm effects

The example loop was picked by watching each effect on an H612A strip at full
brightness. All but Reading are [extra effects](GOVEE-EFFECTS.md#extra-effects-other-models-and-colours),
which the companion configuration must define:

| Name                           | Source model and effect | Colours replaced     |
| ------------------------------ | ----------------------- | -------------------- |
| Classic Christmas              | H70C1 Classic Christmas |                      |
| Christmas red, green and white | H7020 Christmas B       |                      |
| Christmas red, green and gold  | H702A Christmas         |                      |
| Candy Cane                     | H7020 Candy Cane        |                      |
| Santa Hat                      | H61D3 Santa Hat         |                      |
| Winter Twilight                | H70C4 Winter Twilight   |                      |
| Breathing red                  | own Mother's Hug        | all to `ff0000`      |
| Breathing green                | own Mother's Hug        | all to `00ff00`      |
| Still red and green            | own Watermelon          | `ff5149` to `ff0000` |
| Reading                        | own Reading             |                      |

The H612A catalog's own Christmas A and B move quickly with dark gaps, which can
read as colour blinking from outside and makes the strip look dimmer. A long
`intervalSeconds` keeps changes between effects rare; a twilight brightness step
waits for the next change of effect.

Seasonal `switches` must be mapped in `homeAssistant.switches`. They are on
whenever the daylight, scene and presence rules above permit light; switching
the window lamp itself off does not affect them. Each change is repeated until
the switch reports it. A hand toggle after that stands until the next change,
although a Lugn restart applies the schedule again. A switch that was
unreachable is set when it returns. At the end of the season Lugn sends one OFF
and then leaves the switch alone, so the plug can be used for something else.

## Govee app effects

The optional [local Govee effect companion](GOVEE-EFFECTS.md) adds Home Assistant
effect selectors and an explicit per-lamp handoff from static room control.
