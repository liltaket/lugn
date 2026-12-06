# Dynamic lighting: Musik and Dynamisk

Two room presets follow live context instead of holding one fixed look. Both are
ordinary scenes with a `dynamic` marker. The scene's own lamp values stay its
**fallback look**, and the room returns to that look whenever there is nothing
to follow.

| Preset   | `dynamic`  | Follows                                                                                              |
| -------- | ---------- | ---------------------------------------------------------------------------------------------------- |
| Musik    | `music`    | The artwork of the track that is playing.                                                            |
| Dynamisk | `adaptive` | The computer (full screen, idle, locked), the room, the music colours and the cover of a Steam game. |

Musik replaces the former Party preset. While nothing plays it shows its own
scene definition, so give it the animations you want for that case in the preset
editor (the editor keeps the `dynamic` marker). A saved `scene.party` is turned
into `scene.music` ("Musik") when the preset file is loaded and is written back
under the new id on the next ordinary save, with its lamps and Govee rotation
intact. If a saved `scene.music` already exists, both are left as they are.

Dynamisk is **exploratory**. Its rules are deliberately small and every
decision carries a reason, so they can be tested and tuned against real use
before they grow.

## Configuration

The modes need to know what each lamp is for. Roles are configured, never
guessed from names. Without `dynamicLighting` the two presets behave like any
other static scene.

```json
"dynamicLighting": {
  "targets": {
    "lighting.desk": "desk",
    "lighting.front_light": "front",
    "lighting.govee_strip_2": "accent",
    "lighting.monitor_backlight": "accent",
    "lighting.wled_cct": "decor"
  },
  "computerDeviceId": "desktop"
  }
```

| Role        | Meaning                                                               |
| ----------- | --------------------------------------------------------------------- |
| `main`      | A large white light that should be on only while working at the desk. |
| `desk`      | Task light over the desk; on only while working there.                |
| `front`     | Everyday functional light, on except while watching.                  |
| `accent`    | Colour-capable lamps that follow the music.                           |
| `decor`     | White-only decoration; it dims and warms but never takes a colour.    |
| `backlight` | Bias light behind the monitor, steady white.                          |

A lamp with no role is left to the scene and the room engine. Use that for a
lamp that something else already governs, such as the window light, or a
lamp you never want these modes to touch.

Optional tuning (defaults shown):

| Key                   | Default  | Meaning                                                                                                       |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `computerDeviceId`    | only one | Computer in `mqtt.computers` whose activity is used.                                                          |
| `idleAfterMs`         | `300000` | Idle time before the desk counts as empty (30 s–1 h).                                                         |
| `settleMs`            | `4000`   | How long a new situation must hold before lamps follow.                                                       |
| `cinemaBrightness`    | `6`      | Accent brightness during full-screen video or games.                                                          |
| `musicBrightness`     | `70`     | Accent brightness when the music colours lead.                                                                |
| `minChangeIntervalMs` | `5000`   | Shortest spacing between two commands to one lamp.                                                            |
| `gameCovers`          | `true`   | Let a Steam game's cover colour the accent lamps.                                                             |
| `dayCurve`            | on       | Dimmer and slightly warmer towards night and in the early morning; see [Time of day](#time-of-day).           |
| `viewing`             | on       | How long the room stays dark in each context; see [Staying dark](#staying-dark-context-dependent-hysteresis). |
| `glide`               | on       | Lamps fade between looks instead of jumping; see [Smooth transitions](#smooth-transitions).                   |
| `plexFilm`            | **off**  | Your Plex film in the room makes a cinema; see [A film from Plex](#a-film-from-plex).                         |

Every target must also be a mapped light in `homeAssistant.entities`, and
`computerDeviceId` must be listed in `mqtt.computers`.

With several computers, [context fusion](CONTEXT-FUSION.md) can choose the
computer instead (`contextFusion.mode: "active"`); `computerDeviceId` stays the
choice when fusion is off and the fallback when it has no primary device.
`active` requires `dynamicLighting` and a placed profile for every computer; see
[Configuration](CONTEXT-FUSION.md#configuration).

## Musik

1. A music player reports `playing` on a trusted observation.
2. Lugn takes the artwork the dashboards already show for that track (Home
   Assistant, or the computer's Spotify/inline artwork). It makes no new
   network request.
3. JPEG and PNG artwork is decoded and reduced to up to three vivid,
   well-separated colours (hue buckets weighted by saturation and brightness;
   saturation is raised and value set to full, because lamp brightness is set
   separately). Monochrome, near-black and undecodable artwork, and WebP/GIF,
   give no colours.
4. `accent` lamps, in a stable order, take those colours at `musicBrightness`.
   All accent lamps share the cover's dominant colour; only a second colour within 40° of hue is used as variation, and a distant one is dropped (no invented hues). Other lamps
   keep the scene's values.
5. A new track recolours the lamps. Changes below a visible difference are not
   sent again.
6. When playback stops, or the track has no usable colours, each lamp the
   mode drove returns to the scene's own definition, including any Govee
   animation. Only those lamps are touched: a lamp a person has adjusted, a
   lamp under external control, the window light and lamps the scene does not
   include are left as they are. A refused release is retried every 10 s.

## Dynamisk

The computer's observed state (the same Linux desktop agent used elsewhere)
selects one situation:

| Situation | When                                                                                                                   | `main`, `desk` | `front`     | `accent`                                          | `decor`     | `backlight` |
| --------- | ---------------------------------------------------------------------------------------------------------------------- | -------------- | ----------- | ------------------------------------------------- | ----------- | ----------- |
| `cinema`  | Full screen **and** video or game activity, not locked.                                                                | off            | off         | `cinemaBrightness`, warm, or dimmed music colours | 6%, warm    | low, 6500 K |
| `desk`    | The computer is in use; video or a game is playing in a window (even with no input); idle for less than `idleAfterMs`. | on, 4000 K     | 65%, 4000 K | 30% warm, or music colours at up to 35%           | 20%, warm   | 35%, 6500 K |
| `lounge`  | Locked, or idle for `idleAfterMs` or more, while the room is occupied.                                                 | off            | 35%, 2700 K | 35% warm, or music colours at up to 55%           | 30%, warm   | off         |
| `unknown` | No fresh computer observation, or it reports neither idle nor lock state.                                              | scene's own    | scene's own | scene's own                                       | scene's own | scene's own |

`main` is 60% and `desk` 80% in the desk situation.

Video and games count as someone at the desk however long the keyboard has been
quiet. Time since last input comes from the agent's idle flag: Lugn counts from
when it first saw the computer idle, so a Lugn restart restarts that clock.

A new situation must hold for `settleMs` before lamps follow it, so a quick
alt-tab or a one-second full-screen flash does not change the room. Leaving
the room empty is never fought: while Lugn does not see the room as occupied,
or Home Assistant reports away, the room engine owns the lamps and this mode
does nothing.

**Not used yet:** where in the room you are. Room presence from the STL27L
sensor says only whether the room is occupied and by how many people. A nearby
position (at the desk or on the sofa) would need the finer network and
placement work that is not in place, so the computer's activity stands in for it.

## Time of day

Dynamisk is not the same all day. A curve over the Stockholm wall clock tones
the lamps that are on down towards night and in the early morning: noticeably
dimmer, but with only a slight warming of the whites, so that the cool white of
working at the desk stays clearly different from the warm white of an evening
on the sofa at every hour. The values in the table above are the midday look;
this is how far they move.

| Time        | Depth | Brightness (of the usual) | A 4000 K white | A 2700 K white |
| ----------- | ----- | ------------------------- | -------------- | -------------- |
| 11:00-17:00 | 0     | 100 %                     | 4000 K         | 2700 K         |
| 09:00       | 0.4   | 76 %                      | 3850 K         | 2650 K         |
| 07:00       | 0.75  | 55 %                      | 3700 K         | 2550 K         |
| 00:00-05:30 | 1     | 40 %                      | 3650 K         | 2550 K         |
| 20:00       | 0.25  | 85 %                      | 3900 K         | 2650 K         |
| 22:00       | 0.65  | 61 %                      | 3750 K         | 2600 K         |

Between the points it moves smoothly, and after 22:00 it runs on towards
midnight. A lamp's brightness is scaled by `1 - depth * (1 - minBrightness)`; a
white is warmed by `depth * warmMired` mired (a million over its Kelvin value),
which is the same step in colour at every temperature. The `backlight` role is
dimmed but keeps its white. A film (`cinema`), the Musik scene and the scene's
own look while the situation is `unknown` are unchanged. Colours (music, game
covers) are dimmed in the same way but keep their hue.

```json
"dynamicLighting": {
  "targets": { "lighting.desk": "front", "lighting.table": "accent" },
  "dayCurve": {
    "minBrightness": 0.4,
    "warmMired": 25,
    "targets": { "lighting.table": 0.25 },
    "points": [
      { "at": "00:00", "depth": 1 },
      { "at": "05:30", "depth": 1 },
      { "at": "07:00", "depth": 0.75 },
      { "at": "09:00", "depth": 0.4 },
      { "at": "11:00", "depth": 0 },
      { "at": "17:00", "depth": 0 },
      { "at": "20:00", "depth": 0.25 },
      { "at": "22:00", "depth": 0.65 }
    ]
  }
}
```

| `dayCurve` key  | Default  | Meaning                                                                                     |
| --------------- | -------- | ------------------------------------------------------------------------------------------- |
| `enabled`       | `true`   | `false` keeps the same look all day.                                                        |
| `minBrightness` | `0.4`    | Share of the usual brightness at depth 1 (0.05-1).                                          |
| `warmMired`     | `25`     | Warming of whites at depth 1 in mired (0-100): about 350 K at 4000 K, 180 K at 2700 K.      |
| `points`        | as above | 2-24 points, `at` as `HH:MM` in strictly rising order, `depth` 0 (usual look) to 1 (night). |
| `targets`       | none     | Lowest brightness share per lamp instead of `minBrightness`; each lamp needs a role.        |

Whites are never warmed below 2200 K and a lamp never goes below 1 %. The
change happens by itself while Dynamisk is selected: Lugn looks again every five
minutes while the curve moves and exactly at each point, and a change smaller
than a lamp shows (2 % or 100 K) is not sent.

The earlier `morning` setting (a window with a Kelvin ceiling) is gone. A
configuration that still has one keeps loading: `morning.enabled: false` still
switches the curve off and `morning.targets` still gives per-lamp shares, but
its window, `brightness`, `fadeOutMinutes` and `maxKelvin` are ignored.

## Staying dark: context-dependent hysteresis

A fixed timeout cannot tell "paused the film to fetch a drink" from "closed the
film and opened the mail". When the optional browser extension and the visible
window list are present (see [Browser and window context](COMPUTER.md#browser-and-window-context)),
Dynamisk keeps the dark look (`cinema`) for as long as the context says you are
still watching, and lets go quickly when you plainly start something else. The
ordinary `settleMs` still applies first; the context only adds to it, and only
when the room is leaving `cinema` (never against a locked screen, a lost
computer or an empty room).

| What is in front of you                                                                                                | The room stays dark                                                                 | Setting          |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------- |
| A video, paused (full screen or not)                                                                                   | 15 min from the pause or from the last use of that page, at most 1 h from the pause | `pausedHoldMs`   |
| The video site's home, search, channel or playlist page, no player                                                     | 5 min from the last navigation (a new search or video starts it again)              | `browsingHoldMs` |
| A finished video (the next one may autoplay)                                                                           | 2 min                                                                               | `endedHoldMs`    |
| The next video loading                                                                                                 | 90 s                                                                                | `loadingHoldMs`  |
| Another kind of page (mail, ChatGPT, Canvas, docs, code, ...) or another application, even with the video still paused | only until it has been in front for 6 s                                             | `switchAwayMs`   |

A playing or buffering video is not held: that is the ordinary rule (full
screen is `cinema`, windowed is `desk`). Using the paused page (mouse, keys on
that page) counts as still being there and restarts the pause hold; the content
script reports it as one coarse time, at most every 30 s, never what was typed.

**Several things at once.** The KWin script reports which windows are on screen
and how much of each is visible. A game and a video that together fill at least
80 % of the screen (`tiledMediaShare`) are one cinema (`tiled_media`), the same
as a single full-screen window; with the browser out of sight behind a game they
are not.

**Hidden tabs do not count.** PowerDevil lists a video blocker for a video
playing in any tab. When the browser reports that nothing on screen is playing
(the video is in a background tab, or its window is behind another), that
blocker no longer makes Lugn think you are watching. Without the browser feed
the earlier rule stands.

```json
"dynamicLighting": {
  "viewing": {
    "pausedHoldMs": 900000,
    "browsingHoldMs": 300000,
    "endedHoldMs": 120000,
    "loadingHoldMs": 90000,
    "switchAwayMs": 6000,
    "tiledMediaShare": 80
  }
}
```

`"viewing": { "enabled": false }` switches all of this off. Every decision
carries its reason: the log line shows `[stays: paused — Video paused 3 min ago
in the page in front]` while the room waits, and the controller's status holds
the same with the time remaining.

## A film from Plex

With [Plex observation](PLEX.md) and [context fusion](CONTEXT-FUSION.md) both
configured, Dynamisk can treat a film that plays on a Plex player in the room as
a cinema, also when nothing on the computer says so (a television, a streamer)
and also when the computer is idle. It is **off by default** and needs all of:

- `dynamicLighting.plexFilm.enabled: true`,
- a `plex` section (so the `plex` domain is live), and
- `contextFusion.mode: "shadow"` or `"active"`, whose estimate says whether you
  are in the room. It weighs your own devices together with the presence
  sensor; the sensor alone is never used, because it cannot say whose film it is.

Without any of them nothing here runs and every other rule is exactly as
before; Lugn logs one warning at start when the setting is on but a requirement
is missing (including fusion `off` or absent). The film look reads only the
estimate: in `shadow` fusion the primary device still does not choose the
computer that drives Dynamisk, and nothing else reads the estimate. It only
changes the look of a scene that is already Dynamisk (adaptive): it never
selects the scene, and the Musik scene is not affected.

**What counts.** A Plex session is a film only when all of these hold; anything
unknown or different is simply not a film:

| Condition        | Required                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------- |
| Whose            | `attribution: "own"`. Another user, or an unknown user, never counts.                       |
| Where            | The player is placed `location: "room"`. Another room, or an unplaced player, never counts. |
| What             | `movie` or `episode`. Music, clips and other media never count.                             |
| You are here     | The fused in-room level is `present` or `likely` (`shadow` and `active` fusion alike).      |
| Plex is reliable | The observation is online, fresh and live. Unknown is never "nothing is playing".           |

A film **starts** only from `playing` (or `buffering`, which includes seeking),
only while you are known to be in the room, and only while the desk allows it
(see [The desk wins](#the-desk-wins-during-active-use)); a paused film or an
unknown presence never starts the look. The situation is `cinema` with the reason
`plex_film`, and the evidence names the player id from the Plex `devices`
configuration, for example `Plex movie plays on living-room-tv`. Titles and user
names are never put in a reason, evidence or log line. A real full-screen film
on the computer keeps its own reason (`fullscreen_media`), and a locked
computer does not count as watching a film that runs on that same computer
(`devices[].computerDeviceId`); a film on a television is not affected by a
locked desktop.

**How it ends.** The change then goes through the same wait as the
[browser context](#staying-dark-context-dependent-hysteresis), worked out by the
same `viewingHold`, so the room fades back with the usual glides and never
snaps:

| What Plex reports                                                     | The room stays dark                                                             | Setting                  |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------ |
| Paused                                                                | 15 min from the pause (at most 1 h)                                             | `viewing.pausedHoldMs`   |
| An episode ends within `endCreditsMs` of its end (the next may start) | 2 min                                                                           | `viewing.endedHoldMs`    |
| Stopped before the end, or a film that has ended                      | 30 s                                                                            | `plexFilm.stoppedHoldMs` |
| A new session starts during that wait (the next episode)              | no change at all: the look never ends                                           |                          |
| Plex cannot be read (offline, stale, unauthorized), or Plex restarted | 5 min, then it lets go; a running pause keeps its own longer wait               | `plexFilm.unsureHoldMs`  |
| The in-room level turns `unknown` while the film plays                | carries on up to 5 min, then lets go; a running pause keeps its own longer wait | `plexFilm.unsureHoldMs`  |
| You are `absent` or `unlikely` in the room                            | released after the ordinary settle (`settleMs`), no hold                        |                          |

`endCreditsMs` (default 3 minutes) is how close to the end a title must have
got for a stop to count as "the credits"; the position comes from Plex, carried
on while the film played. Resuming ends any wait at once. A Plex pause is held
like a paused browser video, so `viewing.enabled: false` switches these waits
off too (only `settleMs` remains). For a film on a computer in `mqtt.computers`
(`devices[].computerDeviceId`) something else plainly coming to the front after
the pause releases the room within seconds, as for a video in the browser; that
needs the browser feed, which is the only thing that reports what is in front. A
film on any other player has nothing to do with the computer's front.

### The desk wins during active use

While the computer that drives Dynamisk is in use (keyboard or pointer input),
the desk situation is not given up for a film:

- A film **starts**, or **returns** after the desk took over, only once that
  computer has had no input for `plexFilm.deskSettleMs` (60 s). Until then the
  look stays with the desk (`desk_in_use` in the film decision, nothing else
  changes) and Dynamisk looks again when the time is up.
- A film already followed (playing, paused or in a wait) is **not** dropped by a
  brief touch: a click or a volume adjustment changes nothing. Only continuous
  use for `plexFilm.deskReleaseMs` (90 s) lets it go to the desk, and then the
  first rule applies again, so the room cannot flap between the two. Use counts
  as continuous while input keeps arriving less than 15 s apart.
- The input age is the agent's `input_idle_ms` (computer state `device` block)
  when it reports one, which ignores idle inhibitors; otherwise the idle flag:
  not idle counts as in use, and idle counts as still for as long as Lugn has
  seen it idle. A locked computer is not in use, and a computer that is
  unavailable or reports neither never holds a film back, so a film on a
  television still works when the desk computer is off. The Linux agent reports
  only the idle flag (after `idle_secs`, 5 min by default), so there a film
  starts about a minute after the computer went idle.

Manual control is unchanged: a lamp a person has adjusted, a lamp under external
control, an OFF or other automation hold and the empty room are handled by the
same code as for every other situation, and a Plex film never overrides them.
The reason and the wait appear where every Dynamisk decision does: the log line
`dynamic lighting (adaptive): cinema — plex_film (Plex movie plays on
living-room-tv)`, with `[stays: paused — Plex paused 3 min ago]` while the room
waits, and the controller's status (`reason`, `evidence`, `hold` with the time
remaining).

```json
"dynamicLighting": {
  "plexFilm": {
    "enabled": true,
    "endCreditsMs": 180000,
    "stoppedHoldMs": 30000,
    "unsureHoldMs": 300000,
    "deskSettleMs": 60000,
    "deskReleaseMs": 90000
  }
}
```

Limits: the presence sensor alone is not used because it cannot say whose film
it is; the fused estimate is advisory, and a wrong guess can start or end the
look at the wrong time but never changes a presence automation; Plex does not report that someone is browsing the library, so after a stop the
short wait is all there is; and with several films at once Dynamisk follows the
most recently changed one of yours that plays, else one that is paused.

## Smooth transitions

Lamps no longer jump between looks. Each change is a **glide**: a path from the
lamp's current setting to the new one over a few seconds, sent as about a dozen
ordinary automatic lighting commands (at least `stepMs` apart) through the same
`engine.setLighting` as before. Nothing in the engine, the adapters or the lamp
protocols changed.

| Change                                                              | Time  | Setting      |
| ------------------------------------------------------------------- | ----- | ------------ |
| Darker (the room settling for a film)                               | 6 s   | `darkenMs`   |
| Brighter, in the ordinary way                                       | 4 s   | `brightenMs` |
| Brighter because you plainly began something else (`switched_away`) | 1.8 s | `quickMs`    |
| A change of colour or white on its own (a new cover)                | 2 s   | `colorMs`    |

- **Natural:** brightness moves in a perceptual (gamma 2.2) space with a gentle
  ease in and out, so 65 % to 6 % looks even instead of lingering and then
  dropping; whites move in mired. Between white and colour a lamp dips through a
  dim point and changes colour there. A lamp that is off fades up from 1 %, and
  fades down to 1 % before it is switched off.
- **Interruptible and reversible:** a glide is a function of time. A new goal
  starts a new glide from the point the old one had reached, so turning round
  half way (the video resumes during the fade to the desk look) continues from
  where the lamp is: no snap back and no jump.
- **Manual overrides win:** a lamp a person adjusts, or that an external effect
  controls, drops its glide and is left exactly as it is. Selecting another
  scene, or Dynamisk again, discards every glide.
- **Exact end:** the last step is the exact look, not one within a lamp's
  tolerance.
- **Little traffic:** a glide sends nothing while the value would not visibly
  change, never more often than every `stepMs` (400 ms by default; a 6 s fade
  gets about a dozen commands), and nothing at all in a steady room.

`"glide": { "enabled": false }` returns to setting the final look at once.

## Game covers in Dynamisk

While a Steam game is the focused window, the accent lamps take the colours of
its cover, the same way they follow album art, and the room keeps the
situation's own dimming. A full-screen game is `cinema`: main, desk and front
lights off, decoration dim and warm, the bias light low, and the accent lamps
in the cover's colours at `cinemaBrightness`. A game in a window is `desk`, with
the cover colours at the desk level.

- The game is recognised by the window class `steam_app_<id>` that the desktop
  agent already reports, together with the `gaming` activity. Games started
  outside Steam have no cover: the accent lamps follow the music if any plays,
  otherwise they keep the plain dim warm white (also while a cover is loading
  or unavailable).
- Lugn fetches the cover once per game from Steam's public CDN
  (`library_600x900.jpg`, else `header.jpg` when the portrait cover is missing or
  has no colour; JPEG only, at most 2 MB, 8 s
  timeout) and remembers up to 32 games. The app id is digits only and goes
  into a fixed URL. This is the only outbound request the lighting modes make;
  set `"gameCovers": false` to switch it off.
- Colours are chosen exactly as for album art (one dominant colour shared by all
  accent lamps). A failed lookup is retried after two minutes.
- The game cover wins over background music while the game is focused. Musik
  never follows games.
- Alt-tabbing out of the game for under 8 s keeps the colours; after that the
  lamps follow the music or fall back to white as before.

## Safety and manual control

- Every change is an ordinary automatic lighting command through the room
  engine, with the actor `lugn.dynamic`. Holds, away/empty rules and external
  control (a Govee app effect selected on purpose) still apply and win.
- A lamp adjusted by hand is left alone, also when the mode ends or hands
  lamps back, until a scene is selected again.
  Selecting Musik or Dynamisk again starts them afresh.
- Choosing any other scene stops the mode at once.
- Commands to one lamp are spaced by `minChangeIntervalMs`, and white
  temperatures are sent per lamp so one lamp's white never retunes the others.
- Each change of decision is logged once as
  `[lugn] dynamic lighting (adaptive): cinema — fullscreen_media`.

## Evidence

Behavior is covered by deterministic tests against the real room engine with
simulated lamps, a simulated computer and a fake artwork source: situation
classification, per-role plans, settle and hysteresis, hand override, scene
reselection, release to the scene, artwork decoding and the Party migration.
These are software tests, and the Steam cover fetch is tested against a fake
transport, never the real CDN. No lamp has yet been observed following artwork,
a game cover or dimming for a film, and the thresholds above are starting values.

The Plex film look is covered by `tests/plex-film.test.ts` (the pure decision on
a simulated timeline), `tests/dynamic-lighting-plex-film.test.ts` (the real
room engine with a simulated Plex observation and fused estimate in `shadow` and
`active` mode: own film in the room, a 3 and a 20 minute pause, another user,
another room, leaving the room, manual override, two episodes in a row, Plex
lost and back, the desk in use and still, a brief and a sustained touch, glides) and the
"Plex film" group of `tests/dynamic-lighting-plan.test.ts`. These are software
tests: no real Plex server, television or lamp has been observed with it.

The browser context and the glides are covered the same way:
`tests/dynamic-context.test.ts` (holds per context, the browser and window
readings, tiled media), `tests/dynamic-glide.test.ts` (continuity, reversal,
colour dips, durations) and the "browser context" and "glides" groups of
`tests/dynamic-lighting-controller.test.ts` (pause, search for the next video,
switching away, split screen, hidden tabs, manual override, scene reselection,
a reversal half way through a fade). The extension, the native host and the agent
are tested in their own packages; see
[the browser extension README](../agents/browser-extension/README.md) and
[the agent validation](../agents/linux/VALIDATION.md) for the end-to-end run.
Fades have not been observed on real lamps: Home Assistant's transport reports
each step as accepted, but how a given lamp renders a 3-8 % step every 0.4-0.7 s
is a hardware question.

## Where to explore next

- Following daylight (the sun) as well as the clock.
- Per-situation values in configuration or the preset editor.
- Presence position, once a finer-grained location signal exists.
- Palette smoothing for fast track changes, and a settings panel with a live
  explanation of the current decision.

## Video in Firefox and Zen

The agent's own activity class is conservative, so a browser video often shows
as plain desktop. Lugn therefore also counts the computer as watching video when
the display power policy would: PowerDevil lists an application (Firefox, Zen,
...) holding the machine awake with a reason containing "video", or a
full-screen window has a playing player and sound on that computer. Blockers in
the display policy's `ignoreIdleBlockers` list are skipped, and "Playing audio"
never counts. Full screen plus video gives `cinema`; the Musik scene keeps its
artwork colours but dims them to `cinemaBrightness` while that is true.

Without music, Dynamisk shows accent lamps as plain white on their white
channel: 4000 K at 45 % at the desk, warm 2700 K at 30 % in the lounge and
2200 K at the cinema level for a film.
