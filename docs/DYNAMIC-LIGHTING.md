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

| Key                   | Default  | Meaning                                                    |
| --------------------- | -------- | ---------------------------------------------------------- |
| `computerDeviceId`    | only one | Computer in `mqtt.computers` whose activity is used.       |
| `idleAfterMs`         | `300000` | Idle time before the desk counts as empty (30 s–1 h).      |
| `settleMs`            | `4000`   | How long a new situation must hold before lamps follow.    |
| `cinemaBrightness`    | `6`      | Accent brightness during full-screen video or games.       |
| `musicBrightness`     | `70`     | Accent brightness when the music colours lead.             |
| `minChangeIntervalMs` | `5000`   | Shortest spacing between two commands to one lamp.         |
| `gameCovers`          | `true`   | Let a Steam game's cover colour the accent lamps.          |
| `morning`             | on       | A softer Dynamisk after waking; see [Mornings](#mornings). |

Every target must also be a mapped light in `homeAssistant.entities`, and
`computerDeviceId` must be listed in `mqtt.computers`.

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

## Mornings

From 06:00 to 11:00 (Europe/Stockholm) Dynamisk is dimmer and warmer in the
`desk` and `lounge` situations: every lamp that is on gets 60% of its usual
brightness, and whites are no cooler than 2700 K. The `backlight` role is dimmed
but keeps its white. Over the last hour of the window the lamps ease back to the
usual look. A film (`cinema`) and the Musik scene are unchanged, and so is the
scene's own look while the situation is `unknown`.

A lamp that should be softer still gets a share of its own:

```json
"dynamicLighting": {
  "targets": { "lighting.desk": "front", "lighting.table": "accent" },
  "morning": {
    "targets": { "lighting.desk": 0.3, "lighting.table": 0.3 }
  }
}
```

| `morning` key    | Default          | Meaning                                                     |
| ---------------- | ---------------- | ----------------------------------------------------------- |
| `enabled`        | `true`           | `false` keeps the same look all day.                        |
| `from`, `to`     | `06:00`, `11:00` | The window, within one day.                                 |
| `fadeOutMinutes` | `60`             | How much of the end of the window eases back (0–240).       |
| `brightness`     | `0.6`            | Share of the usual brightness (0.05–1).                     |
| `maxKelvin`      | `2700`           | Coolest white in the morning (2200–6500).                   |
| `targets`        | none             | Shares per lamp; each lamp needs a role in `targets` above. |

The change happens by itself while Dynamisk is selected: Lugn re-evaluates at
the start of the window and once a minute while it eases back.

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

## Where to explore next

- A brightness curve over the whole day, and daylight.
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
