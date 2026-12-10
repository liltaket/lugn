# Godnatt and the next morning

The Bed Hub has a separate, larger Släck button and a compact evening/morning
row. Släck uses the existing `scene.all_off` intent; it is no longer a preset tile.
The music column, its controls and saved volume settings are unchanged.

Godnatt opens a wake-time question. Confirmation starts the evening light fade
(15 minutes by default) and saves one of three choices for the next morning:

- **Automatic:** a sunrise to the saved brightness and white (40 %, 3000 K, 20
  minutes by default).
- **Show button:** present God morgon for one hour without changing devices.
- **No morning:** only run the evening fade, and skip that morning's scheduled alarm.

Before 06:00, a still-future time refers to the coming morning on the current
Stockholm date. Otherwise it refers to the following date. Spring DST gaps are
rejected; an autumn repeated time uses the first instant. A Godnatt choice is a
one-off: it replaces that morning's scheduled alarm and leaves the schedule alone.
Closing the question does not save or start anything.

## Wake settings (Väckning)

The wake settings live in the routine sidecar (`wake`, `src/core/wake.ts`) and
are edited from the **Väckning** page on every Hub and the Väckning section of
the web panel (Rutiner). Both send `action: "settings"` with the whole settings;
the Godnatt dialog reads the same values. Until a first save the defaults apply
and no schedule runs.

| Setting                  | Default        | Meaning                                                                               |
| ------------------------ | -------------- | ------------------------------------------------------------------------------------- |
| `schedule.days`          | none           | One wake time per weekday (Monday first), or none. `schedule.enabled` turns all off.  |
| `mode`                   | `auto`         | `auto` runs the sunrise; `button` only offers God morgon for an hour.                 |
| `light.timing`           | `reach`        | `reach`: the sunrise ends at the wake time. `start`: it begins then.                  |
| `light.sunriseMinutes`   | 20             | 0–60. Zero switches straight to the end state.                                        |
| `light.brightness`       | 40             | 1–100 %.                                                                              |
| `light.colorTemperature` | 3000           | 2000–6500 K.                                                                          |
| `light.targets`          | evening lights | Explicit lights, or null for the accent lights of Mysljus (see below).                |
| `music`                  | off            | Starts when the light begins, or at the wake time plus 0–30 minutes; optional volume. |
| `after`                  | on, 30 min     | Back to Dynamisk this many minutes (0–120) after the wake time; off keeps the light.  |
| `rules.requireOccupied`  | on             | The run starts only with someone in the room; home/away always applies.               |
| `rules.graceMinutes`     | 10             | A start missed by a restart, stall or clock step still runs up to this late (0–30).   |
| `night.fadeMinutes`      | 15             | Length of the Godnatt fade.                                                           |

The scheduler keeps exactly one armed morning: a pending one-off from Godnatt,
otherwise the next scheduled wake. It arms the next one only once the current
morning has finished; it never rewrites a morning that is due, running, snoozed
or showing its button. **Hoppa över** skips the next wake by date; skipped dates
are listed with **Ångra**. Removing the plan badge on the Bed Hub skips that
morning instead of letting the schedule re-arm it.

Morning music resumes the player's already selected source through the existing
play capability; it never selects a source or changes Auto/Manual authority.
With a saved volume, a routine-actor volume request is made first; if it cannot
be set the music keeps its current volume. When music starts inside the sunrise
the fade is split in two around it (assuming a dark room). Home/away, a
confirmed empty room and quiet hours (23:00–05:45) remain authoritative, including for a
manually pressed morning button. A Pause made before the morning started (the
night before) does not hold the wake music back: the wake's play replaces it.
A Pause made while the morning runs still wins. A blocked or failed optional
music action adds a run warning and the light continues.

**After the wake** the morning hands the room back to Dynamisk (`scene.dynamic`)
`after.minutes` after the wake time, or when the light and music are done if
that is later; a button morning counts from the press. Old saves without
`after` get it switched on at 30 minutes. It ends the night's Släck holds the way
selecting the scene by hand would. A scene chosen during the morning, or a
manual change to the morning's lights, keeps the room as chosen; using the
music once it has started does not cancel the return. Without a Dynamisk scene
the step is left out. Each finished morning is logged once as
`[lugn] wake completed: <warnings>`.

While a scheduled morning runs, only away or a confirmed empty room stops it; an
uncertain presence reading does not. A delayed fade step (a slow light command
or a stalled process) skips ahead to the current level instead of failing the
morning. The latest result is shown as "Senaste väckning".

Default targets come from configured accent lights in Mysljus (or Vardagsljus if
absent). Ceiling lights that are off in that scene are not added. With default
targets, lights without status when a plan is made are skipped and reported and
never silently added later; explicitly chosen lights are the scope as saved, and
unavailable ones are skipped when the morning starts. White intent is included
with positive fade increments, so Party RGB does not leak into morning lighting.

Confirmation uses the routine document generation and an idempotency key. A
persisted retry receipt prevents an acknowledged or lost-response request from
starting twice, including after restart. Receipts are kept for 24 hours and at
most 1024 at a time; older ones are pruned when a new request commits, so a full
list never blocks new requests for good. Only while 1024 receipts are all younger
than 24 hours is a new request refused (`routine_request_capacity`). Receipts
written before they carried a time count as older than 24 hours. Manual scene changes cancel active fades
and snoozed continuations; a confirmed next-morning plan remains until
explicitly removed or skipped.

A confirmed automatic morning supersedes overnight Släck/OFF activation holds
only on that plan's saved light targets. This authority belongs to the durably
consumed scheduled occurrence (or its current snooze continuation), expires with
the run, and keeps routine provenance. New human lighting intent during the
consumption write or fade cancels it; cancel/skip during consumption prevents
lighting entirely. Unrelated held lights and generic scheduled routines retain
their OFF holds. The selected OFF scene's background reconciliation follows the
morning's target intent without restoring the overnight OFF state. Presence and
home/away still gate automatic lighting; music keeps its independent policy.

## Persistence and scheduling

The existing atomic `.routines.json` sidecar stores two owned definitions,
`bedtime-night` and `bedtime-morning`, plus bounded request receipts. Existing
custom routines are preserved; legacy disabled templates stay disabled. The new
flow runs through RoutineService and typed capabilities rather than a parallel
scheduler or device transport. No wake plan is created by installation, startup
or simply opening the Hub.

Consumed occurrences are marked durably before execution, so restart and a
backward clock correction cannot repeat them. A morning whose start passed while
Lugn was down, or across a forward clock step, still runs if it is at most
`rules.graceMinutes` late; later ones are skipped and the next wake is armed.
The consumption write retries when an unrelated edit lands at the same moment.
Active fades, snoozes and a pending return to Dynamisk do not resume after
restart. Button windows are
transient and never replay on restart. Owned definitions are edited through the
Hub and Väckning flows; the generic routine editor rejects their replacement.

The authenticated Hub POST `/display-api/bedtime` forwards to
`routines/bedtime`; the authenticated web API can use `/ui/api/routines/bedtime`.
The request includes `action`, `expectedGeneration` and `requestId`. Start/plan
also include `wakeTime`, `mode` and the explicit optional `music` boolean. Clear
removes and skips the plan; morning starts manually without inventing a future
wake. `settings` carries the wake settings without `skipDates`; `skip` takes an
optional `date` (default: the next wake) and `unskip` a `date`. Both Hubs and the
web panel use the same route.

Older builds do not understand the added routine fields (including `wake`). Test deployments retain
an old-sidecar backup and a rollback helper. Restore that routine sidecar when
rolling back; preserve config, scenes, camera and volume preferences separately.

## Verification boundaries

All automated behavior tests use fake clocks and simulated adapters, including
DST, persistence conflicts, retries, restart, manual intervention, optional music
policy and unavailable lights. Browser checks use isolated local fixtures and a
simulated room runtime. Deployment checks read health, state, served assets and
preference hashes; they do not run a real bedtime/wake sequence or start music.

Simulated Hub screenshots (1024 × 600): [Bed](lugn-2/screenshots/bedtime/bed.png),
[wake question with music explicitly selected](lugn-2/screenshots/bedtime/wake-music.png),
and [Desk](lugn-2/screenshots/bedtime/desk.png). Music starts unchecked.
