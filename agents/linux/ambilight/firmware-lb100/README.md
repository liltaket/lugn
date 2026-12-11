# LB100 native firmware

A small native firmware for the Cleverio LB100 RGBCW LED strip (Beken BK7231N), built on
the lamp15 monitor light bar firmware (`../firmware-native/`): the same realtime stream
arbitration, a binary control port with a status reply, lamp15's light model, and boot
safety rebuilt for a bootloader that has no A/B slots. It has no web UI, no cloud and no
Tuya stack. The wire protocol is in [PROTOCOL.md](PROTOCOL.md).

**Status (2026-12-08):** installed on the LB100 and running. Verified on the hardware: the
install from OpenBeken, Wi-Fi (DHCP), HTTP and the UDP status, trial and confirm,
promotion to golden, and a rescue (a test image that hangs before confirming: watchdog,
copy back, the bootloader reinstalls the golden image, no hand on the lamp). Light output:
the channel mapping, instant changes, fades, render timing (about 245 ticks/s, no gap over
10 ms), the strip's response to duty and the white calibration, measured with a webcam
("Strip response", "Calibration"), and the broadcast reception fix ("Known issues"). Not
yet: the escape hatch by power cuts, a revert to OpenBeken. Everything marked
_unverified_ still needs hardware.

## Hardware

| Item         | Value                                                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| SoC          | BK7231N (ARM968, 2 MB flash), OpenBeken 1.18.322 via tuya-cloudcutter                                                                     |
| Network      | DHCP (as under OpenBeken)                                                                                                                 |
| R, G, B      | P8 (PWM2), P24 (PWM4), P26 (PWM5)                                                                                                         |
| CW, WW       | P6 (PWM0), P7 (PWM1)                                                                                                                      |
| Inputs       | P14 button, P9 IR (likely unpopulated), P23 mic (likely unpopulated); see "Board inputs" below                                            |
| Flash backup | two identical reads of the whole 2 MB over OpenBeken's `/api/flash` (outside the repo), taken after cloudcutter: no stock firmware backup |

**Addressable?** No, as far as software can tell: the five LED pins are hardware PWM, the
live PWM test lit the whole strip per channel, and OpenBeken's template has no data-pin
role. The strip is one zone of 5 analog channels. A visual check settles it: an
addressable strip has a 3- or 4-pad connector with DIN/DO marks and an IC per segment;
this one should show 6 pads (12/24 V, R, G, B, CW, WW) and cut marks every few LEDs.

**Board inputs.** The Tuya config left in flash (a generic template: it also maps a 24-key
IR remote) names a button on P14 (active low), an IR receiver on P9 and a microphone on
P23 (SAR ADC channel 3). Measured with 0.1.14 to 0.1.17 on 2026-12-08:

- **P14 button**: works (falling edges on a press; needs debounce before it acts).
- **P9 IR**: no edges with a TV remote pointed at the controller: likely not populated.
- **P23 mic**: about 0 V with music playing nearby; values only right after boot, decaying
  like a floating pin: likely not populated. It is no longer sampled (a second SAR ADC user
  can also break the SDK's temperature compensation, see "Known issues").
- **Chip temperature**: the SDK's on-die sensor, read every 30 s; `/info` `hw.temp_c10` uses
  ESPHome's BK7231N fit, degC = 156 - 0.38 * raw (about 39 to 40 degC idle, light off).

**Over-temperature guard** (`core/thermal.h`, host-tested): a fire guard, not LED life
care, so its limits sit far above normal use. Two readings in a row at 100 degC or more cap
every channel at 30 %; at 110 degC or more every channel goes off; two readings under
85 degC restore the light. From 80 degC the sensor is read every 5 s. Readings outside
-40..150 degC count as sensor faults and never act. It scales the duties at the PWM
output, so streams and fades keep running underneath; each change is an event in `/log`
(causes 13 to 15). The die sits on the controller board next to the strip drivers, so it
follows their heat with some lag; the fit is ESPHome's and untested above about 40 degC.

## Layout

| Path                                              | Content                                                                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `core/fade.*`                                     | Premium fade: quintic retarget carrying value, velocity and acceleration           |
| `core/color.*`                                    | Colour pipeline: CIE xy white mixing, gamma on light, thresholds, caps, LuminBlend |
| `core/quant.*`                                    | Float counts to PWM duties with temporal dithering and a flicker floor             |
| `core/lamp.*`                                     | The lamp engine: bases, faders, cross-fades, stream arbitration, effects           |
| `core/proto.*`                                    | Control and realtime frame parsing, the 52-byte status reply                       |
| `core/rbl.*`, `core/flash_map.h`, `core/rescue.h` | Image checks, flash map and write guard, boot safety state machine                 |
| `core/evlog.h`                                    | Event log records (diagnostics: reboot causes, network recoveries)                 |
| `platform/bk7231n/`                               | `lb_main.c` (SDK glue: PWM, Wi-Fi, UDP, HTTP, OTA, supervisor), `build.sh`         |
| `test/`                                           | Host tests (`sh test/run.sh`)                                                      |

`core/` is plain C99 with no SDK dependency. It shares `stream_arb.h` and `stream_frame.h`
with lamp15 (`../firmware-native/main/`).

## Build

Toolchain (verified): the OpenBK7231N SDK at a246754 (Beken FreeRTOS v9, lwIP 2.1.3) with
its bundled `gcc-arm-none-eabi-4_9-2015q1` (an i386 binary: needs the 32-bit libc on a
64-bit host). The SDK scripts are bash, so `build.sh` puts a `sh -> bash` shim first in
`PATH`.

```sh
cp platform/bk7231n/local_config.example.h platform/bk7231n/local_config.h   # Wi-Fi, IP (git-ignored)
sh platform/bk7231n/build.sh /path/to/OpenBK7231N 0.1.0
```

`build.sh` copies `core/`, the platform files and the shared headers into
`<sdk>/apps/lb100/`, runs the SDK's `build_app.sh`, and refuses an RBL bigger than one
slot. Output in `<sdk>/apps/lb100/output/<ver>/`:

| File                  | Use                                                                       |
| --------------------- | ------------------------------------------------------------------------- |
| `lb100_<ver>.rbl`     | **The OTA image**: OpenBeken's `/api/ota`, and this firmware's `/ota`     |
| `lb100_UG_<ver>.bin`  | Same RBL with Tuya's 32-byte wrapper; this firmware's `/ota` takes it too |
| `lb100_QIO_<ver>.bin` | Whole flash image for a UART flasher only (includes a bootloader)         |
| `lb100_UA_<ver>.bin`  | App partition for a UART flasher                                          |

0.1.0: RBL 304,544 bytes of a 315,392-byte slot (96.6 %). The SDK links BLE (about 27 KB)
that the firmware never starts; turning `CFG_SUPPORT_BLE` off in a copy of the SDK is the
first lever if the image grows. The RBL's version field reads `-o` because the SDK's
packager gets an empty `-v`; the official OpenBeken 1.18.322 image has the same field and
installs fine. The firmware reports its version from `FW_VERSION`.

## Tests

```sh
sh test/run.sh                                    # all host tests
RBL_FILE=<sdk>/apps/lb100/output/0.1.0/lb100_0.1.0.rbl sh test/run.sh   # + parse a real image
```

| Test          | Covers                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------- |
| `test_fade`   | curves, `transition = 0`, retarget continuity of value and slope, no overshoot                                |
| `test_color`  | CIE mixing, constant luminance, gamma on light, floor, split hysteresis, caps, LuminBlend, knee               |
| `test_quant`  | dither mean = request, flicker floor, threshold never undercut, static above `dither_max`                     |
| `test_lamp`   | commands and results, fades, mid-fade retarget, cross-fades, stream arbitration and fallback, effects, status |
| `test_proto`  | every command length and range, frame sizes, GS bystander refused, status layout                              |
| `test_rbl`    | header CRC, algorithm, name, size, the flash write guard, a real image                                        |
| `test_rescue` | boot decisions and a multi-boot simulation with a model of the bootloader                                     |
| `test_evlog`  | event records: round trip, CRC, append position, the sector clear of both slots and the boot log              |

`test/host_stream_sink.c` is an end-to-end check of the realtime path on the host: it
receives on 127.0.0.1:21324 and runs the firmware's own frame filter and lamp engine,
against the real client with a test pattern (build line in the file). With
`--target wled --proto drgb16 --source pattern:red` it took 88 of 88 frames at 30 fps and
drove red only; `pattern:rgb_thirds` gave the mean of the three zones.

Mutation checks were run by hand (removing slope carry, the overshoot clamp, a cross-fade,
the stream fallback, arbitration, the dither floor, or moving gamma onto the duty): each
made a test fail.

## Flash layout and boot safety

Facts from the flash dump and the SDK source:

- The bootloader (0x0–0x11000) and the app partition (0x11000, encrypted with Beken's CRC
  blocks) are never written by this firmware.
- At boot the bootloader installs an RBL whose header sits at 0x12A000 (OpenBeken 1.18.322's
  OTA address on BK7231N; its SDK table says the same) and then **erases only that header
  sector**: in the dump 0x12A000 is blank and OpenBeken's old image body still fills
  0x12B000–0x1AC000. There is no second app slot and no rollback.
- OpenBeken's LittleFS (its config) is at 0x1C8000–0x1D0000; RF calibration and network
  parameters are at 0x1D0000 and 0x1D1000.

| Range              | Use                                                                          |
| ------------------ | ---------------------------------------------------------------------------- |
| 0x12A000–0x177000  | slot 0: install window (what the bootloader reads)                           |
| 0x177000–0x1C4000  | slot 1: golden image, the last of ours that confirmed itself                 |
| 0x1C4000           | event log (diagnostics only, `GET /log`; never read at boot)                 |
| 0x1C5000, 0x1C6000 | boot record log (2 sectors of 32-byte CRC'd records, newest valid wins)      |
| 0x1C7000           | copy of the installed image's header sector (the bootloader erases slot 0's) |
| 0x1C8000–          | **never written**: OpenBeken's LittleFS, RF and network parameters           |

Every flash write and erase goes through `fl_write_allowed()`, which only allows
0x12A000–0x1C8000 (host-tested at the edges).

**Updates** (`POST /ota`): the image is checked and written to slot 0 body first, header
sector last, so a cut connection or bad image never arms anything. The header sector also
goes to 0x1C7000. Then the lamp reboots, the bootloader installs it, and it boots as a
**trial**.

**Trial and confirm** (in place of lamp15's `confirm_sm.h`): a trial image confirms after
30 healthy seconds **with an IP address** (lamp task alive, HTTP up). On confirming it is
**promoted**: slot 0's body plus the saved header are copied to slot 1 and CRC-checked.
A trial that boots a second time without having confirmed failed: crash, watchdog,
no network for 180 s (it reboots itself), or a power cut on purpose. The firmware then
copies the golden image back to slot 0 (header last, verified) and reboots, and the
bootloader installs it (**rescue**). Without a golden image it starts in **safe mode**.

**Escape hatch** (as lamp15): if a new image misbehaves in any way the firmware cannot
see, cut the power twice within its first 30 seconds. The second boot rescues to golden.

**Safe mode**: a confirmed image that fails 3 boots in a row starts with Wi-Fi, HTTP and
OTA only (no lamp tasks), so a new image can always be sent; after 6 it is rescued, if the
golden image differs. Safe mode is shown in `/info` and status bit 5.

**Watchdog** 8 s, fed only while the lamp loop runs (or in safe mode), and inside the
rescue copy loop.

**Network recovery** (any state: trial, confirmed, safe mode). The station state is polled
(the SDK reports `GOT_IP` only for a DHCP lease). Without an IP the station is restarted
every 60 s; after 180 s a WPA2 **rescue access point** (`LB_AP_SSID`, 192.168.4.1, HTTP and
`/ota`) opens for 600 s, so a wrong or changed Wi-Fi password never strands the lamp (the
build refuses an `LB_AP_KEY` under 8 characters). A trial without an IP reboots after 180 s
only when a golden image exists to rescue to. A **two-way check** pings the gateway every
5 s (once it has answered): silent for 30 s, the station is restarted (new association and
DHCP; the light stays as it is); no IP again before the gateway has been silent for 90 s:
reboot. An IP after the restart proves both directions, and the check rearms with the
gateway's next reply. Last resorts, never during an update: no IP for 15 min, nothing
received for 120 s while "connected" (lwIP's IP and ARP counters; the gateway is pinged
after 20 s of silence), or free heap under 6 KB for 30 s: reboot. A failed upload
("receive failed") reboots at once; nothing is armed then. _The station restart is
unverified on hardware._

**Event log** (`GET /log`): the spare sector 0x1C4000 holds 32-byte CRC'd records (128,
then the sector is erased and starts over): one per boot (with the platform reset reason),
one before every reboot the firmware decides on (its cause), one per station restart, and
one when the gateway answers again after 20 s or more, or the IP comes back after 5 s or
more (at most every 5 min). Each record carries the boot's sequence number, uptime, RSSI,
the last SDK Wi-Fi event, heap, seconds since the gateway and since lwIP last answered or
received, the disconnect and restart counts. Reboots the firmware does not decide (the SDK
reboots after 4 Wi-Fi core messages time out, crashes, the hardware watchdog) leave no
cause record: the next boot record's reset reason tells them apart. The boot logic never
reads this sector, and a revert image (both slots) ends below it. The causes are in
`core/evlog.h`.

**Start order** (as OpenBeken): `user_main` decides rescue first, then waits for the SDK's
extended init (`extended_app_waiting_for_launch`) plus 1 s before it touches Wi-Fi or
sockets; earlier, role launch and lwIP are not up yet.

## Installing from OpenBeken

**The first install is the one unprotected step.** It replaces OpenBeken through
OpenBeken's own OTA, and there is no golden image of ours yet. A fault in the lamp code
lands in safe mode (Wi-Fi, HTTP, OTA only), from which OpenBeken can be sent back. A fault
in the boot, Wi-Fi or HTTP path itself leaves nothing to talk to, and only UART recovers
the lamp (the flash dump can be written back that way). So:

1. **Bench first.** Flash the same build to a spare BK7231N board (any cheap Tuya
   BK7231N bulb or plug, with UART wired) and check boot, Wi-Fi, PWM, `/ota`, a rescue
   (send a broken image, cut the power) and a revert to OpenBeken there.
2. **Check OpenBeken's OTA address on the lamp.** OpenBeken 1.18.322 BK7231N writes
   `/api/ota` raw (no image check) from 0x12A000, at most up to 0x1D0000. (The _ALT_
   BK7231N build briefly wrote 0x132000; the lamp runs the standard
   `OpenBK7231N_UG_1.18.322`, whose SDK table is 0x12A000.)
3. **Upload the `.rbl`** (not the UG `.bin`: OpenBeken writes it as is, so the wrapper
   would hide the header from the bootloader). 304,544 bytes ends at 0x174600, far from
   LittleFS at 0x1C8000:

   ```sh
   curl --data-binary @lb100_0.1.0.rbl http://192.0.2.137/api/ota
   ```

4. **Read it back before rebooting** with OpenBeken's flash read and compare it byte for
   byte; on a mismatch, upload again (nothing is installed until the reboot):

   ```sh
   curl -o readback.bin http://192.0.2.137/api/flash/12A000-4A5A0   # 0x4A5A0 = 304544
   cmp readback.bin lb100_0.1.0.rbl
   ```

5. Reboot (`curl -X POST http://192.0.2.137/api/reboot`). The bootloader installs it
   (about 15 s, the light is off), then `/info` on port 80 answers.

Steps 2–5 are one script outside the repo (`install_from_obk.sh`): it checks the version,
uploads, reads back, compares, checks LittleFS and only then reboots. 6. **Make it golden**: once `/info` shows `confirmed: 1` (30 s), send the **same** image
again through this firmware's own `/ota`. The first install has no saved header, so it
cannot be promoted; the second install can, and from then on every update is
protected:

```sh
curl -H 'Expect:' --limit-rate 30k --data-binary @lb100_0.1.0.rbl http://192.0.2.137/ota
```

Keep `--limit-rate` (see "Known issues").

**Reverting to OpenBeken**: `POST /ota?window_all=1` with OpenBeken's `.rbl` (525 KB, too
big for one slot): the window spans both slots and the golden image is lost. OpenBeken's
config in LittleFS is never written, so it comes back as it was.

Never use OpenBeken's `POST /api/flash/<addr>`: it writes anywhere from 0x12A000 to the end
of flash, including the RF calibration.

## Calibration

All settings live in RAM (`POST /calib?key=value`; see PROTOCOL.md for the keys) and the
client pushes them after a reboot. Measure with the RAW command (0x05) or `d0_*` = 0:

1. **Thresholds `d0_*`**: per channel, raise the duty count from 0 in a dark room until the
   strip just glows; `d0` is the last count that gives no light. A higher PWM frequency
   (`period`) raises the thresholds; 2 kHz (13000 counts) is the default.
2. **Floor**: the dimmest stable glow is `floor` counts above the dominant channel's
   threshold (default 13). Lower it until permille 1 flickers or vanishes, then go back up.
3. **White points**: set `cold_k`/`warm_k` to the measured CCT of CW and WW alone at full.
4. **Luminance**: `lum_cw`/`lum_ww` (×1000) so that 50 % CW + 50 % WW looks as bright as the
   mix suggests; with `lum_norm=1` the light keeps the same luminance at every CCT.
5. **White balance** `wb_r|g|b` (×1000): RGB full white next to a white of the same CCT.
6. **Caps**: `cap_*` per channel and `total_cap` (sum of all duties, in permille of one
   channel at full) to stay within the power supply and the strip's heat.
7. **PWM writes**: no visible effect of where in the period a duty write lands (writes at
   random points of the period looked the same as the tick-locked ones), and none from
   rewriting duties 100 to 250 times a second while the light stays put.

**Measured on this strip** (2026-12-08, webcam, white channels only; the light driven
through the realtime stream so the client's own state was left alone; the camera's tone
curve measured first and every colour reading taken at a matched pixel level, below
clipping):

- Each white channel lights from 2 counts of 13,000 at 2 kHz. Ten starts from dark at
  that level all lit, within ±2 % of each other, and the level reached from above matched
  the one reached from dark.
- At the very bottom the two channels together give more light than the sum of each
  alone, and a minor channel switched off by split gating moved the colour hard: with the
  defaults (`d0` 0, `floor` 13, `split_on`/`split_off` 20/10) 4000 K at low brightness
  came out as cold white alone and 3500 K at permille 30 as warm white alone.
- With `d0_cw=1`, `d0_ww=1`, `floor=3`, `split_on=0`, `split_off=0` the cold share of the
  light stayed within about 0.05 (about 10 mired) from permille 1 to 1000 at 3000, 4000 and
  5500 K, and permille 1 is about ten times darker than with the defaults. `d0` 2 made
  3000 K too cold at the bottom, `d0` 0 too warm.

The firmware defaults stay as they are (split gating also serves the RGB channels); the
client pushes these values after every boot (Lugn: `lb100.boot.calib`).

## Strip response

Measured 2026-12-08 with a webcam (exposure, gain and white balance locked, 10 ms exposure,
mean of the pixels the strip lights), cold white alone, duty swept up and down:

- **At 1 kHz the strip is not monotonic**: dips at 18 % and 47 % duty and jumps at 52 % and
  77-78 %; at 500 Hz they sit elsewhere (20-24 %, 88-89 %). Fades through them show small
  jerks, which is what the eye saw. **At 2 kHz** a 1 %-step sweep and a 0.4 %-step sweep
  up to 40 % show none, so 2 kHz is the default. 4 kHz is almost as clean (two tiny steps
  back).
- **A supply step with hysteresis, at every frequency**: rising through about 13.5 % of
  the _summed_ duty (about 9 % of full light) the light jumps about 50 %; falling, it stays
  high down to 6-9 %. With warm white held at 10 % the jump comes at 4.6 % cold white, so it
  follows the total load (the power supply or the board's supply, not a channel). Fades
  across that range rising show the jump. Firmware cannot remove it; another supply might.
- Light starts at once above zero duty (no dead zone a few hundred counts wide), but the
  low end is weak: under about 5 % duty the strip is hard to see in a lit room.
- Dithering stays on: without it a fade shows slower visible steps.
- What remains at 2 kHz is a fine, fast shimmer while a fade runs, not when the light is
  still.

The tools are outside the repo (`camlight.py`, `curve.py`: per-frame means only, no images
kept).

## Bit depth and dithering

The PWM timer runs at 26 MHz, so a 2 kHz period has 13,000 counts (13.7 bits) per channel.
Requests are 16-bit (brightness in permille plus 16-bit colour, raw and stream values), and
the pipeline computes fractional counts in float. Above the threshold one count is a tiny
step; near the threshold it is not, so the fraction is dithered across render ticks
(250 Hz) within `dither_max` counts above the threshold. A fraction closer than
`dither_floor`/256 to a whole count rounds instead, so no channel toggles slower than
62 Hz (default 64/256), which keeps it below visible flicker. Above `dither_max` the duty
is static between changes.

## Ambilight

The strip is one zone, so the ambilight is a single-zone light. The existing client drives
it without changes, as an LED strip of 40 LEDs; the lamp shows the mean of the frame in
linear light (PROTOCOL.md "realtime"):

```sh
lugn-ambilight --ip 192.0.2.137 --target wled --proto drgb16 --hz 30
```

The lamp renders at 250 Hz, optionally smooths frames (`stream_tau`), arbitrates sources
like lamp15, and cross-fades back to its own state 300 ms after the stream times out.
_Unverified on hardware._ A client profile tuned for a single-zone wall light (no
per-LED geometry) is a follow-up.

## Known issues

- **Uploads at full speed** to this firmware's `/ota` (0.1.0 and 0.1.2, 300 KB in a few
  seconds) stalled and left the Wi-Fi receive path dead: no ARP answers, no access point,
  until a power cut. Nothing was armed (the error path never writes the header). Limited
  to 30 KB/s (`--limit-rate 30k`) every upload worked. 0.1.5 yields 10 ms between partial
  chunks as OpenBeken does and adds the receive watchdog above; 0.1.6 then took a full-speed
  upload. Once more (0.1.11 to 0.1.12, at 30 KB/s) the lamp went silent after an upload and
  came back by itself about five minutes later on the golden image, with no power cut.
  Then 2 of 3 uploads to 0.1.14 broke off ("receive failed": nothing arrived for 30 s) and
  each left the lamp deaf (no ping, no ARP) until a software reboot about 6 min later; and
  0.1.14 was once unreachable for a minute or two while idle, ARP failing, without a
  reboot. Which path rebooted it is not known (0.1.14 kept no log); about 5 min of silence
  matches an access point dropping a station it hears nothing from. From 0.1.30 the event
  log keeps the answer. 0.1.30 also erases the slot's body before the bulk of an upload
  (a sector erase masks every interrupt for about 20 ms; per sector mid-stream that was
  about 7 blackouts a second at 30 KB/s), and the render loop no longer asks the Wi-Fi core
  for the RSSI on every status reply (a cached value, refreshed every 5 s). Neither is
  verified on hardware yet.
- **Broadcast reception stopped** (found 2026-12-08 with 0.1.19 to 0.1.27; fixed in
  0.1.29): a while after joining, the lamp stopped receiving broadcast frames (UDP to the
  subnet broadcast, ARP requests, mDNS) while unicast kept working. Any host whose ARP entry
  for the lamp expired then asked by broadcast and lost it, and a Wi-Fi host that met the
  lamp after the loss could not reach it at all. A station restart cured it until the next
  time. 0.1.26 added counters (`bc_rx`, `mac_resets`, the group key's state in `/info`),
  which caught it on 0.1.27, four times in 12 minutes: the group key's receive replay
  counter jumped from the access point's real packet number (about 0x1c3xxxx) to a wrong
  one (0xfb0000001610, 0xffffffffd8b4), and from that second every broadcast from the
  access point was dropped as a replay. The Wi-Fi library (closed `librwnx`) accepts a
  protected frame only above the stored packet number and then stores the frame's, and
  now and then it reads that number from the wrong place in a frame: one wrong value,
  0xfb00005e5d12, holds the bytes `5e 00 00 fb` of the mDNS multicast address
  01:00:5e:00:00:fb. The jumps did not line up with the MAC's own resets. The firmware now
  checks the counters every 250 ms (`pn_guard`, `pn_fix` and `pn_bad` in `/info`, cause 17
  in `/log`): a value of 2^40 or more is put back to the last plausible one at once, and a
  step of more than 4096 is put back when the counter then stands still for a second.
  0.1.28 only caught steps above 2^24 and missed one of 46306, which left the lamp deaf
  for 60 s. On 0.1.29, in 20 minutes: 20 values put back, no station restart, and every
  5-second sample found the last broadcast less than 100 ms old. Earlier mitigations stay:
  a gratuitous ARP every 30 s (`garps`, since 0.1.24), the announce on UDP 21327 (since
  0.1.25: a client that knows the MAC, Lugn's `lb100.mac`, finds the lamp at any address
  without a broadcast), and, since 0.1.26, a watchdog that restarts the station when no
  broadcast arrived for 60 s while the gateway answers (cause 16; spaced 120 s, doubling
  to an hour). The rejoin 2 s after every flash write (0.1.22 to 0.1.25) is gone: it did
  not cure the loss and cost an outage each time.
- **Weak link after a reconnect** (2026-12-11, 0.1.29): after a 68 s Wi-Fi outage the lamp
  associated again at -62 to -75 dBm where it had held -38 to -48, and stayed there for ten
  hours. It still answered echoes and heard broadcasts, so the gateway, broadcast and
  receive watchdogs stayed quiet, but UDP control answered 0.4 to 0.7 s late and now and
  then, and HTTP did not accept connections; Lugn reported the strip as not answering.
  `POST /reboot` could not get through; a power cycle brought back -47 dBm. The cause of the
  poor association is not known (a farther access point in a mesh is the likely one). Since
  0.1.30 `core/linkwatch.h` follows a smoothed RSSI (about 40 s) against the best of the
  boot (reference after 2 min): 15 dB under for 3 min restarts the station (cause 18, the
  light untouched; a new association rescans), and if it is still that weak 8 min after the
  drop began and the lamp is an hour old, it reboots (cause 19). A lamp that boots into a
  weak spot has no better reference and never acts. Not yet seen in the field: the guard is
  covered by the host test only.
- **Slow `/info` answers**: on 0.1.29, 3 of about 240 `GET /info` requests in 20 minutes
  took longer than 2 s (the next one answered normally). Not investigated.
- **Uploads right after a promotion** (2026-12-08 soaks, 30 KB/s, same image re-uploaded
  20 s after it confirmed): the event log showed the gateway going silent about 2 s into
  the upload (during the body erase), the receive stalling for 30 s, a station restart
  (cause 10), then the upload's own reboot (cause 3); the lamp was back in about 35 s. With
  0.1.18 this hit 2 of 2 uploads on boots that had just promoted and 0 of 3 on boots that
  had not. 0.1.19 pauses 20 ms after every sector erase in bulk flash work (promotion,
  rescue copy, upload pre-erase): 1 of 4 promoted-boot uploads still broke off, the install
  onto a promoted 0.1.18 boot went through. The transmit path dying under masked-interrupt
  flash work is the working theory, not proven. An installer should retry a broken-off
  upload once.
- **Promotion stalls rendering**: copying the confirmed image to the golden slot stops the
  render loop for about 1.9 s (code runs from flash). It happens once per install, about
  30 s after boot.

## Open items

- _Unverified on hardware_: the escape hatch, the revert to OpenBeken.
- Lamp state is RAM only, so a recovery reboot turns the light off until a client re-sends
  it (it sees `boot_id` change). Keeping it in no-init RAM across soft resets would hide
  that.
- `d0`, floor, white points and luminance are defaults until measured on the strip; a
  webcam with locked exposure can measure the thresholds and the luminance ratio.
- The premium fade (`core/fade.c`) is plain C with no SDK dependency, so lamp15 can use it
  as well (issue #297).
