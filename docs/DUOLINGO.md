# Duolingo reminder

An optional add-on. When today's Duolingo lesson is not done, Duo looks in on
the Hub now and then in the evening, a little more disappointed each time, and
later in the evening one lamp turns red for a few seconds. The reminder ends,
and the lamp goes back to its scene, as soon as the lesson is done. Without a
`duolingo` section nothing runs and nothing changes.

The Hub comes first; the lamp is a short accent. Duo never takes a Hub that
someone is using, never shows in an empty room, during a film or outside the
evening, and never touches a lamp somebody set by hand.

## Where the status comes from

`source` picks one of two:

- `{ "type": "duolingo", "username": "…" }` reads Duolingo's public profile
  (`https://www.duolingo.com/2017-06-30/users?username=…&fields=users{streak,streakData}`).
  This is Duolingo's own web API, not a published one: no login and no token,
  only the username, and the profile's streak must be public. The lesson is
  done when the current streak ends today (Stockholm date); it is not done when
  the streak ends earlier or there is none. The profile is read every
  `pollMinutes` from ten minutes before the window opens until it closes, every
  minute while Duo is on screen, at once when someone taps **Klart!**, and not
  again once the lesson is done that day. Nothing is asked outside the evening.
- `{ "type": "homeAssistant", "entityId": "binary_sensor.…" }` follows an
  entity from an existing Home Assistant Duolingo integration (for example a
  "streak extended today" binary sensor): `on` is done, `off` is not done.
  It arrives through Lugn's existing Home Assistant connection, with no polling.

**Unknown is normal operation.** A failed request, a timeout, an answer Lugn
does not recognise, a private profile, an unavailable entity or a lost Home
Assistant connection make the status unknown: no reminder is shown, one on
screen ends, and the lamp goes back. A polled answer counts for its own day and
for at most three polling rounds (at least 20 minutes).

## When Duo looks in

Each evening between `window.from` and `window.until` (Europe/Stockholm, the
same day), the reminder may be shown when all of these hold, checked in this
order. The first one that fails is the reason shown in the panel (`gate`):

| Gate        | Holds when                                                                |
| ----------- | ------------------------------------------------------------------------- |
| `off`       | The switch is on (Hub settings page or panel).                            |
| `outside`   | It is inside the window. Outside it is the quiet time.                    |
| `unknown`   | The lesson status is known.                                               |
| `done`      | Today's lesson is not done.                                               |
| `dismissed` | Nobody chose **Inte ikväll** today.                                       |
| `snoozed`   | No **Om en timme** is running.                                            |
| `away`      | Home Assistant does not report the resident away.                         |
| `room`      | The room sensor reports someone in the room (unknown is not enough).      |
| `watching`  | No computer plays a film, a video or a game in full screen.               |
| `scene`     | The lighting scene is not in `pauseDuringScenes` (Släck allt, Filmkväll). |

When everything holds, Duo looks in for `showMinutes`, and the next time is at
least `everyMinutes` later. A missed time is not made up: Duo looks in as soon
as the room allows it again. A reminder on screen ends at once when any gate
stops holding, the lesson being done first of all.

The window is split into four equal stages. Each has its own title, a few lines
in turn so the evening does not repeat itself (one of them mentions the streak
when it is known), and Duo's face: the lids sink and the brows tilt, and the
page's glow warms from green towards red.

| Stage | Title                | For example                                              |
| ----- | -------------------- | -------------------------------------------------------- |
| 1     | Hej, det är Duo      | En liten lektion innan kvällen tar fart?                 |
| 2     | Duo undrar lite      | Fem minuter. Kortare än att välja en film.               |
| 3     | Duo är besviken      | Jag har skrivit ner mina känslor. Listan är lång.        |
| 4     | Sista chansen ikväll | Gör lektionen nu, så låtsas vi att det här aldrig hände. |

The lines are in `src/core/duolingo.ts` (`DUO_LINES`).

## On the Hub

The add-on adds one [Hub rule](HUB-RULES.md) of its own, `duolingo`: while a
reminder is on (the `duolingo` fact is `nudge`), the greeting page shows the
`duo` scene. It is brought up only from Hem, Klocka or Foto and only when
nobody has touched the Hub for `hub.idleSeconds`; otherwise Duo waits one swipe
away until the reminder ends. Like every scene it can be swiped away from, and
when the reminder ends the Hub goes back to Hem if nobody has touched it since.

The page shows Duo (Lugn's own drawing), the streak, when Duo looks in next and
when Duolingo was last asked, and three answers:

- **Klart!** asks Duolingo at once. If the lesson is done, Duo leaves.
- **Om en timme** snoozes the reminders for an hour.
- **Inte ikväll** ends them for today.

A test shows **Avsluta test** instead. Snooze and "not tonight" are kept in
memory: a restart forgets them.

`hub.hubs` (`{ "id": … }` or `{ "role": "bed" | "desk" }`) limits Duo to some
Hubs, and `hub.priority` places the rule among the others (a higher scene
wins). `hub.enabled: false` adds no rule. If any configured rule already tests
`duolingo`, Lugn adds none and the configured rules decide; the condition is
`{ "duolingo": "nudge" | "pending" | "done" }` (`pending` is also true during a
reminder), unknown while the status is unknown and false while the add-on is
switched off. The rule id `duolingo` is the add-on's own.

## The lamp

With `lighting`, a reminder from stage `fromStage` (2 by default) on turns
`target` to `rgb` (a soft red by default) for `seconds`, at the lamp's own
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
- The panel's **Visa Duo i två minuter** runs a test at the chosen stage: Duo on
  the Hubs and the red lamp, whatever the time, the room, the switch or the
  lesson say. It does not move the next real reminder. **Avsluta** ends it.
  **Kolla Duolingo nu** asks the profile, and **Påminn igen ikväll** undoes a
  snooze or "not tonight".
- To look at the page alone, open a Hub page with `#scene=duo`, or tap **Duo**
  on the Info page.

The same actions are `POST /ui/api/duolingo/action` from the panel and
`POST /display-api/duolingo` from a Hub: `{ "action": "check" }`,
`{ "action": "snooze", "minutes": 60 }` (15–240), `{ "action": "dismiss" }`,
`{ "action": "resume" }`, `{ "action": "test", "stage": 1–4 }`,
`{ "action": "stop" }` and `{ "action": "enable", "value": true }`. The answer
and the panel's overview carry the state as `duolingo`.

## Configuration

```json
"duolingo": {
  "source": { "type": "duolingo", "username": "your-username" },
  "window": { "from": "18:00", "until": "22:30" },
  "lighting": { "target": "lighting.cleverio_bar" }
}
```

| Key                 | Default                              | Meaning                                                            |
| ------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| `enabled`           | `true`                               | `false` keeps the section without running anything.                |
| `source`            | (required)                           | See above.                                                         |
| `pollMinutes`       | 5                                    | 2–60, Duolingo profile only.                                       |
| `window`            | 18:00–22:30                          | `from` before `until`, the same day.                               |
| `everyMinutes`      | 45                                   | 10–240 between reminders.                                          |
| `showMinutes`       | 3                                    | 1–15 on screen each time.                                          |
| `pauseDuringScenes` | `scene.all_off`, `scene.movie_light` | Scenes during which Duo keeps quiet.                               |
| `hub`               | on, priority 0, `idleSeconds` 60     | `enabled`, `priority`, `hubs`, `idleSeconds` (see above).          |
| `lighting`          | none                                 | `target`, `rgb`, `brightness`, `seconds` (5–120, 20), `fromStage`. |

Restart Lugn after changing the configuration. `npm run config:check` validates
the section, the light and the rule id.

## Verification boundaries

`tests/duolingo.test.ts` runs the reminder against the real room engine with
simulated lamps and a fake clock: the profile parsing, the gate, the stages,
the lamp tint and its return (also with a hand on the lamp, and after a
restart), the switch, the test, the Home Assistant source and a new day.
`tests/display-duolingo.test.ts` covers the Hub route and the rule. The profile
request was checked by hand against Duolingo's public endpoint; no test calls
Duolingo, and nothing here was run against the physical Hubs or lamps.
