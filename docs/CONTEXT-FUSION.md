# Multi-device context fusion

Lugn can observe several computers at once, besides the presence sensors and
Home Assistant's home/away state. Context fusion combines them into extra
**context**: how likely it is that someone is in the room, what is going on on
each device (several things at once), and which device's activity should drive a
consumer such as [Dynamisk](DYNAMIC-LIGHTING.md).

It is off by default. It is **read-only context**:

- It never changes physical presence or room occupancy. The presence sensor
  stays authoritative; room sessions, exit grace, lighting and music keep using
  `state.presence` exactly as before.
- It never sends a lighting or music command. Manual holds and hand adjustments
  keep winning in the consumers that decide anything.
- Unknown is never treated as empty, idle or false. A computer that is offline,
  stale or silent contributes nothing, and is not counted against anyone.

The model is pure and deterministic (`src/core/context-fusion.ts`): inputs carry
`now`, ages are milliseconds, there is no clock access. The service
(`src/application/context-fusion-service.ts`) connects it to the engine.

## Configuration

```json
"contextFusion": {
  "mode": "shadow",
  "devices": {
    "desktop": { "kind": "desktop", "mobility": "fixed", "placement": "room" },
    "laptop": {
      "kind": "laptop",
      "mobility": "portable",
      "placement": "room",
      "dockedMeans": true
    }
  }
}
```

| Key       | Default | Meaning                                                                                                               |
| --------- | ------- | --------------------------------------------------------------------------------------------------------------------- |
| `mode`    | `off`   | `off`: nothing is created. `shadow`: publish `state.context` (the Plex film look also reads it). `active`: see below. |
| `devices` | `{}`    | A profile per computer. Every id must be in `mqtt.computers`.                                                         |
| `params`  | below   | Dwell, hysteresis and primary-device tuning. The defaults are meant to be left alone first.                           |

A device profile:

| Key           | Values                                                   | Meaning                                                                                                                                                            |
| ------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`        | `desktop`, `laptop`, `tv`, `phone`, `speaker`, `other`   | What it is. Informational today.                                                                                                                                   |
| `mobility`    | `fixed`, `portable`                                      | A fixed computer stays put; a portable one moves with the person.                                                                                                  |
| `placement`   | `room` (default `unknown`), `elsewhere`, `unknown`       | Where it normally is. A desktop at the desk in this room is `room`. `elsewhere` means another room: using it is evidence that the person is **not** here.          |
| `dockedMeans` | `true`/`false` (default `false`), portable devices only  | A laptop with an external display, on AC power and at home counts as docked at its desk and is then treated like a fixed device. Needs the agent's `device` block. |
| `weights`     | `input`, `session`, `app`, `media`, `audio`, `call`: 0–2 | Multipliers on the derived strengths below (default 1).                                                                                                            |

A computer with no profile gets a conservative one from the agent's `device.form`
(a desktop becomes fixed with unknown placement, anything else portable with
unknown placement); unknown placement counts half for a fixed device and 0.8 for
a portable one. A computer whose placement is `unknown` (including every
unprofiled one) is weak evidence only: it adds to the in-room score, but it never
becomes the primary device and never argues a missed sensor reading
(`sensor_empty_desk_input`). Only `room`, or a device that counts as docked at
its desk (`dockedMeans`), can drive anything.

`mode: "active"` is refused at startup unless `dynamicLighting` is configured and
every computer in `mqtt.computers` has a profile whose `placement` is `room` or
`elsewhere`, so no machine can steer the lamps by accident. `shadow` has no such
requirement: it publishes context and steers nothing (the optional Plex film look
reads `inRoom` from it).

`params` (defaults): `arriveDwellMs` 3000, `leaveDwellMs` 60000, `hysteresis`
0.6, `sensorMissInputMs` 20000, `idleAfterMs` 300000, `maxObservationAgeMs`
150000, and `primary`: `minScore` 0.6, `switchMargin` 0.6, `switchDwellMs`
12000, `adoptDwellMs` 2000, `releaseDwellMs` 15000.

`dynamicLighting.computerDeviceId` stays valid. With fusion `off` or `shadow` it
is the only thing that chooses the computer, exactly as before. With `active` it
is the fallback (see [Active mode](#active-mode)).

## The model

### Evidence

Every observation becomes typed `Evidence`: `source` (`computer`, `presence`,
`external`), the `deviceId` it is about, a `kind`, a `polarity` (+1 says the
person is in the room, −1 says not), a `strength` and an `observedAt`. The
strength is a **log-odds weight in nats**: 3.4 is odds of about 30:1, 1.8 about
6:1, 0.5 about 1.6:1. The contribution at time `now` is

```
polarity × strength × 0.5 ^ ((now − observedAt) / halfLife)
```

and is dropped altogether after eight half-lives.

Strength of a fresh signal (the in-room score of one observation):

| Kind             | Fixed or docked        | Portable   | Half-life | Means                                                                                          |
| ---------------- | ---------------------- | ---------- | --------- | ---------------------------------------------------------------------------------------------- |
| `input`          | 3.4                    | 1.8        | 90 s      | Keyboard or pointer input, age from the agent's `device.inputIdleMs` plus the reading's age.   |
| `session_active` | 1.6                    | 0.9        | 60 s      | Not idle, when the agent gives no input age. A heartbeat, not an event.                        |
| `app_active`     | 0.9                    | 0.5        | 90 s      | An application has focus.                                                                      |
| `media_playing`  | 1.0 (×1.3 full screen) | 0.6 (×1.3) | 120 s     | A player is playing.                                                                           |
| `audio`          | 0.5                    | 0.3        | 120 s     | Sound is playing and no player explains it.                                                    |
| `call`           | 1.8 (mic only ×0.7)    | 1.2        | 120 s     | Camera (or microphone) in use.                                                                 |
| `locked`         | −0.9                   | −0.3       | holds     | Lock screen. Negative for that device only; also zeroes its positive evidence.                 |
| `display_off`    | −0.7                   | −0.3       | holds     | The display is asleep (same).                                                                  |
| `lid_closed`     | −0.5                   | −0.4       | holds     | Lid closed with no external display (same). With one, it is clamshell use and counts as usual. |
| `idle`           | −0.5                   | −0.2       | holds     | No input for `idleAfterMs`, or the agent's idle flag. Media and calls still count.             |
| `device_away`    | —                      | −1.8       | holds     | A portable computer that reports it is not at home.                                            |

When the agent reports `inputIdleMs`, it overrides the boolean `idle` flag. A
profile's `weights` multiply the positive rows; the **placement** factor is 1 for
`room`, 0.5 (fixed) or 0.8 (portable) for `unknown`, and for `elsewhere` a fixed
device's positive evidence is flipped to negative at 0.6 and a portable one's is
ignored.

Mobility and the sensor adjust a portable, undocked device further: its
evidence is multiplied by **1.3** when the sensor says the room is occupied and
by **0.5** when it says empty (it is then most likely in another room, and it
cannot become the primary device). Its location factor is 1 at home, 0.85 when
unknown, 0.5 when Home Assistant says away and 0 when the device reports it
is not at home.

The sensor and Home Assistant are evidence too:

| Source                              | Weight                |
| ----------------------------------- | --------------------- |
| Presence: occupied                  | +3.6                  |
| Presence: empty                     | −3.6                  |
| Presence: empty, exit grace running | +1.2 (weak occupancy) |
| Home Assistant: away                | −3.6                  |

### Combining without double counting

- Signals from **one device** are correlated: the strongest counts in full, the
  rest add 30 % of their weight, capped at 3.6 positive and 2.0 negative. Eight
  weak signals from one laptop cannot add up to a strong one.
- **Several devices** are independent but not entirely: sorted by strength, the
  second counts half, the third a quarter, capped at 4.5 positive and 2.0
  negative.
- **External sources** are capped at 2.0 in total and cannot impersonate the
  sensor or Home Assistant; a source may only supply `input`, `app_active`,
  `media_playing`, `audio`, `playback` and `call`.
- The sum of sensor, home and the three groups is clipped to ±6.
- When the sensor says **occupied**, negative computer or external evidence is
  ignored: a computer cannot argue an occupied room empty.

The result is a `score` mapped to a level with boundaries at −3.0, −1.2, +1.2 and
+3.0:

| Level      | Score     |
| ---------- | --------- |
| `present`  | ≥ 3.0     |
| `likely`   | 1.2–3.0   |
| `unknown`  | −1.2–1.2  |
| `unlikely` | −3.0–−1.2 |
| `absent`   | ≤ −3.0    |

### Conflict rules

A sum would average contradictions into a confident middle. These rules decide
instead, and every one is tested (`tests/context-fusion.test.ts`, and each row of
the scenario table below).

| Situation                                                                                       | In-room level                                                      | Conflict flag                  |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------ |
| Sensor occupied, no computer evidence (or only locked/idle ones), home not away                 | `present`                                                          | none                           |
| Sensor empty, a fixed (or docked) device placed in the room had input ≤ 20 s ago, home not away | at least `likely` (context only)                                   | `sensor_empty_desk_input`      |
| Sensor empty, a computer is in use otherwise (older desktop input, undocked laptop)             | at least `unknown`                                                 | `sensor_empty_computer_active` |
| Sensor empty, nothing in use                                                                    | `absent`                                                           | none                           |
| Sensor unknown (or unavailable)                                                                 | computers decide                                                   | none                           |
| Home Assistant says away, nothing in use                                                        | `absent`                                                           | none                           |
| Home Assistant says away while a computer is in use                                             | what the sum gives (`unknown` for a fixed device with fresh input) | `home_away_but_active`         |
| Home Assistant says away while the sensor sees someone                                          | `unknown`                                                          | `home_away_sensor_occupied`    |
| A fixed device in another room is in use while the sensor sees someone                          | `present`                                                          | `elsewhere_device_active`      |
| Two computers in use                                                                            | both are activities; primary by weight × recency                   | none                           |
| Laptop in use alone, at home, sensor empty                                                      | `unknown`, never `present`                                         | `sensor_empty_computer_active` |

Why "sensor empty, desk input < 20 s" is `likely` and not more: a lidar can miss
a person sitting still at the desk, and local keyboard input is a strong sign of
a person (remote sessions and a cat on the keyboard are the exceptions). That
earns a _reported_ `likely`, flagged as a conflict. It never changes
`state.presence`, which keeps saying empty; Lugn's own handling of an empty room
is untouched. Past 20 s the two sources are called equal and the answer is
`unknown`.

### Hysteresis and stickiness

The level changes only after a **dwell**, and the dwell resets when the evidence
turns back:

- toward `present` (**quick to arrive**): 3 s;
- toward `absent` (**slow to leave**): 60 s;
- each boundary has a band of 0.6 around it (±0.3) where the level stays.

So input that alternates every five seconds changes the level once (on arrival)
and never leaves, a sensor that flickers faster than the arrive dwell changes
nothing, and a person who stops typing is not declared gone for a minute.

The **primary device** is the eligible device with the highest activity score
(positive evidence, which already includes weight and recency). To be eligible a
device must be online and live, unlocked with an awake display, placed in this
room (`placement: "room"`, or docked at its desk; an unknown or unprofiled
placement is never enough), in use (score ≥ 0.6) and, if it is portable and
undocked, not presumed elsewhere (sensor empty, away). The choice is sticky:

- the first device is adopted after 2 s;
- a challenger replaces the current one only if it leads by 0.6 **and** keeps
  that lead for 12 s;
- a device that stops qualifying is released after 15 s, and the best remaining
  device (if any) takes over then.

### Activities

Each available device reports what it is doing, several at once: `gaming`,
`video`, `music`, `work`, `idle` (locked, asleep, lid closed, or classified
idle) and `call` (camera or microphone). Each has a `confidence`, and a `since`
that survives gaps shorter than 10 s. Activities do not decide the primary
device; evidence does. External sources may add activities of their own.

## Reading `state.context`

`state.context` is in state snapshots, `GET` state, the Hub payload and the
resumable stream (`context` domain, like `computer`).

```json
{
  "mode": "shadow",
  "estimate": {
    "at": 1796550000000,
    "inRoom": {
      "level": "likely",
      "score": -0.06,
      "evidence": ["sensor:empty", "desktop:input", "desktop:app_active"],
      "conflicts": ["sensor_empty_desk_input"]
    },
    "activities": [
      {
        "kind": "gaming",
        "deviceId": "desktop",
        "confidence": 0.95,
        "since": 1796549940000
      },
      {
        "kind": "music",
        "deviceId": "laptop",
        "confidence": 0.9,
        "since": 1796549000000
      }
    ],
    "primaryDeviceId": "desktop",
    "devices": {
      "desktop": {
        "state": "active",
        "anchored": true,
        "docked": false,
        "eligible": true,
        "use": 3.6,
        "inputAgeMs": 2000,
        "signals": ["input", "app_active"]
      }
    },
    "reasons": [
      "sensor empty but desktop had input 2 s ago: likely a sensor miss, reported as context only"
    ]
  }
}
```

`estimate` is `null` until the model has run. The estimate is republished when
its structure changes (level, conflicts, primary device, activities, a device's
state) or its score has moved by 1; the other numbers are as of the last
publication. `reasons` carry device ids and numbers only.

## Rollout

1. **`shadow`.** Set `mode: "shadow"` with profiles for your computers. Look at
   `state.context` (and the Datorer page, see below) while you use the room
   normally. Lugn logs one info line when the in-room level or primary device
   changes. Nothing reads it except Dynamisk's optional Plex film look, which
   uses `inRoom` only (see [A film from Plex](DYNAMIC-LIGHTING.md#a-film-from-plex)).
2. Compare: does `primaryDeviceId` name the computer you were using? Does
   `inRoom.level` agree with the sensor, and do the `conflicts` fall where you
   would expect? Adjust `placement`, `dockedMeans` and `weights`.
3. **`active`.** Dynamisk then takes its computer from the primary device.
   Setting the mode back to `off` returns to the previous behaviour with no other
   change.

### Active mode

The only consumer is Dynamisk. In `active` mode its computer input comes from
`primaryDeviceId` when that device is online, fresh and live; otherwise (no
primary, or the primary is unavailable) from `dynamicLighting.computerDeviceId`,
else the first computer, as before. A primary that drops out (offline, stale,
or released) stays the driver for 30 s before the fallback takes over, and when
the same computer returns inside that time its idle and active-application
bookkeeping carries on unchanged; that bookkeeping restarts only when the driving
computer really changes. Dynamisk's own settling, manual
overrides, holds and its room-occupied rule are unchanged, and it still decides
nothing from `inRoom`. With `off` or `shadow` the controller is not given the
context at all, so its behaviour is the earlier behaviour (a regression test
pins this).

## Datorer page

With fusion not `off`, the Datorer page shows one extra line under the heading:
the in-room level, the computer that drives (or would drive, in `shadow`), a
sensor/computer conflict if there is one, and what each computer shows. It is
read-only text of at most one row, between the heading and the readings, and is
clipped with an ellipsis.

## External evidence (later)

Another source (a media server, a phone) can add evidence without touching the
model by implementing `ExternalEvidenceSource` (`current(now)` returns
`Evidence[]`, `subscribe`) and passing it to the service. It is capped, may name
an activity and a device id that is not a computer (such a device can have
activities but never becomes primary), and fades like everything else. Nothing is
wired yet.

## Scenarios

`tests/fixtures/context-fusion/scenarios.json` lists named steady states with the
expected level, primary device, conflicts and activities. It is the quickest way
to read the behaviour, and the test that runs it fails if the model drifts.

## Limits

- The numbers are reasoned, not fitted. They are defaults to be tuned in shadow
  mode against real days; the table above is the one place to change them.
- Evidence about _which room_ a laptop is in is only what its profile, the
  sensor, the agent's `device` block and Home Assistant say. Without the agent's
  `device` block there is no input age, no lid/AC/display facts and no docking,
  and only the weaker heartbeat evidence is available.
- The sensor input is `state.presence`. How STL27L and the Shelly radar are
  merged into it is the presence engine's business; the fusion does not look at
  them separately.
- The Hub rules' `watching` fact (`hub-policy.ts`) still ORs every computer and
  does not use this context.
- The context is advisory. A wrong guess here changes which computer Dynamisk
  follows, never a presence automation.
