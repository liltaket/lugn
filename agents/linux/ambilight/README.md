# lugn-ambilight

Screen ambilight for the **Yeelight Monitor Light Bar Pro** (YLTD003, LAN model
`yeelink.light.lamp15`) on a Linux PC with **KDE Plasma on Wayland**. The bar's 40 rear
LEDs light the wall behind the monitor with the colours at the top of the picture: the
program finds the picture (black bars, a video window under browser chrome), reads the
top of it (and, more weakly, further down where the top is dark) and gives each LED the
part of the picture above its real position.

Parts:

- `src/` - `lugn-ambilight`, the client (Rust): screen capture through KWin, analysis,
  temporal filter, calibration, UDP output to the bar (and, optionally, one colour to
  the [LB100 under the desk](#under-the-desk-lb100)). `ambisim` simulates and
  benchmarks it without a screen or network. `lugn-audio` measures the music the PC
  plays for Lugn's [music-reactive light](#music-measurements-lugn-audio).
- `web/` - a small web UI and service (Python, standard library only): finds the bar on
  the LAN, starts and stops the client, follows [Lugn](#auto-mode-follows-lugn) in auto
  mode, calibration and a live preview of what the client sees.
- `firmware-native/` - the custom firmware the bar needs for per-LED light (see
  [firmware-native/README.md](firmware-native/README.md) and
  [PROTOCOL.md](firmware-native/PROTOCOL.md)). With the stock firmware the client can still
  drive one colour or three zones (`--target bar`), with much less detail.
- `deploy/` - install script for a user service, see [deploy/README.md](deploy/README.md).

## Privacy

Screen content never leaves the PC. The client reads small parts of the screen (a band
at the top of the picture, a few thin lines to find the picture, thin slices further
down), turns them into a handful of colour numbers per frame and sends only those 40
LED colours to the bar. Nothing is stored. The preview image exists only while the
preview panel of the web UI is open, in `$XDG_RUNTIME_DIR` (0600 files in a 0700
folder) and is deleted when the client stops. The web UI listens on 127.0.0.1 only and
has no authentication, so do not bind it to other interfaces on a shared network.

## Install

Needs a Rust toolchain (`cargo`), Python 3 and systemd (user services).

```sh
deploy/install.sh             # builds, installs and starts lamp-ui.service for this user
# then open http://127.0.0.1:8099
```

The script installs the client to `~/.local/bin/lugn-ambilight`, the web UI to
`~/.local/share/lugn-ambilight/`, the KWin permission to read the screen
(`~/.local/share/applications/lugn-ambilight.desktop`, see
[One-time authorisation](#one-time-authorisation-screen-read)) and the user unit
`lamp-ui.service`. Running it again updates everything; no sudo. Details, options and how
to remove it: [deploy/README.md](deploy/README.md).

The bar is found by itself: the web UI sends a status request (UDP 21325) to the
broadcast address and uses whatever lamp15 answers. It looks again whenever the bar
stops answering (for example after it got a new address from DHCP) and points a
running client to the new address. `--lamp <ip>` makes it try that address first.
When it starts the ambilight it asks the bar to prefer this PC as its stream source
(`POST /back?prefer=<this PC's address towards the bar>`).

## Auto mode (follows Lugn)

[Lugn](../../../) is a home automation server; in auto mode (the default, kept across
restarts) the web UI asks it every second what the rear light should do:

```
GET <url>/api/lamp15/ambilight
Authorization: Bearer <token>
-> {"ambilight": "off" | "cinema" | "gaming", "reason": "...",
    "under": {"mode": "bottom", "host": "192.0.2.137"} | null}
```

`under` is there only when Lugn is configured for the strip under the desk; when it is
absent the UI's own under-desk setting applies, `null` means no strip.

- `cinema` / `gaming`: the client runs with that preset and your calibration. It is
  restarted only when the wanted preset or the bar's address changes.
- `off`: the client is stopped and nothing is sent, so the bar goes back to the light
  Lugn sets itself.
- No answer for over 20 s, or no configuration: treated as `off` (the status line says
  why). Errors back off up to 8 s between tries.

`url` and `token` come from `~/.config/lugn-ambilight/follow.json`:

```sh
install -m 600 /dev/null ~/.config/lugn-ambilight/follow.json
cat > ~/.config/lugn-ambilight/follow.json <<'JSON'
{"url": "http://<lugn host>:<port>", "token": "<token>"}
JSON
```

The token is never logged; the UI warns if other users can read the file. Any server
that answers the request above can take Lugn's place. The manual buttons (Ambilight,
Solid, Off, effects) override auto mode until **Auto** is pressed again; the UI shows
Lugn's current answer and reason.

## Under the desk (LB100)

The same capture can also light the Cleverio LB100 strip under the desk (Lugn's own
firmware, `firmware-lb100/`). It is one zone, so it gets one colour, streamed as a
single-LED DRGB16 frame to UDP 21324 with a 2 s timeout next to the bar's frames. Which
part of the picture it shows is an experiment; pick in the web UI ("Under the desk
(LB100)") or with `--set under=MODE`:

| Mode       | Colour                                                     |
| ---------- | ---------------------------------------------------------- |
| `bottom`   | the bottom `under_band` (0.25) of the picture              |
| `average`  | the whole picture                                          |
| `weighted` | the whole picture, weighted towards the bottom (0.25 + y²) |
| `top`      | the bar's own top-edge measurement (no extra screen read)  |

Near-white and grey pixels count a quarter. The colour moves `under_slow` (2) times
slower than the bar, at `under_sat` (1.15) saturation and `under_level` (0.6) of full
light. The strip's power supply steps up about 50 % when the summed drive crosses about
`under_step` (0.135); the output stays on one side of that step with hysteresis, so dark
scenes do not make the strip jump. `under_step=0` turns the guard off. In auto mode Lugn
decides whether and how the strip takes part (`lb100.ambilight` in Lugn's configuration);
by hand, set the strip's address in the web UI or pass `--under-ip`.

## Music measurements (lugn-audio)

`lugn-audio` lets Lugn's lamps follow the beat. It records what the PC sends to an output
(PipeWire monitor through `pw-record`, 48 kHz) and analyses it every 5 ms (`src/beat/`):
kick, snare, hi-hat and note onsets, tempo, the next beat ahead of time, the position in
the bar, section energy, build-ups and drops, and the key. It sends a 72-byte LGAU v2
datagram to Lugn every 10 ms, at once on a new event and twice a second while silent
(the format and the analysis are in Lugn's `docs/lugn-2/MUSIC-LIGHT.md`). `--v1` sends
the older 24-byte band-level datagram for a Lugn from before music light v2. It records
only while some application plays to that output, checked once a second, and stops when
the music has stopped. No audio is stored or sent: only those numbers. Lugn decides what
the lamps do with them (`musicReactive`, see Lugn's `docs/LIGHTING.md`).

```sh
cargo build --release --bin lugn-audio
./target/release/lugn-audio --to <lugn host>:21330 --sink <output name> --verbose
pactl list sinks short    # the output names
```

`beatbench` measures the analysis on audio files against reference beats (see
MUSIC-LIGHT.md § Measuring it):

```sh
cargo run --release --features bench --bin beatbench -- track.mp3 --ref track.json
```

Music that plays on a network speaker directly (not through this PC) cannot be measured.

## Presets and calibration

Two presets matter: `cinema` (calm, slower) and `gaming` (faster); `subtle` is a dimmer,
slower variant for manual use. Style overrides set in the web UI belong to the preset
that is selected while they are set, so tuning cinema never changes gaming. The
calibration (white point, wall model, LED positions, see [Calibration](#calibration)) is
one profile, `~/.config/lugn-ambilight/profile.json`, used by every preset.

## Running the client by hand

```sh
cargo build --release
# Native firmware (per LED, UDP 21324):
./target/release/lugn-ambilight --target wled --ip <bar-ip> --hz 60 --preset cinema --proto drgb16
./target/release/lugn-ambilight --target wled --ip <bar-ip> --hz 60 --preset gaming --proto drgb16
# Stock firmware (UDP 55444): one colour + brightness, or three zones
./target/release/lugn-ambilight --ip <bar-ip> --secs 30
./target/release/lugn-ambilight --ip <bar-ip> --mode zones
./target/release/lugn-ambilight --ip <bar-ip> --test-zones     # which end is zone 0?
# No screen needed: a calibration pattern or a simulated scene as the picture
./target/release/lugn-ambilight --target wled --ip 127.0.0.1 --source pattern:primaries --secs 5
./target/release/lugn-ambilight --target wled --ip 127.0.0.1 --source sim:browser \
    --screen-width 1280 --screen-height 360 --secs 8 --preview auto
# (the preview is written while $XDG_RUNTIME_DIR/lugn-ambilight/want is touched)
# Offline simulation, metrics and benchmark (no screen, no network)
cargo run --release --bin ambisim -- --width 1280
cargo run --release --bin ambisim -- --bench
```

With the stock firmware the bar is restored on exit (Ctrl-C, SIGTERM, error), read over
TCP 55443 when the bar allows it; otherwise pass `--restore-ct 4000 --restore-bright 45`.
The native firmware falls back to its solid rear colour two seconds after the last frame.

## Tests

```sh
cargo test --release && cargo clippy --release --all-targets -- -D warnings
python3 -B -m unittest discover -s web -v     # discovery, auto mode, per-preset settings
```

The Python tests need neither the bar nor Lugn (discovery runs against a responder on
127.0.0.1).

### Replaying real frames

`examples/replay.rs` runs the real analysis and render path (one grab with the deep
rows, as the client takes it) on raw frames and prints the LED colours, one JSON line
per frame, so two builds can be compared on the same pictures:

```sh
cargo run --release --example replay -- --size 3657x1029 --box 599,0,3057,1029 \
    --profile profile.json [--set key=value ...] [--sequence] frames/*.bgrx
```

A frame is `width x height` BGRX pixels without a header (what KWin hands the client).
Without `--sequence` every frame is shown in steady state (time filter off, dark fade
settled); with it the frames are one clip at 30 captures/s through the preset's
filter. No frames are kept in this repository.

On 111 stills of a 2.39:1 film (3657 x 1029 logical screen, the calibrated profile with
`local_boost` 1.7) this version against the previous one: bar-mean Oklab chroma
median 0.077 -> 0.096, hue of the bar mean against the picture's mean median 10 -> 8
degrees, pale bright frames (24) showing near-white light 2 -> 0, mean wall luminance
0.18 -> 0.16; the boost turned 873 of 4297 lit LEDs by more than 15 degrees of hue, now
none. A 40 px orange lamp pasted into frames dimmed to a tenth changes the brightest
LED by 22 -> 69 wire steps at 10 % of the height and 0 -> 49 at 70 %; a white one of
the same size by 4 wire steps as before (now also at 70 %). A light drifting 1 px per frame through the
filter moves an LED by at most 0.006 deltaE per output frame. Analysis per capture
0.48 -> 0.85 ms (the longer reach about 0.2 ms, sparks about 0.15 ms).

## Why the first prototype blinked

`ambisim` replays the prototype's loop exactly (`src/legacy.rs`, as the web UI ran it:
`--target wled --mode zones --hz 60`) and the new pipeline on the same synthetic 5120 px
strips, through a model of the firmware (its 8-bit gamma table, the 2 s stream timeout),
and measures the light each LED shows (Oklab, deltaE 0.02 ~ just noticeable). Per scene,
old -> version 2 (cinema preset, DRGB 8-bit; version 3 keeps the same thresholds in the
tests, e.g. `letterbox` at 1280 px: p99 27.5, 7.0 steps per minute):

| Scene                                                                 | Metric                                                               | Prototype                 | New                          |
| --------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------- | ---------------------------- |
| Dark film with small wandering highlights, 16:9 in 32:9 (`letterbox`) | frame-to-frame change p99 (x1000) / visible steps per LED per minute | 690 / 124.8               | 30 / 12.6 (DRGB16: 24 / 7.1) |
| Near-black picture with blinking text (`dark_text`)                   | bar on/off switches in 8 s                                           | 11                        | 2 (fade in, then dark)       |
| Grey with colour noise (`lowsat`)                                     | lightness reversals per LED per second                               | 10.2                      | 0.00                         |
| Film grain on a still picture (`grain`)                               | reversals per LED per second                                         | 2.27                      | 0.00                         |
| Two-frame white flash (`flash`)                                       | peak deviation (x1000)                                               | 728                       | 64                           |
| Hard cuts (`cuts`)                                                    | visible steps per minute in the steady parts / time to settle        | 17.2 / 17 ms (jump)       | 0 / 233 ms (crossfade)       |
| Fade to black and back (`fade`)                                       | longest gap between packets                                          | 1.43 s (stream timed out) | 0.42 s                       |

Causes found, in order of effect:

1. **The zone layout followed the lit extent.** The picture span was taken from the
   first/last pixel above a threshold, every frame. In a dark scene that span moves with
   whatever is lit, and the 40 slices were stretched over it, so every LED showed a
   different part of the picture from frame to frame (`letterbox`).
2. **Per-zone cut detection on 40 narrow slices.** One slice changing by more than 160
   (sum of channel differences) for two frames counted as a cut and set every LED to its
   raw target at once. 40 slices of a few pixel rows are noisy enough to trigger this on
   ordinary content (`cuts` steady windows: 17 steps/min), and a two-frame flash blinked
   the whole bar.
3. **The dark gate.** With fewer than width/50 pixels above byte 18 the frame counted as
   "no picture": target black, dark timer, then the stream stopped. Sparse bright text
   toggled that every few frames; after 1.5 s the stream stopped and 2 s later the firmware
   cross-faded to its _solid_ colour (whatever was set before, not necessarily black).
4. **HSV per LED with saturation boost**: hue near grey is noise, boosted and passed at
   60 ms attack (`lowsat`, `grain` reversals).
5. **8-bit quantisation at low light**: the firmware's gamma table maps bytes 18-26 to wire
   level 1 and 27-32 to 2, so a dim LED toggles between levels that differ by 100 %.

The 400 ms resend itself caused no artefact (it only repeats identical frames).

## Why version 2 lost colours and failed on Plex and YouTube

Version 2 read only the top 8 pixel rows of the whole screen width. Measured with the
v2 pipeline on a synthetic 5120 px screen (a blue object at 30-45 % and a purple one at
50-65 % of the width, on a dark sky):

- objects touching the top edge stayed apart (Oklab hue -94 vs -50 degrees);
- **the same objects starting 8 px below the top edge were invisible: every LED showed
  the sky.** Anything that is not in the first 8 rows does not exist for v2;
- with the older profile (`psf_width` 20, `black_level` 0.2, `map_right` 0.655) the sky
  went black, the blue was smeared over the bar and the right third of the picture
  was never shown.

So on a 16:9 film in the middle of the 32:9 screen, a film with letterbox bars baked into
the video, or YouTube in a browser window, the 8 rows were black bars, browser tabs or
the page, not the picture. Version 3 finds the picture first and reads a tall band of it.

Now (tests in `src/sim.rs`, 1280 x 360 sim screen with the real size in mm): blue and
purple side by side stay distinct (hue difference > 25 degrees, both saturated) also
with the old wide profile; a fire at the left, middle or right of a 16:9 film lights the
LEDs under it (brightest LED within 3 of the fire, the far end under 70 % of it, orange);
a 2.39:1 film with baked-in bars inside 16:9 on 32:9 is found to 2 px and the bar shows
the film's top; a video window under grey browser chrome, next to a white page and a
sidebar, is found to 2 px and no LED shows grey or white; a still shot in which only a
third of the picture changes is not taken for a video window; a fire 34-50 % down under
a black top lights the LEDs under it (brightest within 3 LEDs, orange, Oklab L over
0.35 where the top band alone gives under 0.05) while the same fire under a lit sky on
the other half changes those LEDs by under 0.06 and they stay blue; a light sinking
from the top edge to 55 % of the height stays visible (0.2 L above the top band alone)
with no frame step over 0.02 and at most two turns of 0.01 or more.

## Pipeline

```
probe thread (own D-Bus connection)
14 thin lines, every 8 s / 1 Hz on change -> picture box
           |                       ^ evidence (margins changed)
capture thread                     |                         output loop (fixed --hz)
band under the box's top edge (30 Hz) -> weighted bins  ->   | per-LED windows (mm) ->
  + deep cells (more where the top is dark)                  | temporal filter -> grade
           ^                                                 | -> wall solver -> calibration
deep thread (own D-Bus connection)                           | -> flip -> packet
3 slices further down (10 Hz), rotating through the cells
```

- **Picture box** (`src/probe.rs`), in its own thread with its own D-Bus connection,
  so it never holds up the band: it grabs 14 thin lines instead of the whole screen -
  5 rows across the full width (at 12/30/50/70/88 % of the height) and 9 columns down
  the full height (5-95 % of the width), 4 px thick: 154,240 px on 5120 x 1440 instead
  of 7.4 Mpx. Each line is cut into 16 px segments. A segment is _lit_ above
  `bar_threshold` (16) and _recent_ if its mean changed within `static_s` (60 s). The
  box's x-extent comes from the rows, its y-extent from the columns. It is the extent of
  recent segments if they are dense along the lines crossing it, reach its edges and
  have a video's aspect (4:3, 16:10-2:1, 2.2-2.6, 32:9) - a video window under browser
  chrome; otherwise the extent of lit segments if it is symmetric about the screen -
  pillarbox and letterbox bars, also baked into the video. Edges are then moved to the
  exact pixel of the colour step along the lines. Hysteresis: it grows after two probes
  in a row, shrinks only to a candidate held for `area_shrink_s` (3 s); a dark scene, a
  lone subtitle or a lamp changes nothing. **Rate**: `probe_hz` (1/s) while a box is
  being decided or the band saw evidence of a change, otherwise every `probe_slow_s`
  (8 s). Evidence: the band is grabbed 16 px wider on each side and 16 px higher than
  the box; if one of those margins' mean brightness moves by more than 6 since the last
  probe, or the box's own top/left/right edge goes from mostly lit to dark, the next
  probe comes within a second. **Fallback**: the whole screen minus `crop_*`/`skip_top`
  (at start, with `--box full`, if a probe grab fails, and after `static_s` without any
  candidate).
- **Band and bins** (`src/analyse.rs`): the top band is the box's width, from its top
  edge, `depth` (0.82) of its height deep but at most `max_rows` (192) rows; 48 rows of
  it are read, every 2nd column (`fast`: 4th). Rows weigh `exp(-y / (0.4 x band))`. The
  screen width is cut into 256 fixed bins (screen coordinates). Each pixel weighs
  `1 + bright_weight x max/255 + chroma_weight x (max-min)/255` (2 and 4), so saturated and
  bright things dominate the dull background around them. A grey bin brighter than 4x
  the median of its +-12-bin neighbourhood is clipped (text, subtitles); a saturated one
  is compared with the upper quartile and allowed twice as far, so a fire wider than a
  third of that neighbourhood is never clipped.
- **Sparks** (`src/analyse.rs`): small coloured lights in a dark scene (a lamp, a lit
  window, eyes) would otherwise drown in the black around them. Each pixel also gets a
  spark weight `(max/255)^2 x smoothstep(24, 96, max-min)`, exactly 0 for grey and white
  pixels; these are summed per bin, in the top band and the deep cells alike. After
  the highlight cap they are added to their bin with `spark_gain` (40) x
  `(spark_dark / (median + spark_dark))^2` per unit of spark weight (`spark_dark` 0.01,
  the median luminance of +-12 bins), at most `spark_share` (0.2) of the bin's weight.
  In a lit neighbourhood that is next to nothing. The added weight builds up over
  0.5 s and fades over 0.1 s, so glints jumping around do not make the light jump while
  a light that stays shows. A red light of 16 x 16 px alone on a black screen now
  keeps the bar on (before it stayed dark).
- **Further down** (`src/deep.rs`): by default (`deep_live`) these rows are read in the
  same grab as the top band, so something moving there is as quick as at the top. With
  `--set deep_live=0` they are read in slices instead, which costs less but lags by
  most of a second; the rest of this point describes that. From the end of the top band to `depth` of the
  picture (192 to 1181 on a 1440-high picture; subtitles sit from about 85 % down, so
  they are never read) the picture is cut into contiguous cells,
  `deep_slices` (4) per round x as many phases as it takes to keep a cell at most
  `slice_rows` (48) high - 24 cells of 41 rows there. A thread of its own grabs one
  round at `deep_hz` (10/s): 4 cells spread over the whole range (one KWin call each);
  the next round the cells one further down, so after 6 rounds (0.6 s) every row has
  been read and nothing falls between slices. Each cell keeps per bin its weighted
  colour and pixel weight per pixel. They are added to the top band's bins with a
  weight that falls with depth (1 under the top band to 0.4 at the bottom; all cells
  together 2x the top band's weight at `lower_weight` 1) and **per bin** depends on how
  lit the top is there: full where the top is dark, a tenth where it is lit (a smooth
  function of the top's lightness averaged over +-2 bins and 0.3 s, so nothing
  switches at a threshold). A fire under a black sky therefore lights its LEDs at the
  right place, dimmer than the same fire at the top; under a lit sky it shifts the
  colour only a little; a dark left half does not change the right. The cells read
  so far stand in for the whole range (no swell while they fill), and their sum is
  smoothed over half a sweep (0.25 s) so a thing moving down across cells does not
  wobble. Where the top changes sharply (or the whole scene cuts) older cells are not
  used and, if the change is wide, a round is taken at once (at most 20/s).
- **Geometry** (`src/geometry.rs`, profile): LED x positions in mm from the screen
  centre - two banks of 20 with `bar_gap_mm` (80) between LED 19 and 20, `bar_span_mm`
  (496) from the first to the last, `bar_offset_mm` (0). Each LED gets a sample window one
  pitch wide plus `window_overlap` (0.5). **physical**: the window is the picture right
  above the LED; the outermost LEDs also take in the picture beyond the bar's ends (a
  16:9 picture is 596 mm, the bar about 507), LEDs 19/20 reach to the middle of the gap.
  **fit**: every LED gets an equal share of the picture (the mount's gap takes none, so
  something in the middle lights as many LEDs as anywhere else). **auto** (default): physical when the
  picture covers the bar and is at most 1.5x as wide (16:9 on this screen), fit for a
  wider picture (full 32:9: physical would show only the middle 42 %) or a window that
  does not cover the bar.
- **Temporal filter** (`src/temporal.rs`, Oklab, real time, per LED): an LED at rest averages
  noise-level changes slowly (`slow_ms`, dead band with hysteresis); a change confirmed by
  three captures moves with `attack_ms`/`release_ms` until it has arrived; an unconfirmed
  big change (one- or two-frame flash) is followed at a third of that speed. Chroma is
  slower than lightness at rest (`chroma_mult`) and always slower near grey (hue noise).
  A second stage (`smooth_ms`) rounds every move off. Scene cuts: the _median_ LED change
  between captures exceeds `cut` and the new picture holds 45 ms; then all LEDs cross-fade
  together with `cut_ms`. The output loop runs on its own clock and keeps moving towards
  the last measurement, so irregular capture timing does not shake the light.
- **Dark handling**: brightness follows the picture continuously (no gate). Only when the
  brightest LED stays below `dark_enter` (Oklab L 0.10) for `off_after` (1.5 s) does the
  output fade to off over `dark_fade_ms`; it comes back above `dark_exit` (0.16) within
  50 ms. Black frames keep being sent, so the stream never times out while running.
- **Grade**: shadow cut-off (a quarter of `profile.black_level`, soft knee), local contrast
  between neighbouring LEDs (`contrast`), saturation (`sat` x `profile.saturation`, only
  where there is colour, so grey stays grey), in Oklab. Pale, light colours (haze, a
  pastel sky: Oklab chroma under about 0.14, lightness over 0.45) get up to
  `1 + vibrance` (0.6) times the chroma and lose some light above lightness 0.55
  (`pastel_dim` 0.35), so the wall shows the tint instead of turning into a white lamp;
  colours under chroma 0.008 (white, grey) are left exactly as they are. Back to
  linear light, a colour outside the LEDs' range loses chroma at its own hue instead of
  having a channel cut off. Then `profile.local_boost` (see Calibration).
- **Wall solver** (`src/wall.rs`, `--quality full`): each LED lights a Gaussian patch of
  wall, sigma `psf_width` LED pitches (0-6), at the LEDs' physical positions, so the gap
  is modelled and nothing is smoothed across it. LED values solve
  `min |Kx - T|^2 + lambda |x - T|^2 + mu |Dx|^2` per linear channel with
  `T/2 <= x <= min(2T + 0.02, 1)` (projected Gauss-Seidel, 6 sweeps, warm start): sharper
  wall light where the picture has detail, without switching dim LEDs off next to bright
  ones. Then chroma the wall would lose by mixing neighbours (red next to green goes
  yellow-white) is put back on the LEDs, at most `1 + chroma_boost` times
  (`chroma_preserve` sets how much). With non-negative LEDs the wall can only get
  sharper, not sharp: a converged solve is about 10-25 % closer to the target.
- **Calibration** (`profile.json`): 3x3 LED mixing matrix, white gains, overall gain,
  hue-preserving clip, per-channel transfer exponent, brightness cap, dark fade. Up to
  here everything is left to right as mounted; `flip` (default on for this bar) only
  reverses the packet order.
- **Encoding**: DRGB8 picks the byte whose firmware wire level (its gamma table, copied
  from the firmware) is closest to the wanted linear level, and keeps the last byte unless
  the wanted level is `hyst8` (0.3) wire steps beyond half a step away: no toggling
  between two levels. DRGB16 sends linear duty; levels under `dither_floor` (0.3 wire
  steps, hysteresis to 0.15) are sent as 0, because the firmware would dither them
  between 0 and 1, which flickers.

## Options

Old flags keep working (`--sat`, `--spread`, `--max-bright`, `--attack-ms`,
`--release-ms`, `--off-after`, `--mode`, `--leds`, `--hz`, `--secs`, `--target`,
`--screen-width`, `--fade-ms`, `--test-zones`, `--restore-*`). `--strip N` now sets
`max_rows`; `--zones` and the `zones`/`row_decay` config keys are accepted and ignored
(every LED samples the picture itself); `--flip` reverses the profile's `flip`.
`--mode solid` with `--target wled` sends one colour to all LEDs; without `--mode` the
native firmware is per LED.

| Flag                                                  | Default                                 |                                                                                                                                                                                                             |
| ----------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--preset cinema\|gaming\|subtle`                     | cinema                                  | style values below                                                                                                                                                                                          |
| `--config FILE.json`                                  |                                         | any of the `--dump-config` `params` keys, applied after the preset                                                                                                                                          |
| `--set key=value`                                     |                                         | one key, applied last (repeatable)                                                                                                                                                                          |
| `--proto drgb8\|drgb16`                               | drgb8                                   | drgb16 needs firmware 0.3.0                                                                                                                                                                                 |
| `--quality fast\|full`                                | full                                    | fast: every second pixel column, no wall solver                                                                                                                                                             |
| `--hz` / `--capture-hz`                               | 30 / same                               | output rate / capture rate                                                                                                                                                                                  |
| `--profile FILE` / `--no-profile`                     | `~/.config/lugn-ambilight/profile.json` | calibration                                                                                                                                                                                                 |
| `--source screen\|pattern:NAME\|sim:SCENE`            | screen                                  | synthetic picture instead of KWin                                                                                                                                                                           |
| `--box auto\|full`                                    | auto                                    | picture detection, or always the whole screen (calibration patches)                                                                                                                                         |
| `--depth` / `--max-rows`                              | 0.82 / 192                              | how far down the picture is read (fraction of its height) / most rows of the top band                                                                                                                       |
| `--lower-weight`                                      | 1                                       | how much the picture below the top band counts (0 = top band only, up to 3)                                                                                                                                 |
| `--deep-slices` / `--slice-rows` / `--deep-hz`        | 4 / 48 / 10                             | KWin calls per deep round / most rows per cell / rounds per second (0 = off)                                                                                                                                |
| `--probe-hz`                                          | 1                                       | probes per second while the box is decided or the band sees a change (0 = no detection)                                                                                                                     |
| `--probe-slow-s`                                      | 8                                       | seconds between probes while the picture holds still                                                                                                                                                        |
| `--screen-width` / `--screen-height`                  | xrandr                                  | logical size of the primary output                                                                                                                                                                          |
| `--preview DIR\|auto`                                 | off                                     | write `DIR/preview.png` + `preview.json` every 0.5 s while `DIR/want` is younger than 5 s; `auto` = `$XDG_RUNTIME_DIR/lugn-ambilight`; files are 0600 in a 0700 directory and deleted when the client stops |
| `--fw-profile perf\|quality`, `--fw-post /path?query` | off                                     | POST to the bar's HTTP port at start (firmware 0.3.0 hooks)                                                                                                                                                 |
| `--under-ip IP`                                       | off                                     | also stream one colour to an LB100 strip under the desk ([Under the desk](#under-the-desk-lb100))                                                                                                           |
| `--under bottom\|average\|weighted\|top`              | bottom                                  | which part of the picture the strip shows (same as `--set under=`); `under_band`, `under_level`, `under_sat`, `under_slow`, `under_step` are `--set` keys                                                   |
| `--dump-config`                                       |                                         | print effective params, profile, patterns, presets as JSON                                                                                                                                                  |
| `--verbose`                                           |                                         | per-LED lightness and cut count in the stats line                                                                                                                                                           |

Presets (anything not listed is the same for all):

|        | sat | contrast | attack / release ms | slow ms | smooth ms | noise | cut ms | max_bright |
| ------ | --- | -------- | ------------------- | ------- | --------- | ----- | ------ | ---------- |
| cinema | 1.2 | 0.2      | 80 / 220            | 1500    | 40        | 0.02  | 45     | 100        |
| gaming | 1.3 | 0.3      | 35 / 120            | 500     | 15        | 0.015 | 25     | 100        |
| subtle | 1.0 | 0        | 220 / 700           | 2500    | 80        | 0.03  | 150    | 70         |

Simulated (`ambisim --width 1280`): settle after a cut cinema 233 ms; after a change in a
third of the picture (no cut) cinema 733 ms.

Every 2 s the program prints output and capture rates, the band grabbed, its mean and
slowest grab time and its mean grab time while a probe was capturing (if that is
clearly higher than the mean, KWin serialises the two connections), the probe's grab
time (all 14 lines) and analysis time and probes per second, why the box is what it is and the mapping in
use, per-stage times, its own CPU use (from `/proc/self/stat`), packets sent/skipped and
three LED values.

## Calibration

The profile describes this bar against this screen and wall. It is JSON, read at start,
re-read on SIGHUP and whenever the file changes (checked every 0.5 s). An invalid file
is rejected and the previous profile stays in use.

```json
{
  "white": [1.0, 0.92, 0.78],
  "transfer": [1.0, 1.0, 1.0],
  "gain": 1.0,
  "saturation": 1.0,
  "chroma_boost": 0.5,
  "psf_width": 1.5,
  "local_boost": 1.0,
  "balance": 0.0,
  "flip": true,
  "black_level": 0.0,
  "screen_mm": [1193, 336],
  "bar_span_mm": 496,
  "bar_gap_mm": 80,
  "bar_offset_mm": 0,
  "mapping": "auto",
  "window_overlap": 0.5,
  "crop_left": 0.0,
  "crop_right": 0.0,
  "skip_top": 0,
  "matrix": [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1]
  ],
  "bypass": false
}
```

`white` gains (0-2), `transfer` exponents per channel on linear LED levels (0.2-5),
`gain` (0-4), `saturation` multiplies the preset (0-3), `chroma_boost` (0-2),
`psf_width` wall spread in LED pitches (0 = no wall model; larger values from old
profiles are clamped to 6), `local_boost` (1-3) pushes each LED away from the bar's
mean colour so left and right stay apart after the wall has mixed them, in Oklab and
only along the LED's own hue: its lightness moves (within half to double its light),
its chroma grows at most `sqrt(local_boost)` times and its saturation never drops, so
no LED turns white or towards another hue; then the whole bar is scaled back to its
mean luminance (1 = off), `balance` (-0.5 to 0.5) dims
towards the left end when positive and the right end when negative, for a wall that
reflects one side less, `flip` = the wire order is right to left (true for this bar),
geometry in mm (see Pipeline; the gap is a starting guess - check it with `marker`),
`mapping` auto/physical/fit, `window_overlap` (0-3), `crop_*` screen fractions never used
at the sides (0-0.45), `skip_top` rows never used at the top (a panel), `black_level`
shadow cut-off (0-0.5; a quarter of it is applied as Oklab lightness, so 0.2 from an old
profile is now gentle), `matrix` (rows = output R, G, B) for gamut correction, `bypass`
= "before" view (white, transfer, gain, matrix, saturation off). The retired keys
`map_left`, `map_right` and `offset` are ignored.

Procedure (web UI, "Calibration"; takes a few minutes, room lit as usual for viewing):

1. Run the ambilight from the screen. **Show patch** puts a borderless always-on-top strip
   (`web/calib_patch.py`, Tk, default 650 px high so it covers the band) along the top
   edge and restarts the client with `--box full`; the bar shows what the pipeline makes
   of it. Look at the wall and the strip together. Hiding the patch turns detection back on.
2. `marker`: a white stripe at 25 % and a red one at 75 % of the width. With the whole
   32:9 width the mapping is _fit_, so red must be on the right (if not, toggle **Flip**).
   `sweep` checks the order while moving. For the physical layout look at a 16:9 video
   with "What the ambilight sees" open: the LED row should sit under the picture with the
   gap in the middle; adjust **LED span**, **Middle gap** and **Bar offset** to what is
   really there.
3. `white`: adjust **white gain R/G/B** until the wall is the same white as the screen
   (usually lower blue and green: WS2812 white is cold). **Overall gain** for brightness.
4. `grey75`, `grey50`, `grey25`, `greys`: greys must stay neutral and step evenly. If a
   grey turns tinted only when dim, change that channel's **transfer** (above 1 darkens its
   low end).
5. `primaries`, `red`/`green`/`blue`, `skin`, `warm`: **saturation** and the **matrix** (e.g.
   a little negative green in the red row if red looks orange).
6. `split` (red | blue): the wall between them should go magenta, not white. Raise
   **wall spread** until the solver's model matches how far one LED's light reaches, then
   **chroma boost** until the colours hold.
7. **Before/after** compares with the uncalibrated output; **Save as** stores the profile
   under `~/.config/lugn-ambilight/profiles/NAME.json`, **Load** makes one active.

The webcam path was left out on purpose (its automatic white balance makes it an
unreliable reference).

## Protocol notes (native firmware)

- UDP 21324, byte 1 = timeout in seconds: the client sends 2 and repeats an unchanged
  frame every 400 ms, changed frames at once; during dark it sends black frames, so the
  stream only times out when the client is gone.
- `drgb8`: `[2, 2, R, G, B, ...]`; the firmware applies its 2.2 gamma table capped at wire
  230, so the client chooses bytes for linear levels through a copy of that table
  (`color::FW_GAMMA8`, from `firmware-native/main/ws2812_hspi.c`, firmware 0.2.0).
- `drgb16`: `[0x20, 2, R16, G16, B16 (little-endian) ...]`, at most 40 LEDs, linear PWM
  duty, 65535 = wire 255; the firmware adds only its power limiter and temporal dithering.
  Firmware 0.2.0 does not understand it: keep `--proto drgb8` until the bar runs 0.3.0.
- Firmware 0.3.0 hooks (`--fw-profile perf|quality` -> `POST /profile?name=`, generic
  `--fw-post`): sent once at start, only with `--target wled`, off by default.

## Performance

`ambisim --bench` on this PC (5120 x 1440 screen, full-width band 5120 x 192 - the
worst case - the line probe and deep rounds at 10 Hz), per capture: analysis with the
deep merge and per-LED sampling 0.40-0.43 ms (`fast`: 0.29 ms), filter 1 us, grade 1 us,
wall solver 10 us, calibrate+encode 6 us; one probe analysis 0.42 ms; one deep round
(3 x 5120 x 40 px) 0.16 ms. About 1.5 % of one core at 30 captures/s, plus output at
60 Hz.

Measured live (KWin, 5120 x 1440, 30 Hz) before the deep slices: band grab 8.7 ms for
5120 x 192 (0.98 Mpx), 30 captures/s, probe 49 ms (14 calls) in its own thread, CPU
4.9 %. With ~4 ms fixed per call that is about 4.8 ms per further megapixel. Estimates
(not measured live) for the deep slices:

|                                      | pixels per round | estimated grab         | at 10 rounds/s                                    |
| ------------------------------------ | ---------------- | ---------------------- | ------------------------------------------------- |
| full-width picture: 3 x 5120 x 40    | 0.61 Mpx         | 3 x ~5 ms = ~15 ms     | ~150 ms/s of KWin calls, 25 MB/s through the pipe |
| 16:9 film: 3 x 2560 x 40             | 0.31 Mpx         | 3 x ~4.5 ms = ~13.5 ms | ~135 ms/s, 12 MB/s                                |
| for comparison, one 5120 x 600 block | 3.07 Mpx         | ~19 ms                 | ~190 ms/s, 123 MB/s                               |

The top band stays at 30 captures/s in its own thread. The pipe copy is most of the
client's CPU (the 118 MB/s of the top band gave the 4.9 %), so the slices should add
about 1 % (expected total ~6 %), a single deep block about 5 %. These figures are for
sliced reading (`deep_live=0`). Read live, a blue dot in the middle of a 3657 x 1029
logical screen reached the wall about 0.2 s after the screen (0.74 s sliced), for a
20 ms grab and about 16 % of one core. In the stats line,
`during deep` is the band's grab time while a deep grab ran (higher than `grab`: KWin
runs them one after the other), `deep ... ms` the time of one round's 3 calls. If it
costs too much: `--deep-hz 5` (0.5 s per sweep of a 1440-high picture becomes 1 s),
`--deep-slices 2`, or `--lower-weight 0` (top band only, as before).

With `depth` 0.82 the live grab is about 50 % taller than with the earlier 0.55 (on a
1440-high picture 1181 rows instead of 792); its cost was not measured live yet.

Each grab reads into a buffer of the right size reused across captures, through a
1 MiB pipe (fewer copies and wake-ups). Analysis, filter and render allocate nothing
per frame except the hand-over of the bins between the threads.

## One-time authorisation (screen read)

KWin only lets a program read the screen through `org.kde.KWin.ScreenShot2` if a
desktop file names it:

```ini
# ~/.local/share/applications/lugn-ambilight.desktop
[Desktop Entry]
Type=Application
Name=Lugn ambilight (prototype)
Exec=/home/<you>/.local/bin/lugn-ambilight
NoDisplay=true
X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2
```

Copy the binary to that `Exec` path, run `kbuildsycoca6`, and start the program.
Remove the desktop file to withdraw the permission.

## What was measured on the bar (stock firmware 38)

Verified on the real device with a webcam (30 fps) pointed at the rear LEDs.

| Question                                                 | Result                                                                                                                                                                                                                              |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TCP 55443                                                | 60 commands per minute, then `client quota exceeded`; `set_music` is not supported.                                                                                                                                                 |
| UDP 55444 (`udp_sess_new` token, keep-alive every ~10 s) | No quota, no per-datagram reply. Colour changes tracked up to 30 Hz; higher rates could not be observed with a 30 fps camera.                                                                                                       |
| Latency                                                  | `bg_set_rgb` + `bg_set_bright` with `sudden`: 40-60 ms (camera limited). `bg_set_scene` always fades ~280 ms, so it is not used. Screen change to lamp, end to end: 60-120 ms.                                                      |
| Brightness                                               | `bg_set_rgb` ignores the value (brightness) of the colour; `bg_set_bright` sets it. 1 % is still clearly visible; `bg_set_power off` is needed for dark, and it works over UDP.                                                     |
| Zones                                                    | `set_segment_rgb` takes at most 3 colours (2 values = halves, 3 = thirds, extra values ignored), hue and saturation only, always full brightness. `bg_set_bright` or `bg_set_rgb` leaves segment mode again.                        |
| Individual LEDs                                          | Not reachable on stock firmware. 87 candidate method names were tried (segment, LED, pixel, chroma, fx, ambient ...); only the documented methods exist. `udp_chroma_sess_new` returns a token but no frame method follows from it. |
| Custom firmware                                          | The 40 rear LEDs are WS2812. The native firmware in `firmware-native/` (see its `PROTOCOL.md`) drives them per LED.                                                                                                                 |

## Limits

- Stock firmware: `solid` is the main mode; `zones` cannot dim, so dark scenes leave
  full-brightness colour at the segments that are not 0.
- The picture box needs the video to move (a paused video in a window is only found
  once it played) or symmetric black bars. A full-screen video whose border area stays
  completely still for over a minute while only a rectangle of video shape inside it
  changes would be taken for a window.
- `xrandr` names the primary output and KWin gives its logical size, which is what
  captures take (with fractional scaling Xwayland may report the panel's pixels). Pass
  `--screen-width` and `--screen-height` to override. The mm sizes are profile values.
- With `deep_live=0` the deep part lags the top: a change only below the top band shows within 0.1-0.5 s
  (one sweep), smoothed over another 0.25 s. A light moving down through the range
  shows a slow swell as it leaves the top band (the tests allow one), no flicker.
- What the tests prove is the signal path (synthetic pictures, firmware model). How the
  wall looks, the right `psf_width`, white point and transfer need a person at the wall.

## Web UI (`web/lamp_ui.py`)

Runs on the PC, not on the lamp. Standard library only; no authentication (binds to
127.0.0.1 unless `--bind` is given).

```sh
python3 web/lamp_ui.py --port 8099      # then open http://127.0.0.1:8099
# options: --lamp IP|auto (default auto: found by UDP broadcast; an address is tried first),
#          --broadcast ADDR (default 255.255.255.255), --ambi-bin PATH (default
#          ~/.local/bin/lugn-ambilight), --config-dir DIR (default ~/.config/lugn-ambilight),
#          --settings FILE (default ~/.config/lugn-ambilight-ui.json)
```

Rear: **Auto** (follows Lugn, see [Auto mode](#auto-mode-follows-lugn)) / off / solid
colour / ambilight / test effects; the chosen mode comes back after a restart.
Ambilight: presets (the one manual Ambilight runs and whose overrides are shown),
output protocol,
quality, rate, brightness cap, picture detection (`box`, `probe_hz`, `probe_slow_s`), style overrides
(empty = preset value; `depth` - how far down the picture the light looks - and
`lower_weight` - how much the lower picture counts - among them, each with a
plain-language hint); saving restarts the client. **What the
ambilight sees**: while that panel is open the UI touches `$XDG_RUNTIME_DIR/lugn-ambilight/want`
and shows the client's preview (picture box, band, the lower range dashed pink and the
last round's slices solid pink, each LED's sample area, the colours
sent at the LEDs' positions) and its text (box and why, band, mapping, rates, client
CPU). Calibration: patch on/off and pattern, live sliders with a one-line explanation for
every profile value (sent to the client at once, by file and SIGHUP), flip and mapping,
the mixing matrix, before/after, **Reset to defaults (keep white point and saturation)**,
reset everything, save and load named profiles. Front white, lamp status, diagnostics,
keepalive and revert to stock as before. `/confirm` is deliberately not in the UI.

The UI passes `--box`, `--probe-hz`, `--probe-slow-s`, `--preview` and each style
override (`lower_weight` among them) only to a client that knows them
(it asks `--dump-config`), so an older installed binary keeps working. Old settings lose
`strip`, `zones` and `flip` (the profile owns flip now), and their style overrides move
to the preset that was selected; old profiles keep their white
point and saturation, a wall spread over 6 is clamped and the retired mapping keys are
dropped. Every UDP send to the lamp is guarded: a send that times out or finds no route
is dropped and shown as "last send error" in the status line (it used to end the effect
thread). All inputs are validated; bad values get a JSON error, never a crash.
