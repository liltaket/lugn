# Duolingo reminder

An optional add-on. When today's Duolingo lesson is not done, Duo peeks in on
the Hub now and then in the evening: he rises over the bottom edge of whatever
page is showing, says one line, and slips away again. He grows from friendly to
disappointed to angry, and half an hour before midnight to furious and plainly
threatening (in jest). From the second stage one lamp also turns red for a few
seconds. The reminder ends, and the lamp goes back to its scene, as soon as the
lesson is done. Without a `duolingo` section nothing runs and nothing changes.

The Hub comes first; the lamp is a short accent. Duo has no page or scene of
his own and never changes the page: the page under him keeps working. He never
shows in an empty room, during a film or outside the evening, and never touches
a lamp somebody set by hand.

## Where the status comes from

`source` picks one of two:

- `{ "type": "duolingo", "username": "…" }` reads Duolingo's public profile
  (`https://www.duolingo.com/2017-06-30/users?username=…&fields=users{streak,streakData}`).
  This is Duolingo's own web API, not a published one: no login and no token,
  only the username, and the profile's streak must be public. The lesson is
  done when the current streak ends today (Stockholm date); it is not done when
  the streak ends earlier or there is none. The profile is read every
  `pollMinutes` from ten minutes before the window opens until it closes, at
  once when someone taps **Klart!**, and not
  again once the lesson is done that day. Nothing is asked outside the evening.
- `{ "type": "homeAssistant", "entityId": "binary_sensor.…" }` follows an
  entity from an existing Home Assistant Duolingo integration (for example a
  "streak extended today" binary sensor): `on` is done, `off` is not done.
  It arrives through Lugn's existing Home Assistant connection, with no polling.

**Unknown is normal operation.** A failed request, a timeout, an answer Lugn
does not recognise, a private profile, an unavailable entity or a lost Home
Assistant connection make the status unknown: no reminder is shown, Duo leaves
if he is on screen, and the lamp goes back. A polled answer counts for its own day and
for at most three polling rounds (at least 20 minutes).

## When Duo peeks in

Each evening between `window.from` and `window.until` (Europe/Stockholm, the
same day; `until` may be `24:00`), the reminder may be shown when all of these
hold, checked in this order. The first one that fails is the reason shown in
the panel (`gate`):

| Gate        | Holds when                                                                |
| ----------- | ------------------------------------------------------------------------- |
| `off`       | The switch is on (Hub settings page or panel).                            |
| `outside`   | It is inside the window. Outside it is the quiet time.                    |
| `unknown`   | The lesson status is known.                                               |
| `done`      | Today's lesson is not done.                                               |
| `dismissed` | Nobody chose **Inte ikväll** today.                                       |
| `snoozed`   | No **Om en timme** from the panel or the API is running.                  |
| `away`      | Home Assistant does not report the resident away.                         |
| `room`      | The room sensor reports someone in the room (unknown is not enough).      |
| `watching`  | No computer plays a film, a video or a game in full screen.               |
| `scene`     | The lighting scene is not in `pauseDuringScenes` (Släck allt, Filmkväll). |

When everything holds, Duo peeks in for `hub.peekSeconds` (20 by default). The
next peek is `everyMinutes` later (40 by default), half that once Duo is angry
and a quarter of it once he is furious (never more often than every five
minutes). Each new stage is also shown as soon as it starts, if the last peek
was at least five minutes ago. A missed time is not made up: Duo peeks in as
soon as the room allows it again. A peek on screen ends at once when any gate
stops holding, the lesson being done first of all.

The evening has five stages. By default, for 18:00–24:00:

| Stage | From  | Title           | For example                                          |
| ----- | ----- | --------------- | ---------------------------------------------------- |
| 1     | 18:00 | Hej, det är Duo | En liten lektion innan kvällen tar fart?             |
| 2     | 20:00 | Duo undrar lite | Fem minuter. Kortare än att välja en film.           |
| 3     | 21:30 | Duo är besviken | Jag har skrivit ner mina känslor. Listan är lång.    |
| 4     | 22:45 | Duo är arg      | Fint rum du har. Synd om det blev rött.              |
| 5     | 23:30 | Duo ser dig     | Jag står bakom dig. Vänd dig inte om. Gör lektionen. |

`stages` sets the times of stages 2–5 (`wondering`, `disappointed`, `angry`,
`furious`); without it another window is split in the same proportions. Each
stage has eight to twelve lines. Each peek draws one at random among those not
yet shown that evening; a line that mentions the streak is left out while the
streak is not known. The lines are in `src/core/duolingo.ts` (`DUO_LINES`).

## On the Hub

`src/ui/duo-peek.js` draws Duo over every page, bottom right, above the page
and below the Hub's dimming. Duo (Lugn's own drawing) rises until his eyes clear
the edge and his bubble opens beside him with the stage's title and line. When
the peek ends he goes back down. His face follows the stage: the lids sink, the
brows turn sad (3), angry (4) and furious (5), the pupils go red at 5, and
furious Duo shakes once when he is up. The bubble's accent goes from green
through orange to red. Only opacity and transform move, once per peek; with
reduced motion he fades in and out instead.

The bubble has two answers:

- **Klart!** asks Duolingo at once. If the lesson is done, Duo leaves and the
  evening is quiet; if not, a toast says so and he stays for the rest of his
  time.
- **Inte ikväll** ends the reminders for today.

A test shows **Stäng** instead. "Not tonight" and a snooze are kept in memory:
a restart forgets them.

`hub.hubs` (a list of ids from `display.hubs`) limits Duo to some Hubs: the
others get no `duolingo` in their payload. `hub.enabled: false` keeps Duo off
every Hub; the lamp still runs.

## The lamp

With `lighting`, a peek from stage `fromStage` (2 by default) on turns
`target` to `rgb` (a soft red by default) for `seconds`, counted from when the
red is asked for and independent of how long Duo stays, at the lamp's own
brightness unless `brightness` is given. This is an automatic change, like
Dynamisk's: the engine still owns the lamp, and afterwards Lugn hands it back
to the scene with the same release Dynamisk uses. The lamp is left alone (and
the panel says why) when it is off or unavailable, not part of the current
scene, running an app effect, set by hand or by another automation, or when the
scene is Dynamisk. A lamp a person adjusts during the red keeps that
adjustment; only the colour goes back to the scene's, as it does when a new
scene leaves the lamp out. A red that a restart
interrupted goes back when Lugn starts. Presence still decides: an empty room
turns the lamps off as always.

The target must be a configured RGB room light, not the window light or a WLED
CCT strip.

## Switch and test

- The Hub settings page (**Inställningar**) has **Duolingo-påminnelser**, and
  the web panel (Rutiner → Duolingo) the same switch. It is saved with the Hub
  settings, and only once it has been switched.
- The panel's **Låt Duo kika in** runs a test at the chosen stage: one peek with
  a random line of that stage on the Hubs and the red lamp, whatever the time,
  the room, the switch or the lesson say. It does not move the next real
  reminder. **Avsluta** ends it early. **Kolla Duolingo nu** asks the profile,
  and **Påminn igen ikväll** undoes a snooze or "not tonight".
- `node scripts/preview-hub.mjs` (after `npm run build`) serves a simulated Hub
  where `/duo/` and `/duo-2/` … `/duo-5/` show Duo at that stage over Hem.

The same actions are `POST /ui/api/duolingo/action` from the panel and
`POST /display-api/duolingo` from a Hub: `{ "action": "check" }`,
`{ "action": "snooze", "minutes": 60 }` (15–240), `{ "action": "dismiss" }`,
`{ "action": "resume" }`, `{ "action": "test", "stage": 1–5 }`,
`{ "action": "stop" }` and `{ "action": "enable", "value": true }`. The answer
and the panel's overview carry the state as `duolingo`.

## Configuration

```json
"duolingo": {
  "source": { "type": "duolingo", "username": "your-username" },
  "window": { "from": "18:00", "until": "24:00" },
  "lighting": { "target": "lighting.cleverio_bar" }
}
```

| Key                 | Default                              | Meaning                                                            |
| ------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| `enabled`           | `true`                               | `false` keeps the section without running anything.                |
| `source`            | (required)                           | See above.                                                         |
| `pollMinutes`       | 5                                    | 2–60, Duolingo profile only.                                       |
| `window`            | 18:00–24:00                          | `from` before `until`, the same day; `until` may be `24:00`.       |
| `stages`            | 20:00, 21:30, 22:45, 23:30           | `wondering`, `disappointed`, `angry`, `furious`, in order.         |
| `everyMinutes`      | 40                                   | 10–240 between peeks in stages 1–3; ½ at 4, ¼ at 5.                |
| `pauseDuringScenes` | `scene.all_off`, `scene.movie_light` | Scenes during which Duo keeps quiet.                               |
| `hub`               | on, all Hubs, `peekSeconds` 20       | `enabled`, `hubs` (ids), `peekSeconds` (5–60).                     |
| `lighting`          | none                                 | `target`, `rgb`, `brightness`, `seconds` (5–120, 20), `fromStage`. |

Restart Lugn after changing the configuration. `npm run config:check` validates
the section, the stage times, the light and the Hub ids.

## Verification boundaries

`tests/duolingo.test.ts` runs the reminder against the real room engine with
simulated lamps and a fake clock: the profile parsing, the gate, the stages,
the timing of the peeks, the random lines, the lamp tint and its return (also
with a hand on the lamp, and after a restart), the switch, the test, the Home
Assistant source and a new day. `tests/duo-peek-ui.test.ts` covers the Hub
overlay and `tests/display-duolingo.test.ts` the Hub route and the Hub list. The profile
request was checked by hand against Duolingo's public endpoint; no test calls
Duolingo, and nothing here was run against the physical Hubs or lamps.
