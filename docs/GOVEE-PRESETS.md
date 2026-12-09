# Govee in Lugn presets

Presets can combine ordinary static lamps with Govee app animations and ceiling
power masks. The installed companion supplies exact playable effect labels and
model capabilities; the editor never invents scene names or zone capabilities.
Saving a preset changes its definition only. Activate it to change the lamps.

## Configuration and compatibility

Opt in in the **main Lugn configuration**, using an explicit absolute path:

```json
{
  "govee": {
    "socketPath": "/home/bruno/.local/state/lugn-govee/control.sock"
  }
}
```

This requires the companion's preset-control Unix socket API. An older companion
without that API leaves effects unavailable; ordinary local OFF remains possible.
Capability loading has a two-second deadline, does not block startup indefinitely,
and retries every 30 seconds. Existing presets without `govee` remain valid.
Saved preset files retain version 1: the new optional field is additive. Applied
lighting snapshots persist intent, never session control IDs or delivery status.
External HA selector leases still preserve the prior durable room intent/holds.

The web preset editor offers white Kelvin, static RGB, a catalog animation and,
where supported, main/ring selection. Brightness and color apply to the whole
fixture. The H60A6 advertises separate zone power only; no independent zone RGB or
brightness is implied. Its captured Govee capability is **2700–6500 K**. Lugn clamps
its desired and dispatched Kelvin to that range, avoiding Matter's erroneous
15 K minimum. Small readback differences such as 2702 K for 2700 K remain normal
mired rounding under the existing lighting-feedback tolerance.

## Example definitions

Use labels from the current `/capabilities` response. These examples use the
verified installation's semantic IDs and catalog labels; include all desired
room lamps in real presets. Omitted targets retain their existing intent.

```json
[
  {
    "id": "scene.ring_aurora",
    "name": "Norrsken i ringen",
    "lighting": {
      "lighting.govee_ceiling": { "power": true, "brightness": 20 },
      "lighting.govee_strip_2": { "power": true, "brightness": 25 },
      "lighting.govee_table": { "power": true, "brightness": 15 }
    },
    "govee": {
      "lighting.govee_ceiling": {
        "effect": "Aurora",
        "zones": { "main": false, "ring": true }
      },
      "lighting.govee_strip_2": { "effect": "Forest" },
      "lighting.govee_table": { "effect": "Forest" }
    }
  },
  {
    "id": "scene.ceiling_white",
    "name": "Huvudljus och ring",
    "lighting": {
      "lighting.govee_ceiling": {
        "power": true,
        "brightness": 60,
        "colorTemperature": 4000
      }
    },
    "govee": {
      "lighting.govee_ceiling": { "zones": { "main": true, "ring": true } }
    }
  },
  {
    "id": "scene.static_color",
    "name": "Fast färg",
    "lighting": {
      "lighting.govee_ceiling": {
        "power": true,
        "brightness": 30,
        "rgb": [80, 30, 200]
      }
    }
  }
]
```

A Govee entry requires a corresponding included lamp with `power:true`. An effect
or rotation cannot be mixed with static RGB/Kelvin. Both zones OFF is represented by ordinary
whole-fixture `power:false`, without a Govee entry. Unknown effects or unsupported
zone masks fail validation before any effect write. Definitions remain readable
through a companion outage; activating unavailable effects fails explicitly.

## Effect rotations

Choose **Animationsloop** in the editor to select 2–16 distinct catalog effects
and an interval of 15–3600 whole seconds. For example:

```json
{
  "lighting.govee_strip_2": {
    "rotation": {
      "effects": [
        "Rainbow B",
        "Meteor shower",
        "Aurora",
        "Colorful",
        "Forest",
        "Party"
      ],
      "intervalSeconds": 30
    }
  }
}
```

This is an entry in a scene's `govee` map; include the powered lamp in `lighting`.
The engine owns one timer per target. The interval begins after successful
delivery, so slow writes never accumulate timer jobs. Steps wrap in saved order.
Only the definition persists; the current index, timer and control ID do not.
Restore waits for normal occupancy/explicit permission (or the configured window
policy below) and starts at the first effect. Each step gets a new live ID and reports requested `activeEffect` and
transport status, without claiming physical animation feedback.

Later steps skip ordinary power/brightness baseline writes and carry
`modeOnly:true` to the companion. LAN requires fresh native ON; the cloud path
requires a fresh valid ON state and omits global power ON. OFF, unknown power or
delivery failure stops rotation rather than reactivating the fixture or retrying
blindly. Accepted cloud work still cannot be retracted atomically. Reapply the
preset after resolving a failure.

Manual color/OFF, a new included scene, external selector takeover, confirmed
exit and shutdown invalidate pending steps. A permitted outward-facing window
effect is the exit exception described below. Omitted targets keep their current
rotation. After confirmed exit the intent may resume under the normal entry
permission, while an explicit manual OFF remains authoritative. This feature
requires the matching companion version supporting the mode-only restriction.

## Transitions and truthful status

The composite lighting adapter serializes each target across ordinary and Govee
writes: cancel/drain companion work, write baseline power/brightness/static mode,
then apply the effect and final mask. The companion enables desired ON zones
before disabling undesired zones. This prevents an intermediate whole-fixture
OFF during a main-only/ring-only transition from revoking its own generation.
Baseline changes and mask transitions may transiently light both ceiling zones;
final mask handling must follow all mode/brightness/effect writes. Cloud acceptance
does not prove atomic or simultaneous physical application.

When the fixture reports OFF and the mask is main-only or ring-only, the engine
marks the command `stageZones` and passes the mask it last delivered
(`knownZones`), which the fixture keeps through whole OFF/ON. The H60A6 ignores
every zone toggle while dark and lights with its stored mask, so after a
whole-fixture scene a ring-only ON first shows the main light at that scene's
brightness. Earlier versions powered the fixture with a cloud ring ON
(disable-first) and sent the main OFF once lit. That flashed the whole lamp
for 1–2 s whenever the stored mask still had the main light.

The H60A6 always powers on with the main light. A local Matter ON lights the
whole fixture at once. A cloud ring ON from a ring-only stored mask lit the
ring, then the whole fixture, and the main OFF then left the ring (Bruno,
2026-11-16). The adapter therefore lights the fixture through HA at 1 % (with
the scene's white or RGB), so the main light is barely visible. It waits for a
fresh native ON report (at most 4 s), because a toggle sent while dark is
ignored. Once lit, it sends only the unwanted OFF (`zoneOrder:"disable-only"`).
It waits 1.5 s for cloud delivery before the baseline raises the brightness,
and sends no later zone toggle. Removing the brief dim main light would need a
faster local zone command than the official cloud API offers.

An attended test series with Bruno isolated these rules. A Matter level/CT
write after a dark zone OFF relit the main light (immediately, after 2 s and
after 6 s). A main OFF sent once lit held through later Matter and API white
writes, until another ring ON was sent. That sequence, and the earlier ring ON
plus main OFF masks, flashed the main light.

For an already lit fixture, zones already lit get no ON toggle, so only the
needed OFF toggles are sent, or none. An unknown or dark wanted zone still uses
the enable-first mask, and the engine forgets the mask on an external handoff.
The platform bridge sends a static white after the zone toggles. The engine also remembers the static
white or RGB it last delivered. A zones-only preset skips an unchanged one, and
an effect or external handoff makes it unknown again.

Staging is best effort. If it fails or
no ON report arrives, the baseline and final mask still run, and a final failure
still ends in local OFF.

The fixture remembers its zone mask through whole OFF/ON, and an ordinary Matter
ON never changes it. After Lugn leaves a zoned fixture partially masked, the
next ordinary positive command's white reset therefore also enables both zones,
as does the first such command after startup or an external handoff, because
the mask is unknown then. That restore is sent alongside the local baseline,
not after it, so on a lit fixture the main light comes on without waiting for
HA. After that, ordinary commands skip the toggles until another partial mask.

A platform fixture configured with `staticColor:true` (the H60A6 here) also
sends the scene's white with a zones-only mask, after the toggles. Without an
effect, the ring therefore leaves a previous vendor scene and follows the same
Kelvin as the whole fixture. Effects keep their own colors. The adapter clamps
every vendor static Kelvin to the target's range, since an API-rejected value
would otherwise end in the failure OFF.

`lighting.devices[target].govee` exposes requested `intent`, optional session
`controlId` and `status` (`pending`, `sent`, `failed`). The ID is published only
while illumination is permitted. `sent` is transport acceptance, **not physical
animation or zone confirmation**. Govee's API acknowledgement cannot retract or
prove ordering of already accepted firmware work. The barrier guarantees drain
and no further stale sends after acknowledgement, not hardware atomicity.

A new scene, ordinary manual control or confirmed exit invalidates the old
session ID before delayed writes continue. Ordinary controls reclaim static mode;
whole OFF remains the local Matter/HA path. Partial apply failures attempt local
OFF after drain when the same generation still owns the lamp. Failed requests are
visible through command diagnostics rather than silently counted as successful
scene activation. Reapply the preset after fixing an unavailable companion.

Effects yield to confirmed-empty OFF and return only through the existing
occupancy/explicit-control permissions. Restart restores intent but grants no
illumination merely because the socket reconnects. Prelight preserves its static
lamp behavior; animation/masked lamps wait for confirmed entry so a ring-only
preset cannot preview with an unintended main light. Window policy yields while
an explicit Govee mode owns the strip, and resumes with ordinary static control.

## H600D static color after an app effect

The H600D can keep displaying its Govee cloud scene while Matter reports the
requested white temperature. For a target advertising `staticColor:true`, an
ordinary permitted positive command therefore writes its normal HA baseline and
then sends the chosen white/RGB mode through the official API. This also handles
an effect remembered across OFF or a companion restart, without relying on an
in-memory record of the previous animation. Selecting a static preset explicitly
forces this reset even when Matter already reports all its requested values.
The API reset carries only color,
not power or brightness. Ordinary OFF stays local.

The reset is sent once per colour. Lugn remembers the white or RGB it last
delivered this way and leaves the reset out of a later command with the same
colour, for example every step of a dial turn, which otherwise each waited on
a cloud call in the lamp's queue. It is sent again after a colour change, an
effect, an external handoff, an explicit static scene or preset, a Lugn
restart, a failed reset, and a lamp report whose colour does not match the
delivered one. On the H60A6 it is also sent while either zone is not known to
be lit, since it restores both zones. A vendor scene started in the Govee app
that Matter does not show therefore survives brightness-only changes until the
next colour change or scene; such app effects are outside Lugn's handoff.

The engine publishes a session-only `goveeStaticControlId` for that operation.
It is not saved as scene intent. Manual takeover, a new target generation, OFF,
confirmed exit and disposal revoke it; the same per-target cancel/drain barrier
prevents queued old resets following a newer command. Prelight keeps its existing
local path. Clearing the H600D vendor mode requires the matching companion and
an available Govee API; Matter state alone is not proof that an app scene stopped.

## IPC contract

HTTP over the protected Unix socket, with no network listener:

- `GET /capabilities` → `{targets: Record<target,{effects:string[],zones:boolean,colorTemperature?:{min,max}}>}`.
- `POST /apply` ← `{requestId,target,controlId,effect?,zones?,zoneOrder?,modeOnly?:true}` → matching IDs and `status:"sent"`, plus truthful delivery metadata. Mode-only requires an effect and never grants activation. `zoneOrder` (`disable-first` for OFF before ON, `disable-only` for OFF toggles only, `enable-only` for ON toggles only, currently unused by Lugn) requires `zones`.
- `POST /cancel` ← `{target,controlId?}` → `{status:"drained"}`.

Capabilities can include optional `staticColor:true`. A color reset uses
`POST /apply` with `{requestId,target,controlId,staticColor:{colorTemperature:4000}}`
or `staticColor:{rgb:[r,g,b]}`. The reset cannot contain both color modes, a scene,
power or brightness. It can contain a zone mask, which follows the color. Its control ID must match the live static grant,
with no Govee effect or external lease and powered desired intent. Delivery
reports `staticColor:"cloud_accepted"`, not optical confirmation.

The server verifies the live optional engine ID, no external lease and powered
intent before each device write. Cancellation covers engine and legacy device
writes, excluding legacy HA lease-acquisition HTTP, which could otherwise wait
on itself. A client-side stale guard explicitly requests cancel/drain; closing a
socket alone does not retract an accepted cloud command.

This worktree does not select a production release or modify protected live
configuration. Integrate the matching companion gateway before a coordinated
cutover. Software tests, transport delivery and user-observed hardware behavior
must be reported separately.

## Validation of the preset implementation

The implementation passes `npm run check`: formatting, ESLint, TypeScript,
119 suites / 1,905 tests and both systemd installer fixtures. `npm run build`
passes. Focused tests cover the actual engine → Unix-socket client → gateway
path with fake device writes, rapid effect/white/effect transitions, cancellation
and OFF, missing-companion recovery, persistence and editor behavior. No live
lamp operation or new visual hardware qualification was performed in this
worktree. Production release selection and protected configuration are unchanged.

Authenticated ownership reads can use `/state?lightingOnly=1`, or
`/state?lightingOnly=1&lightingTarget=lighting.govee_ceiling`. The latter returns
only `{lighting:{devices:{[target]:device}}}`; unknown targets return 404 and
malformed/duplicate targets return 400. Ordinary `/state` remains unchanged.

## Outward-facing animation while the room is empty

The configured `windowLighting.target` follows the same window policy in static,
app-effect and rotation presets. Its color/effect comes from the preset; power
and brightness follow the configured presence mode, sun elevation and window
brightness. `always` permits it while away, `home` requires home/unknown home
presence, and `room` still requires confirmed room occupancy. Explicit Allt av,
sleep, manual OFF/zero brightness and external selector ownership keep their
existing priority.

A permitted outward-facing effect keeps its generation and rotation timer on
room exit. Other room fixtures are switched OFF normally. Daylight or loss of
home permission revokes pending steps before OFF; dusk/new permission can resume
the saved mode at its first effect. The window mode survives room continuity
expiry, and restart restores it only after the window policy permits ON.
Other fixtures still wait for ordinary entry permission.

A [seasonal window loop](LIGHTING.md#season-christmas-loop-and-decorations)
replaces the preset's window mode during its dates. Unlike an ordinary preset, a
failed seasonal effect does not switch the lamp off; the engine requests it
again.
