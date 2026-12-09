# Music

## Where to look

The sections to open instead of the whole file:

- [Dashboard controls](#dashboard-controls) — dashboard buttons, and manual and automatic volume fades
- [Lyrics](#lyrics) — timed lyrics from LRCLIB and following playback position
- [Verification after missing feedback](#verification-after-missing-feedback) — what Lugn does when an accepted command gets no feedback
- [Automatic playback rules](#automatic-playback-rules) — pause on empty, resume on entry, the 23:00 rule
- [Volume policy](#volume-policy) — daily offset curve, per-player manual/auto authority selector
- [Restart and durability](#restart-and-durability) — what music intent survives a restart
- [State and command confirmation](#state-and-command-confirmation) — observed versus accepted state, command ledger matching
- [Current limitations](#current-limitations) — known gaps; verification evidence lives in [MUSIC-VERIFICATION](MUSIC-VERIFICATION.md)

Lugn controls music targets through explicit semantic IDs such as `music.room`.
Each target may use either a direct LAN WiiM transport (`wiim.music`, using
the WiiM HTTPS HTTP API with HTTP/1.1 keep-alive and UPnP GENA push events —
see [Direct WiiM transport](WIIM-DIRECT.md)) or a Home Assistant
`media_player.*` entity (`homeAssistant.music`, which remains available as a
fallback). Available operations on Home Assistant targets depend on the HA
integration behind the mapped entity.

## Dashboard controls

The custom room dashboard provides:

- **Spotify DJ** — play configured preset 1.
- **Optical** — play configured preset 4, useful for the optical input.
- Play/pause.
- Volume down/up in 5 percentage-point steps.

The monitor light bar's wireless dial is a volume knob by default: turn for
the volume, press for play/pause, double press for the next track (see
[LIGHTING § The wireless dial](LIGHTING.md#the-wireless-dial-a-whole-room-control)).

The capability API includes `music.getState`, `music.getPolicy`, `music.play`, `music.pause`,
`music.setVolume` (0..1), `music.setVolumeAuthority`, `music.fadeVolume`, `music.cancelFade`, and
`music.selectSource`. Fade requests use `{ target, volume, durationMs }`, with a
1 second to 2 minute duration. Source names must appear in the target's
configured `sources` allowlist; copy their exact spelling from the entity's
Home Assistant `source_list`. An empty allowlist disables source changes. The
bridge uses fixed media-player services documented by
[Home Assistant](https://www.home-assistant.io/integrations/media_player/).

The preset numbers can be changed under each `homeAssistant.music` mapping.
Each target can also have an allowlist of exact source names copied from its
Home Assistant `source_list`. The dashboard targets the first configured music
player and does not expose a source selector.

Preset requests use Home Assistant's `wiim.play_preset` action with the mapped
`entity_id` and configured numeric `preset`. The mapped integration must expose
that action. Lugn does not send preset numbers through `media_player.play_media`.

These are explicit user actions. They remain available when HA reports the
resident away; the away gate controls automatic music actions.

### Volume fades

Fades require an available target and a volume observation no older than the
command feedback timeout. The controller interpolates bounded steps (at most
50, no faster than every 250 ms), sends each as a normal volume command, and
waits for that command to be confirmed by the existing ledger before sending
the next step. It stops if feedback leaves the expected segment, the target
becomes unavailable, a direct volume request supersedes it, or feedback times
out. A requested duration must allow at least 250 ms per 0.02 volume step (a
full-scale fade therefore needs at least 12.5 seconds). Cancelling stops future
steps; an already dispatched Home Assistant service call cannot be recalled.

The latest fade is exposed at `music.fades[target]` with its start, target,
nominal duration, expected/observed/last-issued volumes, status, settling end,
and a diagnostic reason when it stops early. A completed fade remains in a
2-second settling window before it is marked complete. That window tolerates
late observations around the target, but a move outside the 0.02 tolerance
marks the fade interrupted. An overall duration-plus-30-second deadline and
the existing per-command timeout keep a stalled fade bounded. These tolerances
are initial software defaults and need measurement against the real WiiM.

### Automatic fades

Volume changes the policy makes on a **playing** player move gradually instead of
jumping: a second person arriving or leaving, the room volume returning to its
curve after a longer gap, or the passive person reduction under a human hold.
Each is the same attributed fade as above, begun by Lugn, so the controller keeps
following every step. A fade takes at least 3 and at most 30 seconds (400 ms per
0.02 step).

A move is still one exact command when it is too small to fade (under 3 points),
when the player is not playing (nothing is audible, and playback starts at the
right level), when a volume command is already in flight, when the observation is
too old to start from, and always for the optical/source trim, because a receiver
restores its own volume on a source change. `musicAutomaticFades: false` on the
engine sends every policy volume as one command.

Manual-change detection depends on three rules:

- Intermediate fade steps and the destination sit on **whole percent**. A player
  that truncates (the WiiM through Home Assistant) would report a fractional step
  below its value, and a fade step is deliberately not matched by the truncation
  rule, so it would read as a human adjustment. A policy volume of 0.2088 fades to
  0.21; the reached level is not corrected again.
- Every step is authorized by re-evaluating the policy itself. The fade continues
  only while the policy still wants the same destination and operation, and a step
  must lie between the fade's start and destination. Under a human hold only the
  passive person reduction qualifies; a fade started on the policy's behalf
  without that evaluation is still held, and the hold, its reference and the
  selected mode are never rewritten by the fade.
- A report that matches no step is an external change as before. It claims manual
  ownership (de-offset by the person reduction), cancels the remaining steps and
  leaves the human's value in place. A dashboard volume request during a fade
  does the same through the ordinary direct path.

When the policy's destination changes during a fade (for example the count
changes again), the fade is replaced toward the new destination or, if the policy
no longer wants a move, cancelled. Confirmed absence, home/away, disabled
automation and settings changes cancel it as they cancel any automatic fade. The
per-player Manual/Auto selector is refused while a fade runs, as for any fade.

Volume matching allows a difference of 0.005 in Home Assistant's 0..1 scale.
The WiiM stores whole percent and truncates, so a policy request between two
percent steps (for example 0.2088) is reported as the lower one (0.20). That
feedback also matches the request, so it is not mistaken for a human adjustment
and does not switch the player to Manual. Requests already on a whole percent and
fade steps keep the 0.005 tolerance.
An observation cached from before a request cannot confirm it, and a matching
observation only proves that HA reported the expected value. The volume policy
tracks authority separately from attribution: explicit/manual volume changes
claim persistent manual ownership without changing the configured automatic base.
Automatic policy actions are attributed to Lugn only when they are allowed. See
[Volume policy](#volume-policy) for the distinction between active owner, last
changer, automatic adjustment, baseline and target.

## Lyrics

The Hub's Musik page can show timed lyrics from [LRCLIB](https://lrclib.net), a
free service without an account or key. When a Hub shows the lyrics, Lugn sends
the track's title, artist and, where known, album and length to `lrclib.net`;
nothing is sent while the lyrics are off. Behind a computer input the track is
the computer's playing media, so a browser video with a title and channel is
looked up too (recordings over 20 minutes are not).

The Hub names only the player (`GET display-api/lyrics/<target>`); Lugn picks the
track from its own state. An exact lookup comes first. Without timed lines there,
a search result counts only if its length is within 3 seconds. Answers are kept
in memory: a day for lines, an hour for an unknown track, 20 seconds after a
failure. Nothing is stored on disk.

### Following playback

Home Assistant reports a media player's position in whole seconds, a few apart,
which put lines about a second late and up to two. Name each WiiM in the
configuration to have its position read directly (`getPlayerStatus`, read only;
the player stays controlled as before):

```json
"lyrics": { "players": { "music.room": { "wiimHost": "192.168.1.20" } } }
```

While lyrics are on screen a Hub asks `GET display-api/playhead/<target>` about
once a second. The answer comes from the computer's media behind a computer
input, else from the named WiiM, else from the last report (`coarse`). The page
counts on from the median of the last few answers on its own clock, takes a
change over 0.35 s as a seek, and hands each line change to the compositor ahead
of its time, 0.15 s before the line is sung plus the Hub's chosen delay.

The Musik page asks for the playhead in every layout while it is shown, and four
times a second for a moment after a step, at a track's end and while a new cover
is on its way. A named WiiM's track leads the page: its title, artist and cover
show before Home Assistant reports them, and so does the computer's playing
Spotify media behind its input. A player someone is asking about is watched four
times a second while it plays and once a second while it does not (a Hub's own
question is still put to the player at once), and a change of track or cover is
pushed to the Hubs (`nowPlaying` in the state). Lugn reads a WiiM's cover
address from `getMetaInfo`; the computer's comes with its media, where the
input's `computerAudio.artwork` allows it. Covers are fetched only from
`https://i.scdn.co/image/`, as JPEGs of at most 2 MiB, over a connection kept
open while a Hub looks, and served as `display-api/player-art/<id>`; other
sources keep Home Assistant's artwork. With lyrics on the page (the playhead
route ending in `/lyrics`) a new track's lines are asked for at once.

Once a minute a Hub showing lyrics reports its request times and how late line
changes were committed (`hub probe` with phase `lyrics` in Lugn's journal).

## Verification after missing feedback

Service acceptance still does not confirm device state. If an accepted command
has no matching subscription feedback by the configured feedback timeout
(10 seconds by default), Lugn reads only its mapped Home Assistant entity with
`GET /api/states/{entity_id}`. This is **Home Assistant's stored entity report**,
not a physical WiiM poll. An unchanged entity may legitimately have an update
timestamp older than the command; a read older than a newer known report is
rejected. The read does not emit a subscription observation or advance its
watermarks, change volume ownership/baseline, clear Pause, or confirm a preset.

The original command carries optional typed `recovery` metadata: stage,
`attemptCount` (initial attempt plus at most two retries), `lastAttemptAt`,
`deadlineAt`, `nextAttemptAt`, `stopReason`, and the separate `reported` values
and `verifiedAt` time. A matching read ends recovery at `matched`; the command
remains `unconfirmed`, because a current HA match does not prove what caused it.
Ordinary matching feedback can still confirm through the existing controller.

```mermaid
stateDiagram-v2
    awaiting_feedback --> verifying: accepted attempt times out
    verifying --> matched: HA currently reports requested value
    verifying --> waiting_retry: different report and intent still valid
    waiting_retry --> verifying: 2s / 5s, fresh pre-retry read
    verifying --> retrying: pre-retry read still differs, authority rechecked
    retrying --> awaiting_feedback: retry accepted
    awaiting_feedback --> stopped: feedback / supersession / deadline
    verifying --> stopped: unavailable, invalid, failed or ambiguous read
    waiting_retry --> stopped: supersession / policy change / deadline
    retrying --> stopped: failed or still-pending dispatch / deadline
```

The bounds are fixed, without new configuration:

- At most **two extra attempts**, only for absolute volume or Play/Pause.
  Backoff is **2 seconds before retry 1**, then **5 seconds before retry 2**.
  Each retry gets another fresh read before dispatch; there are at most five
  reads per original command. Reads and retry dispatches do not overlap.
- Each read has a **5-second timeout**. All recovery work has one **60-second
  deadline from original issue**, enforced with the monotonic clock, including
  pending reads, dispatch acceptance and feedback waits. If dispatch was still
  pending when its feedback wait expired, later acceptance cannot start recovery.
  Abort signals bound HA requests; late continuations are discarded even if a
  custom adapter does not honor cancellation.
- Source commands get verification only. Presets can expose reported playback
  status but cannot confirm the selected preset and are never resent. Fade
  steps keep their own bounded feedback lifecycle and never enter this recovery.
  Adapters without optional `readStatus` retain `unconfirmed` with the typed
  `read_unavailable` reason; Lugn does not blindly resend.

Authority is checked before and after reads, after backoff, and synchronously
before dispatch, including after state-publication subscribers run. New direct
or physical intent invalidates old work through per-target generations that
outlive equal timestamps and pruned command history. Playback, preset and source
requests share an ordering domain; volume, fade replacement/cancel and physical
volume use the independent volume domain. Recovery dispatches preserve the
original manual intent and playback absence deadline rather than creating another hold.

A change between two known available source values also cancels playback recovery,
even if playback and HA `last_changed` stay unchanged. Verification compares the
source against the original request's known source, including on its first read;
that read cancels only recovery and does not create subscription intent or a
Play/Pause hold. Null/unknown sources and title-only updates do not establish a
source change. A recent source/preset request cannot prove that it caused a later
source report, so this cancellation is conservative even for a possible delayed
Lugn echo. Ordinary source confirmation and accepted late Pause attribution still
apply; source cancellation itself neither creates nor clears manual Pause or
volume ownership. A separately attributed physical Play/Pause retains its existing
policy behavior.

HA timestamps can contain microseconds that JavaScript truncates to milliseconds.
A known Playing-to-Paused transition tied with the latest playback request yields
to Pause; equal-time Playing cannot clear a Pause hold. A status read reporting
Paused with the original Play issue timestamp also stops recovery, without
creating a hold or claiming a confirmed physical Pause. Strictly older playback
timestamps retain the existing stale-feedback rules.

Human Play/Pause remains independent from volume and usable while away/unknown.
Human volume retries require the same live manual hold. Explicit automation
handback cancels them; temporary BILRESA all-off/restore retains a valid hold.
Automatic volume additionally requires occupied/non-away/enabled policy and the
same person/day target and context. Automatic Play requires occupied/non-away,
05:45–23:00 Stockholm time, a clear Pause hold and the original entry context.
An automatic empty-room Pause is retried only while still confirmed empty; an
away Pause only while still away. Unknown, return or home recovery cancels old
work, even without a replacement command. Repeated identical samples do not
renew the recovery deadline. A different HA read whose change timestamp is
newer than the original intent is ambiguous physical intent; Lugn stops rather
than overwriting it. Read/dispatch failures also stop this recovery. Normal room
policy may independently evaluate later fresh commands; the attempt cap applies
to this original command's recovery lifetime.

The dashboard command status (visible alongside the primary controls and in the
music view) explains checks, attempts and stop reasons. **HA-kontroll** identifies
the separate read result. The main reported volume/playback still comes from the
subscription; when a newer disagreeing read exists, that volume is labelled
**Senast**. A newer subscription observation restores its ordinary freshness
label. Neither value claims physical or causal confirmation.

Recovery is **process-local** and is not persisted or replayed after restart.
The durable volume mode/reference and independent Pause continuity survive restart.
Disposal cancels timers and invalidates pending continuations. Actual
HA/WiiM timing and physical behavior remain subject to the protocol below and
[Music verification](MUSIC-VERIFICATION.md).

## Automatic playback rules

1. A confirmed room-empty transition pauses each configured player and records
   whether it was playing so a short return can preserve continuity.
2. A confirmed room-entry transition from `confirmed_empty`, from 05:45 until 23:00
   Europe/Stockholm time, resumes only an eligible Lugn-owned pause within 20
   minutes. A silent or uncertain short return does not start DJ. Receiver
   resume requires confirmed pause feedback and the same known source; a pending
   pause can resume when its confirmation arrives after a rapid return. Computer
   playback requires its existing matching pause lease. After 20 minutes, a fresh
   entry can start Spotify DJ preset 1 for receiver playback if nothing is
   playing. A computer-routed input retains its separate lease-based behavior
   and does not fall back to DJ.
3. From 23:00 until 05:45 (Europe/Stockholm), including after midnight, Lugn
   does not automatically start or resume playback. The early end leaves room
   for a wake at quarter to six (see [Bedtime](BEDTIME.md)). Reaching 05:45 alone
   does not start music; a new eligible entry is required.
4. A Home Assistant `away` observation immediately pauses currently playing
   music, prevents later presence-driven starts/resumes, and cancels automatic
   volume adjustments. Returning to `home` or `unknown` while the room is occupied
   restores eligible volume policy, but does not itself start music or clear a
   manual volume hold.
5. Home status `unknown` is not treated as away and therefore does not gate the
   room-presence policy. It is shown separately on the dashboard.

Manual play, pause and preset requests still work while away. A confirmed-empty
room continues to pause music regardless of home status.

An explicit user Pause cancels automatic resume eligibility immediately, even
if playback feedback is delayed or the room is already empty. Room re-entry
before the room-session deadline does not resume or start a preset. The Pause
belongs to that visit: the authoritative session end releases it, and a later
fresh entry may start normal playback, subject to quiet hours, home/away and
availability guards. The default session window is 20 minutes, independently
configurable through `roomSessionContinuityMs`. A return strictly before the
deadline keeps Pause; at or after the deadline it is a new visit, even if the
expiry callback runs late. Expiry itself never sends Play or a preset.
Explicit Play/preset or a genuinely newer physical Playing transition releases
Pause immediately, also when the player passes through buffering on the way
there. A newer Pause made while absent survives the older visit's
expiry and binds to the next confirmed occupied visit. Unknown gaps, duplicate
empty samples and home/away changes neither renew nor cancel this boundary.
Metadata-only Home Assistant updates keep the reported state visible but do not
cancel that Pause, including after command timeout or history pruning. Playback
transition ordering uses `last_changed`, rather than attribute-update time
`last_updated`. Physical pauses also cancel automatic resume eligibility.

## Volume policy

The automatic volume offset uses Europe/Stockholm local time and is applied
while the room is occupied and the resident is not confirmed away:

| Time              |   Daily offset from baseline |
| ----------------- | ---------------------------: |
| 00:00             |        −15 percentage points |
| 03:00             |       −7.5 percentage points |
| 06:00–22:00       |                     0 points |
| 23:00             |       −7.5 percentage points |
| Approaching 00:00 | falls linearly to −15 points |

The curve rises linearly from −15 points at midnight to baseline at 06:00, stays
at baseline through 22:00, then falls linearly back to −15 points at midnight.
When the STL27L snapshot count is greater than one, Lugn subtracts a further
10 points. An unknown count adds no person offset. These adjustments stack and
the automatic result is clamped to 5–80%.

Each player has a fixed automatic base, edited independently in the music
settings (`autoBaseVolumes`). A player without a saved entry uses 30%. The
configured base plus the daily/person offsets produces the automatic target,
clamped by the configured automatic minimum and maximum. Player observations,
manual adjustments, fades and service feedback never rewrite this base. Legacy
settings load with the 30% fallback; old inferred/user baselines are not promoted
to configured preferences.

A dashboard/user volume request, human fade, physical remote or attributed
external WiiM/HA volume change selects persistent **Manual** mode for that player.
The latest human volume is kept separately as its manual reference. Manual mode
survives person-count changes, unknown presence, home/away changes and short
absences. After 20 minutes of confirmed room absence, Manual returns to Auto;
a volume adjustment during the absence starts a new 20-minute interval. The
absolute deadline survives restart, and expiry sends no volume command while the
room is empty. Playback Pause and its room-session expiry remain separate.
Human volume commands and fades remain usable while away or unknown, or with
automatic volume disabled. Service acceptance does not prove that the player
reached the requested level.

By default, `passiveMultiPersonReductionEnabled` is **false**. Manual mode then
sends no automatic volume commands, including daily curve ticks and count changes.
When enabled, Manual permits only the configured person offset: count greater
than one reduces the manual reference; a known count of one restores it. Repeated
counts do not compound the reduction. Changing volume while reduced updates the
reference after removing the current person offset, so returning to one person
preserves the latest human adjustment. The effective manual result is clamped to
0–100%, independently of the automatic caps; its unclamped reference is retained
so later reductions remain reversible. Manual mode never applies the daily curve.
Changing the person offset recalculates from that same reference; disabling the
passive feature restores it on the next eligible evaluation.

Passive commands require enabled automatic volume, occupied presence, non-away
home status, a known person count and an available volume observation. Unknown
count, unknown/empty presence and unavailable players suspend dispatch; recovery
of known occupied context evaluates the reference again. Active human fades are
never interrupted by passive correction. Their actual terminal volume, or their
destination after successful settling, becomes the manual reference accounting
for the person offset when that fade began. Newer human intent takes precedence over stale
fade callbacks and feedback. Recovery retries recheck the exact current target
and authority before dispatch. Passive commands remain attributed to Lugn while
the selected mode and human manual reference remain Manual.

### Per-player authority selector

`music.setVolumeAuthority({ target, mode: "manual" | "auto" })` is a human-only
per-player action. Manual captures the settled, available reported volume without
sending a volume command and persists that selection. It neither rewrites the
automatic base nor touches playback. Selecting Manual again cannot weaken an
actual volume adjustment. Auto explicitly clears that player's manual reference
and selection, enables the global volume policy if suspended, then evaluates its
configured automatic base and offsets. Enabling also resumes eligible Auto players;
other players' Manual selections and playback/Pause remain unchanged. Auto still
respects empty/away/unknown/availability guards.

Enabling automatic volume, including BILRESA single-press toggles and temporary
all-off restoration, preserves each player's Manual selection. Only explicit Auto
handback releases that selection. Selecting Auto during temporary all-off also
supersedes its saved volume suspension, so the later lighting restore cannot undo
the newer Auto choice.
Saving settings preserves mode. Both selector choices reject unavailable or
untrusted volume, outstanding volume dispatch/recovery, newer disagreeing
readback and active/settling fades. Accepted selections invalidate older retries;
an already dispatched service call cannot be recalled.

The typed snapshot exposes `mode`, `configuredBaseline`, `manualReference`,
`passiveReductionActive`, `activeOwner`, `lastIntentActor`, `policyEnabled`,
`policyActive`, `activityReason`, `manualHold`, `selectorIntent`,
`lastAuthorityIntent` and `authorityControlBlocked`. `baseline` aliases the fixed
configured base (`baselineSource: "configured"`); `target` is the counterfactual
automatic target. `effectiveTarget` is the current manual destination, including
an optional passive person reduction, or the permitted automatic destination.
A suspended manual mode retains its reference and selected mode without claiming
an automatic command is active. The legacy `controller` and `automatic` fields
remain available. Durable intent persists the mode, selector provenance and
manual reference separately from observations, fades and command history.

`state.music.volumeChanges[target]` separately records the last reported volume
change, its observation time, provenance and attribution. Initial seeding,
command acceptance and exact same-volume metadata updates do not invent a change.
`correlated` means feedback names a known matching command; `matched` means its
value/timing matches tracked intent without causal correlation; `external` means
there is no such match. A matched report is not proof that Lugn caused the change.
Delayed automatic feedback can remain the last reported changer while valid
manual ownership still prevents unrelated automatic adjustments. Reported changes
include small differences below the existing manual-ownership noise tolerance.

The playback policy snapshot exposes typed `activityReason`, `entryEligible`,
`quietHours`, the independent `manualPause` hold and a live `resumeExpiresAt`.
`entryEligible` means an automatic action is permitted on the **next fresh
confirmed entry from empty**, not that playback is currently active or may start
immediately. It can be true while the room is empty and waiting for entry.
Occupied startup/repeated occupancy waits for a new entry. Pause, away, unknown
room presence and quiet hours suppress eligibility; quiet hours are 23:00–05:45
in Europe/Stockholm. Availability suppression matches the existing restored
continuity guard; ordinary playback entry does not acquire a new availability
rule. The volume enable switch does not disable playback.

`music.getPolicy` returns the target's volume/playback snapshots, last reported
volume change and typed decision history. The display payload exposes the same
playback snapshots and `generatedAt` for countdowns independent of Hub clock skew.
History is bounded to 128 total music decisions and deduplicates unchanged
ownership, reason, enable state and continuity deadlines. It records evaluated
transitions, not every clock instant: the existing enabled volume-policy minute
tick evaluates quiet-hour reasons, while disabled policy has no periodic volume
evaluation. Unrelated lighting publications do not refresh music history. Reads
do not append history. Report attribution and history are runtime diagnostics,
never persisted or replayed after restart. This covers the music portion of issue
#14; shared lighting/prelight decision history remains a follow-up.

The Hub details distinguish reported and requested volume, the current owner's
effective target, baseline and calculated daily/person adjustments. An unknown
person count remains unknown rather than reusing a stale value.

## Restart and durability

The runtime saves logical music intent in the existing private state file
alongside lighting intent. It retains per-player mode, selector intent, manual
references and destinations, human provenance and creation times, volume-policy
enable state, absolute playback confirmed-absence deadlines, independent explicit
Pause holds, and the prior
enable setting for BILRESA temporary all-off mode. Restoring that temporary mode
on the next long press preserves Manual mode. Fixed automatic bases and passive
reduction preferences are saved in the separate volume-settings document.

Restoration happens before fresh Home Assistant observations. Startup presence,
reported volume and playback remain unknown; requested commands, command history,
positive Play requests and fades are never replayed. A saved manual destination
does not mean that volume was reached, and restoration does not send it to the
player. A fade interrupted by restart keeps its saved human destination and the
manual reference; it does not continue fading or claim completion, and the
configured automatic base remains unchanged.

Short confirmed absences preserve the absolute playback window across restart,
but receiver pause command proof is process-local: after restart a short return
will not automatically resume receiver playback. At its exact expiry a new eligible
entry may start the normal preset. Startup, HA seeding/recovery and unknown
presence alone send no restored music commands. The first confirmed-empty
heartbeat may pause playback for safety but does not renew saved deadlines or
resume eligibility. The manual volume absence deadline survives downtime.
Repeated restarts cannot extend playback continuity.

Visit-scoped Pause persists a safe session boundary (`sessionBoundary`, with
absolute `suspendedAt`/`expiresAt`; both null until confirmed empty). RoomSessions
recovers only that boundary: startup still has no public session or known
presence. A short return preserves Pause, and an expired saved deadline releases
it without sending a command. Repeated empty samples/restarts or a changed
session duration cannot extend a saved deadline. If the saved visit had no
confirmed exit, startup/unknown time is not evidence of absence: the first fresh
confirmed-empty sample establishes the deadline. A Pause made while absent, or
legacy intent without a boundary, is conservatively retained until explicit
playback or the end of the next confirmed occupied visit.

A persisted `playbackReleasedAt` watermark prevents delayed feedback from the
ended visit from recreating Pause, including after restart and command-history
pruning. Paused feedback dated strictly before the original confirmed exit
still belongs to that visit even when delivered during absence. At the exit
timestamp an ambiguous physical Pause is conservatively treated as newer intent.
After release, timestamp-less Paused snapshots cannot establish a new physical
Pause; a newer HA `last_changed` or explicit human Pause is required. Reported
playback remains visible. None of these release paths modifies volume holds,
manual references, configured automatic bases or volume-policy enable state.

A retained Pause's original timestamp protects it from stale Playing transitions
and metadata updates. The first Playing snapshot after startup or availability
recovery preserves Pause,
even if HA advanced `last_changed`; that snapshot cannot prove human Play.
An explicit Play/preset or an attributed newer physical Playing transition after
a known observation baseline can release it. Freshly reported physical states
remain visible while the hold persists.

Persistence uses the existing 150 ms coalescing and atomic private-file write.
Graceful shutdown flushes pending intent. HTTP/service acceptance is not proof of
a durable write: an abrupt kill or power loss during the debounce or in-flight
write can lose the latest change. Completed snapshots survive restart; stronger
per-request durability would require a separate synchronous acknowledgment or
journal. Physical power-loss testing remains pending.

The reader accepts legacy lighting-only version-1 files. Installations with music
write a version-2 envelope; older Lugn binaries reject that envelope and may start
without saved lighting or music intent after rollback. Back up state before
changing versions. Lighting-only installations retain version 1. Invalid music
or changed music target IDs do not discard valid lighting, and invalid new music
write input retains the last valid music section. Neither observations nor
configuration secrets are stored.

## State and command confirmation

The runtime observes playback, volume, source, title and availability from the
initial Home Assistant state query and later WebSocket updates. Service request
acceptance is separate from observed state:

- matching new playback, volume or source feedback can confirm a command;
- commands time out as unconfirmed when no matching observation arrives;
- preset selection is never reported as confirmed because the HA media-player
  state does not expose the selected WiiM preset;
- a seek (`music.seek`, seconds into the playing track) is handled like a track
  step below: never confirmed or retried, no playback or volume intent, and the
  same four seconds of tolerance. It is refused without a reported track length
  or past it. Home Assistant gets `media_seek`; the direct WiiM transport sends
  whole seconds;
- a track step (`music.skipTrack`, Föregående and Nästa låt) is never confirmed
  or retried:
  nothing in the player's state says it happened, and a retry could skip
  twice. Players often pass through pause, idle or buffering on the way to the
  next track, so for four seconds after a step a playback change that happened
  after the step is held back instead of being taken as someone's Play or
  Pause. When the four seconds end, a player still on a different playback
  than before the step (and not matching a pending Play/Pause request) is taken
  as that external change after all, with the held-back timestamp; a change
  timestamped before the step is never held back;
- a successful HA response does not prove that sound is physically audible.

Home Assistant's REST service response does not give this adapter a causal
command context to match later media-player feedback exactly. An accepted
pause that times out remains eligible for matching paused feedback for up to
30 seconds from its latest attempt, so delayed room-empty feedback does not look
like a manual pause. The original issue time still orders it before newer human
playback intent; a retry does not become a new intent.
Selecting a source cancels an old Pause's recovery, while its accepted
feedback retains this one-use attribution window. It must not manufacture a
manual Pause hold or replace a human Pause's original age and provenance.
Newer Play/Pause or preset intent still takes priority.
Newer external playback intent also outlives command history and equal issue
times: after external Play, a later/equal-time Paused report cannot be attributed
to an older accepted Pause. A strictly earlier playback timestamp remains
historical. If HA reports Playing then Paused with the same timestamp,
Lugn conservatively holds Pause; equal-time Playing never releases it, and
repeated Paused metadata does not renew it. Without causal context the tie is
ambiguous, so explicit Play or a genuinely newer Playing transition is required.
Within that bounded window, a separate external pause to the same state can be
indistinguishable; exact attribution requires a correlated Home Assistant
WebSocket service context.

Within the command feedback timeout, the first changed volume observation
matching an accepted, superseded volume request is attributed to that older
request without clearing a newer pending target. This attribution is consumed
once; subsequent physical changes, including a return to that level, remain
external. Without a causal HA context, an external change to that exact older
level can be indistinguishable from its first delayed feedback.

After newer human intent, the first changed observation matching an older
accepted or still in-flight **automatic** volume command is attributed to that command for up to
30 seconds from both the older command's latest attempt and the human intent, including commands
that have already confirmed or timed out. It updates reported volume but cannot
replace the manual reference or interrupt a newer human fade. Attribution is
consumed once; metadata-only repeats keep ownership unchanged. Explicit command
correlation is honored for retained commands regardless of delay. Once records
are pruned, or outside the uncorrelated window, HA REST cannot distinguish delayed
feedback from a genuinely newer physical change to the same value. Such a change
can update the manual reference but never rewrites the automatic base or releases
Manual mode.

If older automatic feedback and a current human fade step have the same value,
uncorrelated repeats can remain classified as stale. The current fade may then
finish unconfirmed and retain its last trusted volume rather than claim success.
Fresh correlated feedback resolves this ambiguity; the HA REST adapter currently
provides no command correlation. Manual ownership remains in force either way.

Each target must map to a distinct `media_player.*` entity. Preset IDs default
to Spotify DJ `1` and Optical `4`; exact source names are allowlisted per
target. The adapter uses fixed `media_player` services and does not accept an
arbitrary entity ID or service call from a dashboard request.

## Current limitations

See [Music verification](MUSIC-VERIFICATION.md) for deterministic scenario
coverage, reset policies and the unperformed physical-device protocol. Daily
offsets and automatic-start gates use Stockholm wall time at minute resolution;
the curve follows skipped/repeated local hours at DST. Confirmed-absence
deadlines use absolute elapsed milliseconds and retain the same 20-minute
boundary across DST. Manual mode resets after 20 minutes of room absence.
While Manual remains selected, automatic volume commands remain suppressed unless passive person reduction is enabled;
that feature uses its own occupied/known-count/available guards.

- For Home Assistant targets, music control depends on Home Assistant exposing
  and supporting the needed media-player service for the mapped device.
- Preset request confirmation is unavailable from the current HA observations.
- Direct WiiM targets (`wiim.music`) talk to the WiiM directly over LAN (HTTPS
  HTTP/1.1 keep-alive + UPnP GENA push) for lower feedback latency, true
  physical input-mode reporting and direct physical `readStatus()` verification;
  write commands beyond `switchmode:optical` remain unit/mock-verified until
  spot-checked on hardware (see [Direct WiiM transport](WIIM-DIRECT.md)). The
  computer agent switches the input to Optical directly over a warmed WiiM HTTP
  API connection on its own.
- The Hub music-settings editor controls fixed per-player automatic bases, daily
  offsets, person offsets, caps and optional passive Manual reduction. The compact
  room dashboard still targets its configured player without a source selector.
- Abrupt termination can lose intent not yet durably written; a successful music
  request does not acknowledge persistence. Physical power-loss and exact WiiM
  feedback behavior remain unverified.
- Physical WiiM timing, causal HA feedback attribution and fade trajectory
  tolerances remain unverified. On a test instance, change volume physically
  while occupied, cross 22:00/23:00/midnight/06:00, leave for less than 20 minutes,
  then leave beyond the exact 20-minute boundary and restart. Verify Manual mode
  resets to Auto and the automatic base stays unchanged. With passive reduction off,
  verify no automatic volume commands occur in Manual; with it on, verify one
  reversible reduction for multiple people, restoration for one person, and no
  correction during unknown count, absence or unavailable feedback. Return volume
  to Auto explicitly and check its fixed base plus offsets. Also interrupt fades,
  disconnect/reconnect HA and delay
  service feedback; compare reported volume and command confirmation separately.
