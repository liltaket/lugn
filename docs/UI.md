# UI, Nest Hubs and DashCast

## Where to look

The sections to open instead of the whole file:

- [Live Hub state](#live-hub-state) — SSE stream, snapshot contents, connection limits for Hub displays
- [Operational control panel](#operational-control-panel) — the web panel (`web/`): what it shows, operator actions, Clerk sign-in and sessions
- [Current Hub dashboard](#current-hub-dashboard) — Hem layout: clock, climate, lighting tiles, music controls
- [Hub responsiveness rules](#hub-responsiveness-rules) — rendering rules that keep clicks and the pointer bridge fast on the Hub
- [Hub pages](#hub-pages) — the pager (`src/ui/pages.js`) and the whole-screen pages Hem, Musik, Foto, Kameror, Klocka, Väckning, Info
- [Greeting, computer and settings pages](#greeting-computer-and-settings-pages) — the Hälsning, Datorer and Inställningar pages
- [The presence chip](#the-presence-chip) — presence capsule on pages other than Hem
- [Duo peeking in](#duo-peeking-in) — the Duolingo reminder on Hem's cards and over other pages
- [The dial on the Hub](#the-dial-on-the-hub) — what the bar's wireless dial does, shown on every Hub
- [Hub rules on the page](#hub-rules-on-the-page) — how the page applies [Hub rules](HUB-RULES.md): pages, brightness, labels
- [Leaving a quiet Musik](#leaving-a-quiet-musik) — the five-minute return from an idle Musik page
- [Musik with lyrics](#musik-with-lyrics) — lyrics layouts and the navbar buttons
- [Hub roles and access](#hub-roles-and-access) — `bed`/`desk` roles, per-Hub secret path, listener separation
- [DashCast lifecycle](#dashcast-lifecycle) — how Lugn launches, monitors and relaunches the Cast receiver
- [Configuration sections](#configuration-sections) — web panel sections and the music automation settings editor

## Live Hub state

Hub displays subscribe to the existing runtime state stream through their private
`/k/<token>/display-api/events` path. Each connection receives a current full
snapshot and coalesced state changes; five-second heartbeat snapshots also
refresh environment and Cast status. A reconnect receives current truth rather
than replaying obsolete commands. The same Host, path credential and Origin
checks protect the stream; connections are limited to two per configured Hub.

A snapshot carries what the pages draw. It leaves out the diagnostic and timing
logs, automation holds and inline desktop covers (covers come from the artwork
route). Of the lighting commands it keeps only whether the current scene still
waits for a lamp: one pending entry with the scene revision, or none. Of each
lamp it keeps what it reports, what it is asked to show and its availability
and presets, not the scene baseline or who set each property. Of each computer
it keeps its availability, freshness and session, whether it is locked or idle,
the application in focus and its media without covers or playback positions,
not the agent's clocks, sequence numbers, browser or window lists. Of the music
commands it keeps those pending, the latest request to each player and any
read-back newer than the player's last observation, and of each player's
decisions the latest eight. A player's `observedAt` is only compared with those
read-back times, so it is capped at the newest shown read-back time (0 with
none): a player re-observing the same values sends no new snapshot. A page that
needs more must widen `src/runtime/display-state.ts`. Page files are sent
gzip-compressed to a client that accepts it and are still read from disk on
every request. They carry a content hash as `ETag` with `Cache-Control:
no-cache`, so a reload asks for every file again but an unchanged file comes
back as `304 Not Modified` instead of in full; the check comes before any
compression. This replaces `no-store` on purpose: the files may now sit in the
Hub's disk cache, but they are revalidated on every load, so an update on disk
is picked up on the next reload as before.

To a client that accepts gzip the state stream and the state reply are sent
compressed too; others get them as plain text. The state stream keeps one
fast (`level: 1`) deflate context for the whole connection and flushes after
every message and heartbeat, so each one decodes as it arrives and a snapshot
that differs little from the one before costs a few hundred bytes instead of
the whole snapshot.

The display rejects older state/delivery revisions within a server instance.
An instance ID allows recovery after runtime restart while delayed reads from
retired instances remain ignored. Streaming silence or errors trigger polling
every two seconds and reconnect backoff from one to thirty seconds. Displays
without EventSource keep polling. Healthy streams retain a fifteen-second
verification poll; hidden pages close the stream and visible pages reconnect.

While a stream message is still on its way to a slow Hub, Lugn queues nothing
more on that stream; the newest snapshot follows once it has drained. A stream
that drains nothing for fifteen seconds is closed, and Lugn logs each stream it
loses as `display stream closed` with whether the Hub left, it stalled or it
failed. A Hub shows the lost-connection notice and disables its controls only
when a read fails with nothing fresh for twenty seconds, when nothing fresh has
arrived for thirty seconds of visible time, or when Lugn's answer cannot be
used. Shorter interruptions keep the last picture. Once the stream is back the
Hub reports the interruption (cause, length, whether the notice showed) as a
`link` report, which Lugn writes to its log.

Wireless dial events (`event: dial`) are carried on a dedicated, uncompressed
SSE stream (`/k/<token>/display-api/dial-events`, same auth, Host/Origin checks
and two-per-Hub limit, with `TCP_NODELAY` and a 25 s keepalive comment) so each
small view writes straight to the socket without waiting on zlib, the libuv
threadpool or compressed snapshots. While the dial is turning, the main state
stream coalesces intermediate lamp-feedback snapshots until the knob has been
still for 250 ms (or at most 500 ms during a continuous spin), leaving the Hub's
CPU free to paint the overlay. A Hub that only holds `/display-api/events` open
(before reload or while `/dial-events` reconnects) still receives `event: dial`
on the main stream as a fallback; each view carries a server instance tag (`sid`)
and monotonic sequence (`seq`) so the overlay drops duplicates and out-of-order
views without blocking after a restart. A blocked stream keeps only the newest
view and sends it once drained. Hubs that poll do not get them. See
[The dial on the Hub](#the-dial-on-the-hub).

Selected scenes show sending, waiting for lamps, and confirmed states separately.
Reported music volume is labelled `Nu`, or `Senast` when the player or Lugn is
unavailable. Requested volume is a separate fact in Details. Command acceptance triggers a
fresh status read and never invents an observed state or physical convergence.

## Operational control panel

The initial web surface is a focused lighting panel. It shows current presence,
integration health, configured scenes, and every mapped light's availability,
desired values, reported values, and ownership. Operators can select or reapply
a scene, toggle a mapped light, and adjust its brightness when the adapter
reports that property. Command acceptance remains separate from device
feedback. As for Hub scene taps, a panel scene request (select or reapply) is
answered once the scene is committed and every lamp's command has been sent,
not when the slowest lamp acknowledges; lamp failures show on the lamp as
before. After an action the panel reads the overview at once only when its
live stream is not open; otherwise the stream brings the change, and the panel
reads the overview once if no snapshot has arrived since the request two
seconds after the response.

The panel supports optional Clerk sign-in. Lugn verifies the signed Clerk
session token, applies the configured server-side user policy, and creates a
short-lived same-origin session with CSRF protection. The Clerk secret key is
server-only. The API bearer token remains available for machine clients and
does not sign humans into the panel. Keep the HTTP service on loopback and use
an SSH tunnel for local operation, or configure the exact TLS proxy origin in
`http.trustedOrigins`. The existing typed capabilities remain the only path to
device commands. Clerk project sign-up settings control who can create an
account; the Lugn allowlist can restrict which authenticated users may operate
the panel.

This panel is for observing and tuning configured lights. Editing Home
Assistant mappings and broader room systems remain future UI work.

The panel reads one overview (`GET /ui/api/overview`) and then follows the
live stream (`GET /ui/api/events`). Both carry room state without what the
panel never reads: the diagnostics and fast-path timing logs, the lighting
command ledger (`state.commands`), the room session and inline desktop covers
(covers come from the artwork route). The bearer-token `GET /state` and
`room.getState` keep the whole state. The stream sends a snapshot only when
something besides counters and clocks (`deliveryRevision`, `generatedAt`,
`revision`, `updatedAt`, `evaluatedAt`) changed; otherwise its 15-second
heartbeat is a named `heartbeat` event carrying just `instanceId`,
`deliveryRevision`, `generatedAt` and `state.revision`/`state.updatedAt`, which
the panel applies to its last snapshot and redraws, so texts that count time
keep moving. While the stream is open and has delivered a snapshot or
heartbeat within 20 seconds, the panel does not read the overview on its
15-second timer; a closed or reconnecting stream, or one that has stalled
while open, falls back to that read on the next tick.

The web panel also manages lighting presets. Each preset has a separate edit
button; the inline editor provides a name, inclusion checkbox and 0–100% slider
with an exact numeric input for each configured lamp. Zero means off. Excluded
lamps retain their existing intent when the preset is activated. New presets
start from the selected preset, or from current desired lighting when none is
selected. Saving changes the definition while retaining the previously applied
lighting across restart; **Spara och aktivera** additionally
uses the existing scene activation capability. Live state updates preserve the
open draft. Deleting or discarding unsaved changes requires an inline
confirmation. Deleting an active preset retains the current lamp intent.

Preset definitions and deleted built-in presets are persisted separately in
`<statePath>.scenes.json`, loaded after the generated room presets, before
restoring lighting intent. Writes are atomic and must succeed before changes
are published. A saved preset that names a light no longer in the configuration
(renamed or removed) loads without that light, with one warning per preset
naming the preset and the light; a preset left with no configured light is not
offered. The file itself is not rewritten for this, and saving other presets
keeps those entries, so a light that is configured again is back in its
presets. Editing or deleting such a preset stores only what the editor shows.
A file that is unreadable or invalid in any other way, including an invalid
entry for a light that is not configured, is still ignored as a whole, and preset saving stays off until it is fixed, so it is never replaced
by the fallback presets. Edits require a web session, same-origin request and CSRF token;
stale edits are rejected instead of overwriting newer changes. **Helt släckt**
remains a protected system action; the configured automation default can be
edited but cannot be deleted. Nest Hubs keep their activation controls and
receive updated presets, with no preset editor on their pages.

The Datorer page also has a **Skärmstyrning** section for computers configured
for display sleep and wake: the live status per computer and a settings form
(master switch, waits, away, sleep after inactivity, ignored blockers, waking).
Saving requires the same web session, same-origin request and CSRF token as other
edits, is checked against the settings generation so stale edits are rejected,
and applies at once. See [Computer integration](COMPUTER.md#settings-in-the-control-panel).

The Datorer page also has a **Datorljud till WiiM** section for the agent's fast
WiiM Optical switching: the live status per computer and a settings form (master
switch, how long sound must last, silence that ends it, sensitivity, WiiM
address, sound output). Saves use the same session, same-origin and CSRF checks
and generation conflict detection. See
[Computer integration](COMPUTER.md#fast-wiim-optical-switching).

The panel's own files under `/ui/` are sent gzip-compressed when the browser
accepts it (text only; fonts and images as they are), compressed once per
version of a file. Each carries a weak `ETag` with `cache-control: no-cache`,
so the browser keeps the file and asks each time; an unchanged file is a
bodyless 304. Files are still read on every request, so an edit is served at
once. The service worker does not change: it still fetches from the network
and only falls back to its offline copies.

## Current Hub dashboard

Lugn serves its own room dashboard for Nest Hubs. It is a custom Lugn page, not
a Home Assistant dashboard. The primary layout fits the Hub screen without
horizontal or vertical scrolling. The Hub presents clock, climate, paged lighting
scenes, all-off, routines, camera, and music controls. Bed keeps text and controls
outside the top-right system-overlay area; cover art may extend underneath it.
Camera images keep their original proportions.

The primary controls are large room-light preset buttons:

- Helt släckt
- Mysljus
- Vardagsljus
- Filmkväll
- Fokus

The rest of the one-screen view shows:

- room occupancy and person count;
- Home Assistant home/away status (`Hemma`, `Borta` or `Hemstatus okänd`);
- local time and date;
- temperature, humidity, CO₂ and PM2.5, with missing or stale values marked;
- music playback/title and volume, with Spotify DJ and Optical preset buttons,
  play/pause and the Automatisk/Manuell volume selector.

The layout (2026-11) is drawn 600 px tall and scaled to the Hub's viewport; the
canvas takes the viewport's full width. The room is on the left: date over the
clock, the air values on one line, the person count in a capsule (tapping it
sets the count to 1), the five room scenes in two rows, and one bottom row with
Släck allt and the cameras (Entré, Framsida) as direct choices. Custom
`scene.custom_*` presets (the Govee scenes) stay in the control panel and are
not shown on the Hub, and the Hub has no scene paging, Villkor, Rutiner or
Musik buttons. Music is the right column: the artwork at the top in its own
proportions over a blurred copy of itself, the source switch, the title, and
one capsule holding the volume selector and play/pause. The ring around
play/pause shows the playback position (Home Assistant `media_position` and
`media_duration`, or the computer agent's MPRIS `Position` and `mpris:length`),
and a thin bar under the capsule shows the reported volume. The Hub has no
volume `−` / `+` buttons. When nothing plays and no camera shows, the music
column narrows and the room controls widen; it shows a resting record and the
two sources as play buttons. An open camera takes the top of the music column
and music becomes a compact card under it.

The right column holds at most two live activities: a top card and the music
card under it. While the optional 3D printer (see
[3D printer](CONFIGURATION.md#3d-printer)) prepares, prints or is paused, and
for `resultVisibleMinutes` after it finishes or fails, the print takes the top
card: the model's cover image on a pale plate, the printer's name, the task
name, the percentage, time left with the estimated finish (or the stage, such
as `värmer bädden`, when the printer is not simply printing), a green
progress bar, and the layer count (nozzle and bed temperatures while it heats).
The task name fits two lines: one name keeps up to 60 characters, and several
parts read `Stand + Box + 5 till`, with the names shortened first so the count
always shows. A round lamp button at the end of the percentage row switches
the printer's chamber light; it appears only while Home Assistant reports the
light on or off, shows the tapped state at once and pulses until Home
Assistant confirms it. While the light is on, the button fills warm and the
plate the model stands on turns warm too. The card is flat like the music
card; the status color appears in the progress bar, and in the words only
for a paused or failed print.
A paused print turns amber and a failed one red. A camera has priority and
borrows the top card; the print and the music then share the lower card. Music
keeps it while it plays, unless the print is paused, finished or failed; a chip
on the camera (`A1 45 %` or `Musik`) swaps the two until the camera closes.
The Hub never starts, pauses or stops a print.

There are no individual light sliders on this Hub view.
Home/away gates automatic lighting and music behavior only; the explicit
preset, playback and volume controls remain available while away.

The volume step logic below remains in `display.js` but has no visible buttons.
Volume steps and their boundary buttons use the latest pending requested volume,
falling back to the reported volume after confirmation, failure, expiry or an
external change. The displayed current volume remains the player's observation.

The volume controls reflect backend authority and observed values. Detailed
policy explanations remain available in the desktop control panel.

The music panel stays visible for two minutes after a trusted playback pause;
the last loaded cover remains visible during that interval. For the first 30
seconds the title shows as it was; after that it reads `Senast spelat: <title>`
(a computer's media reads `Pausad`, then `Senast spelat`). `Musik` can keep the
panel open longer. Changing source or losing trusted observations clears retained
media. Playing artwork can tint the dashboard; otherwise the palette is neutral.

The compact Automatisk/Manuell buttons in the volume strip select temporary
per-player authority. The highlight comes from backend ownership, with neither
selected when no controller is active. Manual claims current trusted volume
without sending a volume change; Auto releases that player's hold and re-evaluates
eligible volume policy. Both leave playback/Pause independent. Backend reasons
explain offline, unsettled volume and active fades. The soft Manual selection
ends on meaningful room/count/home/enable transitions; real volume adjustments
keep their existing continuity. See [temporary authority](MUSIC.md#temporary-hub-authority-selector).

Manual volume continuity counts down only when the backend supplies a confirmed
absence deadline. The countdown uses server time plus elapsed client time; at
the boundary the dashboard waits for backend authority instead of releasing a
hold itself. A lost connection marks authority/activity unknown and preserves
last reported values.

Playback explanations come from the shared backend policy. They distinguish
manual Pause, home/away, unknown/empty presence, the 23–06 automatic-start gate,
and eligibility for the next confirmed entry. Enabling volume automation does
not disable or enable playback automation. Pending, failed and unconfirmed
commands remain separate from reported playback. When a Pause hold exists,
`Spela` explicitly releases it even if the player still reports playing after
a failed Pause; volume ownership stays independent.

The `music.getPolicy` capability exposes current volume and playback reasons
and the selected player’s bounded process history.

After command acceptance the Hub waits for a new status read started after
acceptance before enabling the controls again. An earlier background poll is
allowed to finish first, but cannot replace that fresh read.

## Hub responsiveness rules

The Hub's main thread is slow, so the page follows a few rules that keep
clicks and the pointer bridge responsive while something plays:

- The playback ring is two clipped half rings that are only rotated
  (`transform`, composited). A transition of the progress value itself would
  restyle and repaint the page every frame while music plays.
- Nothing inherited that changes per frame may be transitioned on `#app-root`
  or any ancestor of many elements. The artwork theme (`--art-*`) therefore
  changes once: the page background cross-fades on its own layer
  (`#app-root::before`, opacity, composited; the script holds the previous
  look in `--hold-image` / `--hold-color` for 1.5 s), and the few cards that
  carry a theme color fade it locally (`--fx-panel`, a non-inheriting
  `<color>` property per card). The blurred artwork and camera copies are their
  own layers so a card repainting does not blur them again.
- A state message that differs from the last drawn one only in
  `deliveryRevision` and `generatedAt` (the stream heartbeat) is not parsed or
  rendered; only the clock reference moves. Any other difference, a poll or a
  reconnect draws in full.
- `pulse()` restarts an animation class once per frame at the start of the next
  frame, not with a forced reflow in the middle of the render. A command only
  redraws the controls of its own kind while pending. Hub command POSTs send
  `x-lugn-snapshot: 1` so the server returns the fresh snapshot in the same
  response, avoiding a second `GET /display-api/state` round-trip. For Hub
  scene taps (`POST /display-api/scene`), the server answers as soon as the
  engine commits the scene intent and starts dispatching to the lamps, so the
  tile moves immediately to its `awaiting` (`Valt · väntar på lampor`) state
  and only shows `confirmed` (`Bekräftat`) once lamp observations confirm it.
- Releasing a press redraws only if a render was held back during the press.
- Animations change only `opacity` and `transform`, never in their keyframes a
  `transform-origin`, a filter or a background position (those cannot be
  composited and run on the main thread in every frame). A lit scene tile's
  color, highlight and glow are a layer of their own (`::before`) that fades
  by opacity; the tile's text turns dark or light in one step a little into
  the fade. The pending indicator is a soft opacity pulse inside the tile's own
  rounded bounds (without toggling `overflow: hidden`). The two `.theme-bg`
  cross-fade layers stay promoted (`will-change: opacity`) so theme swaps and
  foreground updates inside the always-promoted pager track do not split and
  re-rasterize the screen. New Hem artwork fades and settles without an
  animated blur.
- While Hem is not the page on screen it plays nothing: `pulse()` restarts
  nothing there (and takes a stale class off), the theme background swaps
  without its fade, the ring's halves do not transition, and Hem's endless
  animations (scene request, pending sweep, camera placeholder, print light)
  are paused. An animation off screen is not composited, so it would tick on
  the main thread for nobody (on a track change on Musik that was about twice
  the frames).
- Pictures drawn into a canvas (the Foto veil) are cut and decoded from the
  picture's bytes with `createImageBitmap` of a Blob, which decodes off the
  main thread; drawing an `<img>` into a canvas decodes it again on the main
  thread.
- While Hem is paged away, its 1 Hz clock tick keeps the connection watchdog
  and the clock and date current (Hem shows them as it slides back into view)
  and skips Hem's other redraws until Hem returns on screen.
- On Foto, corner text legibility relies on static radial shades rather than
  live `backdrop-filter` blur over drifting images, and neighbour preparation
  waits for an active swipe to settle and skips building the fallback queue
  when smart neighbour groups are present.
- On Musik, playhead polling pauses once playback is paused and resumes on the
  next play, seek or track change.
- Computer telemetry (`computerStats`) is served on demand from
  `/display-api/computer-stats` only while the Dator page is prepared or open,
  so steady-state `/display-api/events` streams do not re-render every Hub when
  CPU/network stats tick.
- When nothing visible has changed since the last SSE frame, the 5 s heartbeat
  sends a compact `{ heartbeat: true, state: { revision }, deliveryRevision,
generatedAt }` frame instead of repeating the full snapshot, and initial/wake
  `/display-api/state` responses share the same stream-key deduplication so the
  dashboard renders once rather than twice.
- `/display-api/photos` caches its serialized and gzip-compressed listing per
  library revision.

## Hub pages

The Hub dashboard is the first of several whole-screen pages (`src/ui/pages.js`,
`pages.css`, `page-views.js`): **Hem** (the dashboard above), **Musik** (Hem's
music full screen: cover over a soft, enlarged copy of itself, source, title, artist,
progress with elapsed and total time, previous, play/pause, next and the volume;
the Spotify DJ and Optical choices when nothing plays), **Klocka** (large clock,
indoor air and presence) and **Info** (connection, stream, revisions, memory,
screen, browser, and an opt-in swipe probe). Tapping the cover on Hem opens
Musik; the controls on and around it keep their own actions. Musik has no
permanent dock: its scenes are in the navbar (below), and while that is open
the content lifts and the cover shrinks to make room (transform only). **Foto** (right after
Musik; the order is Hem, Musik, Foto, Kameror, Klocka, Väckning, Info, Inställningar) is a picture frame over a public iCloud shared album (see
CONFIGURATION.md): one to three pictures at a time in changing layouts (a
landscape full screen, two portraits, a portrait with a landscape, three
portraits, a landscape with two portraits, three landscapes, two panoramas; a
portrait never stands alone with black around it unless nothing else is left).
When the server has looked at the pictures (or at least at their times and
places) they play in related groups of four to six, split over two or three
slides (2 + 3, 3 + 3, …): pictures from one outing, place, or the same people,
drawn again each round so the same picture meets new company. A group has one
name, always at the lower right and always built the same way: a small kind
word (RESA, PLATS, TEMA, DAG, MÅNAD, ÅR, MED, MINNE), the name (`Lesko`,
`Stranden i Marstrand`, `November 2026`) and a line below with the time or the
people, with dots showing which slide of the group is on screen (see
[PHOTO-INTELLIGENCE.md](PHOTO-INTELLIGENCE.md)). The time of day is always at
the upper right, large enough to read across the room (58 px, over a soft
shaded corner), redrawn once a minute and never while the pager moves. The
three corners that carry text (clock upper right, name lower right, music
widget lower left while music plays) are shaded with a radial gradient, as much
as the picture in that corner needs: the server measures each picture's corner
brightness once (`lu`) and a slide gets level 0, 1 or 2 per corner from the
picture that lies there; mid and bright corners also get a 3 px blur on a smaller
area right in the corner, switched on only when the slide has settled (not during
the fade) and off for good with the Hub's localStorage `lugn.photos.blur` = `off`. Without
neighbour lists from the server (an older server, no analysis) the page plays as
before: pictures taken close in time and place are played near each other, with
a quiet caption of place and date. The **navbar** (`quick-menu.js`, `#hub-nav`) is one bar over the pager on every page
after Hem (Hem has none). It does not move with the pages: it stays open when
a swipe or one of its buttons changes page, and takes the new page's context.
It slides up from the bottom edge when the mouse moves over the page (a real
mouse, or the Hub's bridged one, which `pointer-bridge.js` announces as the
window event `lugn:pointer-move`) or the page is tapped. It has two parts that
slide in together: the scenes up from the bottom edge, one row, the same on
every page and in the same place, and a top row down from the top edge with what
changes with the page. There, a back button stands at the left (only where the
page has a level to go back from; beside whatever else has that corner) and the
page's buttons share one glass capsule at the right, each shown only where it
applies: Musik (not on Musik), Kameror (not on Kameror, nor where Hem has no
cameras), on Foto the next picture and on Musik the lyrics. On the Bed Hub the
capsule stands left of the Hub's own overlay in the top right corner. Pages make
room by moving: Musik lifts a little, Kameror lays its grid out between the two
rows and moves the tiles there, Foto moves its clock down and its music widget
up, and Info moves down. A soft veil, drawn from each picture's own bottom edge
(no blur is computed), short dark floors along both edges and a very thin
dimming of the whole page make the buttons readable. The buttons are glass; the
lit scene is the page's own colour in glass (Musik: the cover's), not a solid
fill.

**Back and forward** (`hub-history.js`): the mouse's side buttons, on the Hub
through the pointer bridge or with a real mouse in a browser. Back first closes
what lies open over Hem (camera view, details pane, morning form), then leaves
one large camera for all cameras, then returns to the previously visited page,
ending on Hem. Forward takes the last step again; a closed overlay stays closed.
Swiping or pressing the way back by hand counts as going back.

How it opens decides how it closes. Opened by the mouse, it goes when the mouse
leaves the screen (a real mouse's `mouseleave`, or the bridge's
`lugn:pointer-leave`) or has been still for four seconds. Opened by a tap it
goes after eight seconds, a tap beside it or when Hem is shown. A tap that
closes it also ends the hover: moving the mouse a little afterwards does not
bring it back until the mouse has left the screen or rested for five seconds.
The picture stays while it is open. On Foto the music widget (pause, title and
artist; Hem's own play button is pressed) is there whenever music plays, at the
lower left (a long title is cut with an ellipsis at about a third of the screen), and is
lifted over the bar while that is open; the caption sits at
the lower right. Musik, Klocka and Info have the same bar, and no longer show a
dock all the time. The picture veil is only on the pictures that reach
the bottom edge of the screen (not on the upper ones of a stack). Each picture
drifts and swells about ten percent over the time it is shown (one transform
animation per picture; paused while the page is away; off with the Hub's
localStorage `lugn.photos.kenburns` = `off` or reduced motion). A slide is built off screen, every picture is decoded before it is
shown and only the slide's opacity animates; nothing changes while the pager is
moving, and the page releases its pictures when it is two pages away.

**Kameror** (after Musik) shows every camera at once in a grid; a tap shows
one large, and tapping the small camera view on Hem opens the page on that
camera. It has the same navbar as the other pages (Hem's scenes slide up
from the bottom edge on mouse movement, or on a tap beside the cameras, or on
the large camera). A tap on a camera shows it large and brings the navbar up with
a back button that returns to all cameras; there is no other back button on the
page.
It asks the server for pictures only while it is the shown page; see
[Event camera previews](CAMERAS.md#the-camera-grid-page).

The navbar holds a **scene dock**: a few large choices from Hem's scenes (not
the custom ones, nor Mysljus, Musik and Party): Fokus, Vardagsljus,
Filmkväll, Dynamisk, Sleep on Bed, at most five, with Släck last, drawn as
pictures only (the name is the button's label and tooltip; a scene without a
picture shows its name). Its buttons send what Hem's scene buttons send and
show the state Hem's buttons show (selected, pending, waiting for lamps). Musik
reads title, artist, source and cover from Hem's music card, so the same pause
grace, computer media and retained artwork rules apply, and play/pause sends
Hem's playback command. Its progress bar is one compositor animation from the
current position to the end of the track, run only while Musik is shown.

The time bar and the volume bar on Musik can be adjusted: drag or tap with a
finger or the mouse (also the bridged one), scroll the wheel over them (up or
right is more: 2 percentage points or 5 s a notch) or use the arrow keys. They
look as before; the area that takes the press is taller than the line, and a
knob shows while a bar is held, hovered or focused. Volume is sent during a drag
(at most every 0.3 s) and on release, one request at a time. A seek is sent on
release. The chosen value is shown until the player reports it (volume at most
4 s, position 5 s). A bar that cannot be adjusted is only a picture, and a swipe
over it turns the page. Previous, next and seek follow what plays: the player's
own track, or behind the computer input the computer's playing media, as far as
it supports each (see [COMPUTER.md](COMPUTER.md#optional-optical-playback-control)).
On the computer input the two buttons stay, disabled, while it cannot take them,
and there is no time bar while it is paused.

A swipe with a finger or
the desk Hub's bridged mouse, a horizontal wheel or trackpad, a vertical wheel
notch outside scrollable areas and the arrow keys turn the page; small dots at
the bottom show where you are. A swipe turns at most one page. Taps and
vertical moves stay with the page, but a press that moved more than 10 px in
any direction is not a tap: the click that may follow it (the browser's after a
mouse drag, or the pointer bridge's) is swallowed.

The pager follows the responsiveness rules above:

- Only the track moves, by `transform`, and it is always its own compositor
  layer (lifting it only for a swipe made the first frames raster it, a 50 to
  100 ms frame on a Hub). A drag writes one transform per move;
  the settle after release is one Web Animation sampled from a spring, so it
  runs on the compositor and a busy main thread does not make it stutter.
  Past the first or last page the track follows with resistance.
- The current page is `active`; its neighbours are `near` (painted, static, so
  a swipe reveals them at once; they are drawn from the latest state in idle
  time, about 1.5 s after load and then every 2 s while nothing moves, never
  by the press that starts a swipe); every other page is `off`
  (`content-visibility: hidden`). Page timers run only while their page is
  active (Klocka's minute also while it is a neighbour). Pages other than the
  current one are `aria-hidden`; only `off` pages are also `inert`, because
  toggling `inert` restyles a page's whole subtree and a page turns active in
  the middle of its motion (on a Hub that cost about 100 ms of style and
  layout in the swipe's frames). Focus that lands on a neighbour is sent back,
  and focus left on the page a swipe leaves is let go when the motion ends.
  With a keyboard, Tab passes the neighbours' controls as empty stops; the
  Hubs have none (the pointer bridge keeps the keyboard on the desktop), so
  this is accepted.
- Page modules register `prepare`, `enter`, `leave` and `sleep` hooks with
  `lugnPages.define(id, hooks)` (`enter` and `leave` run once the motion has
  ended, never in its frames); `lugnPages.go(id)` and `lugnPages.onChange`
  are the entry points for later context switching. New pages read dashboard
  data from `display.js` read-only.
- **Mät svep** on Info records animation-frame gaps during swipes and long
  tasks, so the Hub itself can report how a swipe ran; it is off by default and
  remembered per Hub. Info writes only the values that changed each second (the
  rows are built again only when the set of facts changes).

### Greeting, computer and settings pages

- **Hälsning** (`greeting-page.js`) is in the pager only while a
  [Hub rule](HUB-RULES.md) shows a scene. It draws Hem's date and clock, a
  headline, one line, up to four actions (Hem's own commands) and the weather
  where Hem keeps music. Godmorgon and Välkommen hem offer Fokus, Filmkväll
  and Dynamisk, then the music button; Godnatt offers Släck allt, Mysljus and
  the music button. Välkommen hem shows no weather, so its tiles take the whole
  width. The `natt` scene is the time alone on a nearly black
  screen. It can be swiped away from, and an untouched Hub goes back to it
  after two minutes.
- **Dator** (`computer-page.js`) is in the pager only while a rule shows it:
  processor, graphics, memory and swap, the busiest programs, the network and
  the disk, from the [statistics publisher](../agents/linux/stats/README.md).
  Without a fresh sample it says so and shows no numbers.
- **Väckning** (`wake-page.js`), on both Hubs, shows the next wake with
  Hoppa över/Ångra and edits the weekly alarm, sunrise length, brightness,
  colour temperature, music timing and light-or-button mode. A change saves
  shortly after the last tap; see [Godnatt and the next morning](BEDTIME.md).
- **Inställningar** (`settings-page.js`), the last page, changes the few
  settings the server lists in `payload.settings`; see
  [Hub rules](HUB-RULES.md#dimming-the-air-reminder-and-the-settings-page).

Parts without data are left out. The greeting and computer pages keep clear of
the presence chip and the Bed Hub's top right overlay.

While the navbar is open over them, the greeting's date and weather
rows and the computer page's heading step aside and the rest moves between the
navbar's two rows. The settings page ends above the scenes at all times, so its
controls never move or end up under one.

### The presence chip

A small capsule in the top left corner of every page but Hem (which has its
own, in the clock), Info, Väckning and Inställningar (`presence-chip.js`,
`presence-chip.css`). It
exists only where a presence sensor is configured (`presenceControl`). The quiet
count is drawn only while the navbar is open, so a photo or the clock is never
marked by it; the amber looks come up by themselves, because they are not the
normal case. It has three looks:

- **Steady**: the sensor's count, as a quiet glass capsule, with the navbar
  open. A tap sets the count to 1, as Hem's capsule does; at a
  count of 1 there is nothing to correct and it is only a reading.
- **Empty**: the sensor sees nobody. An amber **Jag är här**, one tap. No icon,
  no sentence.
- **Leaving**: the sensor sees nobody and Lugn is about to switch off (the exit
  grace). An amber **Jag är kvar** with the seconds left (`0:38`), counted on the
  server's clock, and a line along the foot of the pill that shortens as the wait
  runs out. One tap stops it.

The tap is Hem's `presence:one` command: it is attributed to the Hub, reported
by the same toast (which reaches every page) and held until the sensor answers,
so a second tap cannot slip through. Only opacity and transform change, and
nothing blurs; with reduced motion the pill neither breathes nor animates.

### Duo peeking in

The optional [Duolingo reminder](DUOLINGO.md) has no page of its own. While the
payload carries `duolingo.nudge`, Duo looks in for about twenty seconds
(`duo-peek.js`, `duo-peek.css`) with one line, the streak, a countdown to
midnight late in the evening, and **Klart!** and **Inte ikväll**. On Hem he
takes the place of a card that only shows something (the cover art down to the
title, else the print's card, else the clock and air values), so no dashboard
control is covered; on other pages he rises over the bottom right corner with a
bubble and the page keeps working. From the angry stage the screen's edges glow
red while he is there. The Hub's dimming covers him like the rest.

### The dial on the Hub

When the bar's wireless dial is used ([LIGHTING § The wireless dial](LIGHTING.md#the-wireless-dial-a-whole-room-control)),
every open Hub, desk and bed, shows what it does, iDrive style
(`dial-overlay.js`, `dial-overlay.css`, fed by the stream's `dial` event):

It is made to be read across the room: large type on solid surfaces.

- **Turn** (music layout): the same card as below, **Volym**, the volume the
  turn sets and what is playing (_Artist – Låt_, else the source), or a dash
  with _Ingen musikspelare_ / _Musiken svarar inte_. It fades 1.5 s after the
  last click.
- **Press / double press** (music layout): a short card, _Paus_ or _Spelar_
  with what is playing, or _Nästa låt_; _Går inte att byta låt_ when the player
  refuses. A single press shows once the double-press wait (300 ms) is over.
- **Turn** (lights layout), or **press and turn** (music layout): a centred
  card, **Ljusstyrka**, the level in large figures, a thick
  bar and the number of lights (`7 lampor`). The level is the dial's own
  target, the mean of the lit lights after the click, not what the lamps report
  yet; it changes with every event, before the lights do. With no light on it
  shows a dash and _Ingen lampa är tänd_. It fades 1.5 s after the last click.
- **Press and turn** (lights layout): a strip of large scene cards in the dial's order, about
  three in view, with the highlighted one in the middle, full size and filled
  with the Hub's accent (dark text); _Vrid och vänta för att välja_. Nothing is
  selected while it moves. Once the knob has been still for 700 ms (or is
  pressed) Lugn selects it and the strip shows _Valt_ for 1.3 s.
- **Press / long press** (a long press in both layouts): a short card with the scene the press selects
  (_Helt släckt_, _Dynamisk_), or for a long press _Dynamisk_ with _Tar
  tillbaka alla lampor_.

It lies above the pages and under the night dimming, in the band between the
navbar's top row and its scene dock that [Hub rules](HUB-RULES.md) keep for
the page, takes no taps, isolates layout/paint (`contain: layout style paint`),
promotes its animated layers (`will-change`), skips unchanged attribute writes
and changes only opacity and transform. Each view is drawn in the next animation
frame (only the newest when several arrive within one frame), and no motion
takes longer than 120 ms, so the number never trails the knob. A view that
reaches the Hub more than 2.5 s late (by the server's clock) is not drawn.

The Hub times each view from the stream message's arrival to the task after
its frame (about when it is painted) and reports it at most once a minute as
a `dial` probe phase in Lugn's journal: `hub probe hub=<id>
{"run":"dial","phase":"dial","data":{"role","views","paintP50","paintP95","paintMax","coalesced","stale"}}`
(milliseconds; `coalesced`: views replaced before their frame; `stale`: views
dropped as late). Lugn's own side, from the datagram to the Hub sockets, is
its `lamp15 dial: …` log line (see
[LIGHTING](LIGHTING.md#the-wireless-dial-a-whole-room-control)).
`scripts/preview-hub.mjs` shows one with `POST /__fixture/dial` and the view as
JSON (`"repeat": true` keeps it up).

### Hub rules on the page

What a Hub shows can follow the situation (home or away, time since arriving,
the room's people, whether someone is at the computer, the time, which Hub):
which pages exist, which to bring up, how bright, and labels. The server decides
and sends `hubPolicy`; `hub-policy.js` carries it out. See [Hub rules](HUB-RULES.md).
The pager supports it with `lugnPages.setAvailable(ids)`, which takes pages out
of the track (and `lugnPages.all()` for those that ask what exists); the dots,
swiping, the navbar's buttons and the page on screen follow.

The pager announces each page change as a `lugn:page` window event and the
end of every motion as `lugn:pages-settled`; the pointer bridge measures its
hover again on the latter. While a page other than Hem is shown, Hem's camera
view fetches no frames; the last frame stays and fetching resumes when Hem is
shown again. Hem's playback ring keeps running, which costs nothing while it
is not painted.

### Leaving a quiet Musik

A Hub on Musik leaves it after five minutes in which nothing has played and
nobody has used the Hub. This needs no [Hub rules](HUB-RULES.md). It goes to Hem,
or where the rules in force say it would otherwise be: the page their `focus`
brings up (if its `fromPages` and `idleSeconds` let it take the Hub from Musik),
and without Hem the first other page the rules leave. While a rule brings up
Musik, or Musik is the only page, the Hub stays. It does not go back to Musik by
itself when music starts again; only a rule does that.

The wait starts over:

- when something plays, on any configured player or on a computer behind a
  player's input;
- on a touch, a mouse press or movement (also the bridged mouse), a key or the
  wheel;
- when Musik is opened, however long it has been quiet before;
- while the Hub cannot tell that it is quiet: Lugn is unreachable or has sent
  nothing for 30 seconds, no music source is connected, or the shown player is
  unavailable, untrusted or reports an unknown playback;
- when the page has not run for more than 30 seconds (hidden or asleep). A
  reload starts on Hem as always.

Behind the computer input a player reports `playing` for the open input, so the
computer's media decides: with nothing playing there the page is quiet, and with
the computer's media unknown (for example the computer is off while the player
still reports `playing`) the Hub stays. A change of track, or a pause shorter
than the wait, never leaves the page; the two minutes a paused track stays shown
count towards the wait. The delay is `MUSIC_LEAVE_MS` in
`src/ui/hub-policy.js`; it is not a setting.

### Musik with lyrics

A button in the navbar's top row switches lyrics on and off, and with them on a
second one switches between the two layouts. Each Hub remembers both choices.

- **Beside the rail:** a 264 px rail on the left holds the cover, title and
  time bar, centred on the screen, and the right shows the current line with one
  before and one after.
- **Lines only:** the lines take the whole screen at 52 px, with up to two
  before and three after.

The current line is in the middle of the screen, its neighbours are dimmer, and
only whole lines show. There is nothing to press in these layouts: a tap opens
the navbar, and while it is open the page is the cover view with its controls.
Choosing a layout in the navbar puts it away, so the result is seen. Seeking is
the cover view's time bar.

Changes of layout move rather than jump: what leaves fades first while the cover
travels to its new place, then what arrives fades in and the lines rise. At a
track change the last lines fade out while the next are fetched. The cover and
the backdrop cross-fade from the last picture to the next, which is kept until
the new one is decoded (for up to 5 s while a track has none).

A track without lines to follow (none, instrumental, a failed fetch, no artist
or no position) and a player without music stay on the cover view; the next
track with lines moves back. The navbar's lyrics button stays on but greyed, and
the layout button is put away. A paused computer reports no position, so the
lines stay where they were. The source label is not shown in these layouts.

How much later than sung the lines show is a setting per Hub, in tenths of a
second under `lugn.lyricsDelay` in its local storage (at most 50 either way). It
has no control on the pages yet: `lugnLyrics.delayText()` reads it and
`lugnLyrics.nudge(1)` or `nudge(-1)` changes it, for a settings page to use. See
[Lyrics](MUSIC.md#lyrics) for what is sent where and how lines follow playback.

## Hub roles and access

Each configured Hub has a role (`bed` or `desk`), a Cast receiver IP and a
separate secret URL path. The dashboard listener is configured independently
from the bearer-protected, loopback-only capability API. Keep the display
listener on a trusted LAN and do not publish it to the internet.

Bed prioritizes Helt släckt and Mysljus, followed by Sleep if that scene is
configured, then the remaining available scenes. Desk prioritizes Fokus and
Vardagsljus. Six non-off scenes fit on each page; additional scenes are paged.
All-off remains separate. Missing preferred scenes are skipped rather than
invented. Desk puts Optical before Spotify DJ; Bed keeps Spotify DJ first.
Playback and volume controls remain available on both roles.
The layout pages configured scenes to keep the primary interface within the Hub
viewport, including larger custom scene sets. See
[Hub design and simulated evidence](lugn-2/HUB-UI.md).

Scene, light, music and preset commands identify the authenticated role as actor
`nest-dashboard:bed` / `nest-dashboard:desk` and source
`lugn.cast_dashboard.bed` / `lugn.cast_dashboard.desk`. The server resolves that
role from the Hub's secret path; client-supplied role/source fields are rejected,
and headers cannot override it. This is action provenance, not presence evidence.

The custom Hub dashboard does not use Clerk; it uses a separate secret path
for each receiver. The local operational control panel at `/ui/` supports
optional Clerk sign-in. The machine API continues to use its bearer token, and
the web panel adds routine editing and explicit intelligence preferences. See
[Running Lugn](OPERATIONS.md#control-panel-authentication) for Clerk setup.

See [Running Lugn](OPERATIONS.md#lugn-nest-hub-dashboards) for configuration,
token setup, ports and receiver requirements.

## DashCast lifecycle

Lugn's DashCast manager connects to configured Cast receivers, launches the
DashCast app and opens the Hub's own dashboard URL. It monitors Cast state and
yields when another cast session is active. After the receiver is idle for 90
seconds, Lugn may restore its dashboard.

These are separate facts:

1. **DashCast control** — Lugn connected to the receiver and issued the app
   launch request.
2. **Dashboard fetch/render** — the browser on that receiver loaded and
   rendered the page.

The first does not prove the second. For a blank page or 503, check the affected
Hub's fresh displayed error/poll, the display listener's reachability from
that Hub, and its status on Lugn's dashboard. Do not diagnose receiver
rendering only from an HTTP response on the Lugn host.

## Configuration sections

The web panel now separates Overview, Lighting, Music, Routines, Intelligence and
System. It includes visual scene/routine editors, music settings, diagnostics and
disabled-by-default intelligence preferences. Integration topology, home-presence
mapping and receiver roles still use runtime configuration. See
[web behavior and contracts](lugn-2/WEB.md).

### Music automation settings

The web panel's **Musikautomatik** section edits a fixed Auto base for each player,
the shared daily volume curve, additional reduction for multiple people, automatic volume limits and enable
state. Time points use Stockholm local time; the endpoints are 00:00 and 24:00
with matching offsets. Numeric inputs and sliders update the chart together.
Advanced contains the occupancy offset and limits.

The persistent **Auto / Manuellt** selector changes the actual per-player mode.
Manual adjustments also select Manual. Count, room presence and home/away changes
retain that choice until explicit Auto hand-back, including after restart.
**Sänk även manuell volym vid fler än en person** is off by default. When enabled,
Manual uses its own reference plus the person offset, without the daily curve;
one → two → one people restores that reference without stacking discounts.

The current explanation separates reported player volume, configured Auto base,
manual reference, offsets, automatic/effective target and suspension reason.
**Förhandsvisa** uses the draft's configured base at the chosen
time/person count and never dispatches a device command. **Spara och tillämpa**
persists before applying volume policy to eligible players. Manual volume holds
and playback/Pause are retained. **Avbryt ändringar** reloads current settings;
**Återställ standardvärden** only changes the draft until saved. Live state
updates retain dirty drafts, navigation warns about unsaved work, and concurrent
saves are rejected with the draft retained. A BILRESA enable/suspension change
during save preparation also rejects the save before replacing preferences. If
it arrives while the atomic replacement is completing or afterward, the saved
curve/limits apply while the newer BILRESA intent retains control of enable state.

Each saved preference document has a generation also recorded in music intent.
On restart, BILRESA enable/suspension state is restored only for the same saved
generation; older intent cannot override newer preferences even if their values
are identical. Legacy documents without generation metadata remain readable.
A failure before replacement leaves the previous preferences and generation
intact. A directory-sync failure after replacement warns about durability while
keeping the committed preferences and generation in use.

This editor uses the existing authenticated web session, same-origin and CSRF
write protections. It is absent from Nest Hub pages and their API allowlist.

Optional [event camera previews](CAMERAS.md) preserve the Hub scene controls and
music transport while showing a selected camera for a bounded interval. Camera
and event choices, screens, duration and independent automatic/manual switches
are available in the web Intelligence section. New installations start disabled.

The Hub lighting scenes use centered SVG pictograms with small name captions: power for
all off, crescent for cozy lighting, sun for everyday lighting, desk lamp for
focus and screen/play for movie lighting. Musik uses a note and Dynamisk a sparkle
pictogram. Touch areas and actions are unchanged.
Accessible names and native tooltips retain scene names and live confirmation
state. Small 13–14px names beneath the icons help users learn their meaning. User-created presets keep their text labels, since their meaning cannot
be safely inferred from an arbitrary name.
