# lamp15 native firmware 1.3.0: control protocol

Two UDP ports and a small HTTP API. Nothing is authenticated: anyone on the LAN can
drive the lamp, as with the stock LAN protocol.

| Port            | Use                                                                                                                              |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| UDP 21324       | Realtime pixels: whole DRGB or DRGB16 frames                                                                                     |
| UDP 21325       | Compact binary control (front white, rear solid colour, profile, status)                                                         |
| TCP 80          | HTTP status, diagnostics, control, calibration, confirm/revert/reboot                                                            |
| UDP 18090 (out) | Optional beacon to `LAMP_BEACON_HOST` (`main/local_config.h`, off by default): `LAMP15 fw=1.3.0 ip=… up=… confirmed=…` every 5 s |

**The firmware is stateless across reboots.** NVS is never touched, so every runtime
setting in this document (profile, calibration, power budget, pulse limits …) is held in
RAM and returns to its default after a reset. The PC client pushes its settings after
every boot (watch `uptime_s` or the beacon to notice a reboot).

## Rear priority

1. A live realtime stream (port 21324) wins. It stays live until its timeout expires.
2. Then the solid rear colour (port 21325 or `POST /back`), with its own fades.

When a stream times out the rear cross-fades in 300 ms from the last stream frame to the
solid colour (black if none was set). Solid commands received while a stream is live
are applied in the background and show when the stream ends.

### Stream source arbitration (0.3.2)

Several senders may use port 21324 (e.g. the PC's screen ambilight and the home server's
music animation). The live stream belongs to one sender, its **owner**:

- No live stream: the first valid frame from any sender starts one; that sender owns it.
- While the stream is live only the owner's frames are taken. Frames from other senders
  are dropped before they touch the stream buffer and counted in `/diag`
  `udp.ignored_source`.
- The **preferred source** (`POST /back?prefer=<ip>`; boot default `LAMP_PREFER_IP` from
  the optional `main/local_config.h`, otherwise none; `prefer=0.0.0.0` disables it) always takes over a stream owned by another sender, at
  once, without a fade (`udp.preempts`). While it is live, nobody else gets in.
- The owner is released when its stream ends: its timeout passes (the PC client sends a
  frame at least every ~0.4 s with timeout 2 s, so a still picture keeps it) or
  `POST /back?off=1&end=1`. A stream past its timeout no longer holds the source even
  before the lamp loop has ended it. The next sender then starts a new stream with the
  usual rules: e.g. the server's music stream resumes 2 s after the PC stops (the rear
  starts the 300 ms fallback fade at the timeout and the server's next frame replaces it).
- Datagrams that are not frames (see below) stay `udp.foreign`, never `ignored_source`. Port 21325 commands
  (solid colour, front, profile, status) are accepted from anyone, as before; solid colours
  apply under the stream.
- `/info` `back.src` (owner of the live stream, `0.0.0.0` when none) and `back.prefer`.
  Like all settings the preferred source is RAM only (default after boot).

## UDP 21324: realtime pixels

| Byte | DRGB (proto 2)                  | DRGB16 (proto 0x20, new)                                          |
| ---- | ------------------------------- | ----------------------------------------------------------------- |
| 0    | `2`                             | `0x20`                                                            |
| 1    | timeout in seconds, `1` to `10` | same                                                              |
| 2..  | R, G, B (8 bit) for LED 0, 1, … | R16, G16, B16 **little-endian** for LED 0, 1, … (6 bytes per LED) |

**A datagram lights the LEDs only if it is a whole frame (1.0.1):** exactly all 40 LEDs
(DRGB 122 bytes, DRGB16 242 bytes) and a timeout of 1 to 10 seconds, so the light always
ends by itself. Partial frames, DNRGB, WARLS and endless timeouts are no longer accepted.

Port 21324 is WLED's, and other devices on a LAN broadcast their own protocols on it.
Up to 1.0.0 such a datagram whose first byte happened to be a protocol number lit the
rear with its bytes as colours, also with the rear switched off. One protocol seen doing
this (`GS` at offset 2, its payload length at offset 4) is refused even at a frame size.
Rejected datagrams are counted in `/diag` (`udp.foreign`, `udp.bad_wled_short`).

Packets queued while a frame is on the wire are applied in order and only the newest
frame is shown.

### What happens to the values

Every rear frame goes through one pipeline in a 16-bit domain that is **linear in the
WS2812 wire value** (65535 = wire 255):

1. **Source mapping.**
   - DRGB and the solid colour: exactly as in 0.1.x/0.2.0, each 8-bit value
     passes the gamma 2.2 LUT capped at 230/255 (or, with `POST /back?gamma=0`, the linear
     ×230/255 map) and becomes `wire × 257`.
   - **DRGB16: no gamma, no LUT.** The value is linear light, 65535 = full wire value 255.
     The client has already done gamma, white balance and gamut mapping.
2. **Smoothing** (optional, profile setting): per LED and channel an exponential approach
   to the latest frame with separate rise/fall time constants, advanced on the render tick
   (100-400 Hz) between received frames.
3. **Global cap** `max_pm` (‰ of wire 255, default 1000 = no cap).
4. **Power limiter**: the frame's estimated current is
   `Σ(wire/255) × ma_per_ch`; above `budget_ma` the whole frame is scaled down (colours
   and ratios kept). See "Rear power budget".
5. **Quantisation to 8 bits**: rounding, or (profile setting) temporal error-diffusion
   dithering per LED channel: a value of 0.4 wire steps shows as 1 in 2 of every 5 frames.
   Dithered frames are rendered on the render tick (default 250 Hz), independent of the UDP
   rate; LEDs start with different phases so a uniform dim colour does not pulse as a whole.
   0.3.1: only the **fraction** of a value is dithered, and only below wire `dither_max`
   (default 64; above it a 1/255 step is invisible and plain rounding keeps the frame
   static). A fraction below `dither_floor`/256 (or above 1 − `dither_floor`/256) is
   rounded instead, so no channel ever toggles slower than `tick_hz × dither_floor / 256`
   (62 Hz with the defaults 250 Hz, 64). 0.3.0 applied the floor only to values below one
   step, so e.g. 1.03 steps blinked 1 → 2 at ~8 Hz: a likely source of visible blinking.
6. **Send only changes** (0.3.1): a rendered frame whose wire bytes equal what the LEDs
   already hold is not sent (counted as `render.skipped` in `/diag`), except a refresh at
   least every 100 ms. Every transfer risks a torn frame, so fewer transfers means fewer
   re-sends.

Legacy 8-bit input carries no fraction, so with smoothing off it produces exactly the
0.2.0 wire values (only the power limiter can now scale a very bright frame, see below).
The fallback cross-fade (stream → solid) now runs in the wire-linear domain.

### Resolution (what the rear can do)

|                           | perf (no dither)    | quality (dither, floor 64/256, max 64, 250 Hz)                                 |
| ------------------------- | ------------------- | ------------------------------------------------------------------------------ |
| Smallest non-zero average | 1 wire step (1/255) | 1/4 wire step, shown as 1 step in 4 frames (62 Hz pattern)                     |
| Step size below wire 64   | 1/255               | 1/256 of a wire step, except fractions within 1/4 of a whole step, which round |
| Step size from wire 64    | 1/255               | 1/255 (rounded, static)                                                        |

`dither_floor` (0-128) trades resolution near whole steps against blinking: 32 → 31 Hz
patterns (0.3.0 default, can be visible), 64 → 62 Hz, 128 → only half steps at 125 Hz.
Offline: dither average within 0.002 wire steps where it dithers, and the longest run of
equal outputs on a dithering channel is 3 ticks (62 Hz).

### Rear power budget

- WS2812 current per channel at wire 255 is 12-20 mA depending on the part generation
  (not measured on this bar). Worst case 40 LEDs × 3 × 20 mA = **2.4 A** at full white
  (+ ~1 mA quiescent per LED), on a 5 V USB supply that also feeds the ESP8266
  (~70 mA average, a few hundred mA in Wi-Fi TX peaks) and the front white (not modelled).
  0.2.0's per-value 230/255 cap still allowed 2.16 A in that worst case.
- A USB 2.0 port gives 0.5 A, USB 3 0.9 A, USB-C 1.5/3 A, a typical 5 V/2 A adapter 2 A.
- Default model: `ma_per_ch` = 16 mA, `budget_ma` = 1600 mA. Full white (from DRGB16 or a
  legacy 230 white) is limited to 212/255 (83 %); saturated colours are untouched
  (full red = 640 mA). `GET /info` shows `est_ma`, `est_ma_peak`, `limit_pm`, `limited`.
- Calibrate with a USB power meter: show full white, adjust `ma_per_ch` until `est_ma`
  matches the meter minus the idle current, then set `budget_ma` to what the supply can
  hold. Raise it only after measuring.

## UDP 21325: binary control

All multi-byte fields are **little-endian**. Every packet starts with a 4-byte header:

| Byte | Field                                                                                     |
| ---- | ----------------------------------------------------------------------------------------- |
| 0    | magic `0x4C` (`'L'`)                                                                      |
| 1    | version `1`                                                                               |
| 2    | command                                                                                   |
| 3    | seq: `0` = no reply; anything else gets a status reply (acts as an ack) with the same seq |

Extra trailing bytes are ignored, so later versions can append fields.

### 0x01 SET_FRONT (11 bytes)

| Byte | Field                                                                         |
| ---- | ----------------------------------------------------------------------------- |
| 4    | flags: bit0 `on`, bit1 `bright` field valid, bit2 `ct` field valid            |
| 5-6  | brightness, permille 0-1000 (0 = off)                                         |
| 7-8  | colour temperature, kelvin, clamped to `warm_k`..`cold_k` (default 2700-6500) |
| 9-10 | transition, ms (0 = immediate)                                                |

`on` is always applied. Without bit1 the last brightness is kept (default 500 ‰), so
`on=1` alone switches on at the previous level. Fades run in the perceptual (permille)
scale and in mired for colour temperature, along the fade curve (see "Fades").

### 0x02 SET_REAR_SOLID (9 bytes)

| Byte    | Field          |
| ------- | -------------- |
| 4, 5, 6 | R, G, B        |
| 7-8     | transition, ms |

### 0x03 REAR_OFF (7 bytes)

| Byte | Field                                                                    |
| ---- | ------------------------------------------------------------------------ |
| 4    | flags: bit0 also end a live stream now (cross-fades over the transition) |
| 5-6  | transition, ms                                                           |

Without bit0 a live stream keeps priority; only the solid colour goes to black.

### 0x04 STATUS (4 bytes)

Always answered.

### 0x05 SET_PROFILE (5 bytes, new)

| Byte | Field                                               |
| ---- | --------------------------------------------------- |
| 4    | `0` = perf, `1` = quality (anything else: result 4) |

Same meaning as `POST /profile?name=…`: loads that profile's defaults (dropping earlier
overrides) and switches detailed diagnostics off.

### 0x84 status reply (36 bytes, sent to the sender's address and port)

| Byte  | Field                                                                                                                                                     |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0-3   | `'L'`, `1`, `0x84`, seq of the request                                                                                                                    |
| 4     | result: 0 ok, 1 too short, 2 unknown command, 3 unsupported version, 4 bad value                                                                          |
| 5     | flags: bit0 front on, bit1 front PWM lit, bit2 stream live, bit3 rear lit, bit4 power rail on, bit5 confirmed, bit6 rescue AP active                      |
| 6-7   | front target brightness ‰ (0 when off)                                                                                                                    |
| 8-9   | front current brightness ‰ (mid-fade value)                                                                                                               |
| 10-11 | front target CT, K                                                                                                                                        |
| 12-13 | front current CT, K                                                                                                                                       |
| 14-16 | rear solid target R, G, B                                                                                                                                 |
| 17-19 | rear solid current R, G, B                                                                                                                                |
| 20-23 | uptime, s (u32)                                                                                                                                           |
| 24    | RSSI, dBm (i8, 0 when not connected)                                                                                                                      |
| 25-27 | firmware major, minor, patch (same definition as the version string since 0.3.2; 0.3.1 wrongly reported 0.3.0 here)                                       |
| 28    | profile: bits0-6 `0` perf / `1` quality, bit7 = overridden after loading (new)                                                                            |
| 29    | flags2: bit0 raw PWM test active, bit1 front kick running, bit2 last rear frame power-limited, bit3 render tick running, bit4 live stream is DRGB16 (new) |

| 30 | reset reason (1.2.0): the SDK's `esp_reset_reason_t`: 0 unknown, 1 power on, 2 external, 3 software, 4 panic, 5 interrupt watchdog, 6 task watchdog, 7 other watchdog, 8 deep sleep, 9 brownout, 10 SDIO, 11 fast software reboot |
| 31-32 | board ADC (1.2.0): last TOUT reading 0..1023 (read every 2 s), 0xFFFF when none. See "Operating information" |
| 33-34 | free heap, bytes (1.2.0, capped at 65535) |
| 35 | wireless dial event counter (1.2.0, wraps at 256): a jump means a missed 0x85 |

0.2.0 replies were 28 bytes and 1.0 and 1.1 replies 30; clients that read the first 28 bytes
keep working.

### 0x85 dial event (8 bytes, lamp to status clients, 1.2.0)

`'L'`, `1`, `0x85`, seq, cmd, step, dial id, `0`. Sent from the lamp's own port to every
address and port that sent a STATUS request (0x04) in the last 30 s, twice, 40 ms apart:
deduplicate on seq (the same counter as status byte 35). cmd: 1 press, 2 press and turn
right, 3 press and turn left, 4 turn right, 5 turn left, 6 long press. step (i8) is the
number of clicks, positive to the right and negative to the left: ±1 for a slow turn, up
to ±3 for a fast one. Ignore it for presses (it may read −1 there). See "Wireless dial".

### Examples (hex)

```
4C 01 01 00  07  F4 01  A0 0F  2C 01   front on, 500 ‰, 4000 K, 300 ms, no reply
4C 01 01 05  00  00 00  00 00  E8 03   front off, 1 s fade, reply seq 5
4C 01 02 00  FF 40 00  C8 00           rear solid (255,64,0), 200 ms
4C 01 03 00  01  F4 01                 rear off and end stream, 500 ms
4C 01 04 01                            status request, seq 1
4C 01 05 02  01                        profile quality, reply seq 2
20 02  FF FF 00 00 00 00  …            DRGB16 (port 21324): LED 0 full red, 2 s timeout
```

## Fades (1.3.0)

Every timed change eases in and out by default: front brightness, front colour
temperature, the rear solid colour (each channel) and the rear's cross-fade from a
stream back to the solid colour. Up to 1.2.x these were linear ramps, which start and
stop abruptly.

- **Curve.** A fade from rest follows smoothstep, 3s² − 2s³ with s = elapsed /
  transition: it leaves and arrives at rest, passes half way at half time and is at most
  1.5× as fast as a linear ramp. The output stage applies its gamma on top, as before.
- **`ms` = 0 is immediate**, with no added latency, as before.
- **A new command during a fade** starts from the value shown at that moment, so nothing
  jumps. If the light is already moving towards the new target it keeps its current speed
  (a cubic Hermite curve with that start slope, capped at 3× the average so it never
  passes the target and always ends at rest after the new transition); a reversal starts at
  rest. A stream of close commands (a slider, Lugn's stepped glides) therefore reads as one
  continuous movement instead of stopping at every step.
- **`fade=linear`** (`POST /profile?fade=linear`) restores the 1.2.x linear ramps,
  restarted from the current value on a new command; `fade=smooth` is the boot default.
  The setting is lamp-wide, applies to fades that start after it, is not part of a
  profile (loading one keeps it, and it does not mark the profile `custom`) and is
  reported as `fade` in `GET /profile` and in `/info` `profile{…}`. An unknown value
  answers 400 and changes nothing. The status reply is unchanged.
- The curve maths is in `main/ease.h`, tested on the host by `test/test_ease.c`.

## Profiles

| Setting                                           | perf (boot default)                     | quality                                                                                                                       |
| ------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `dither`                                          | 0                                       | 1                                                                                                                             |
| `dither_floor` / `dither_max`                     | 64 / 64                                 | 64 / 64                                                                                                                       |
| `rise_ms` / `fall_ms` (bar-side smoothing)        | 0 / 0 (off)                             | 15 / 30                                                                                                                       |
| `tick_hz` (render tick while smoothing/dithering) | 250 (timer stopped)                     | 250                                                                                                                           |
| detailed diagnostics                              | off                                     | off                                                                                                                           |
| UDP wake-up                                       | event driven (`select`), lowest latency | event driven while the output is settled; on the render tick (≤ 1 tick = 4 ms extra) while smoothing/dithering is in progress |

`POST /profile?name=quality&rise_ms=25` loads a profile, then applies overrides (marked
`custom`). Overrides without `name` change the current profile. The render tick is the
FRC1 hardware timer; it runs only while dithering or smoothing is configured. 0.3.1 arms
it as a **one-shot after each finished frame** (next tick = last wake + 1/`tick_hz`), so
the tick interrupt can no longer fire while a WS2812 frame is being clocked out (it
shares the level-1 interrupt dispatcher with the SPI chunk refill and could delay it).

### Torn frames in quality (0.3.0 live: 4 % vs 0.3 % in 0.2.0)

Live 0.3.0 quality at 42-60 fps: 2987 frames, 123 torn, 111 aborted, 123 re-sent,
`gap_worst` 32 µs vs `abort_gap_us` 30. Causes and 0.3.1 changes:

- **Timing relative to Wi-Fi.** 0.2.0 sent each frame right after a packet had been
  received (the RX interrupt work was just over); quality sends on a free-running tick, so
  frames overlap Wi-Fi RX/NMI activity at random. Per frame the risk is therefore higher,
  and there were ~4× more frames. 0.3.1 sends far fewer frames (dither only below wire 64,
  unchanged frames skipped).
- **Tick interrupt.** Now never armed while a frame is in flight (one-shot, see above).
- **Gaps just over the threshold.** The worst gap was 32 µs against a 30 µs abort
  threshold, so most aborts were gaps of 30-32 µs. An aborted frame is benign: chunks end
  on whole LEDs, so the LEDs show a mix of whole old and new pixels until the re-send
  ~1.5 ms later. What can blink is a gap longer than the LEDs' real latch time _without_
  an abort (a few `late_chunks` beyond the aborts): then later pixels' data lands on the
  first pixels for ~1.5 ms. Raising `abort_gap_us` only helps if the LEDs tolerate longer
  gaps (WS2812B-V5 needs ≥ 280 µs to latch, older parts 50 µs, some clones less): test
  live with `/diag?abort_gap_us=40` and `60` while watching for wrong-colour flashes.
- **Default tick kept at 250 Hz.** A lower tick slows every dither pattern (150 Hz with
  floor 64 → 37 Hz patterns, visible); the transfer count is reduced by the changes above
  instead.
- **Likely main cause of the blinking the user sees:** 0.3.0's slow dither patterns near
  whole steps (see "What happens to the values"), not the torn frames.

CPU estimate at 160 MHz (from the code, not measured; `/diag` `loop`/`render` measure it
live with diagnostics on):

|                                                                     | perf, 60 Hz stream                   | quality, 60 Hz stream, 250 Hz tick   |
| ------------------------------------------------------------------- | ------------------------------------ | ------------------------------------ |
| per frame: wake + recvfrom + parse                                  | ~40 µs × 60                          | ~35 µs × 250 (non-blocking polls)    |
| per frame: rear_render (cap, limiter, quantise; + smoothing/dither) | ~15 µs × 60                          | ~60 µs × 250                         |
| per frame: encode 40 LEDs + 6 SPI chunk ISRs                        | ~75 µs × 60                          | ~75 µs × frames that changed (≤ 250) |
| lamp task CPU                                                       | **≈ 1 %**                            | **≈ 4-5 %**                          |
| WS2812 line busy (1.15 ms + 0.32 ms latch per frame)                | 9 %                                  | 37 %                                 |
| front PWM NMI (SDK enters 8 µs before each edge)                    | ~1-2 % at 1 kHz, profile independent | same                                 |

The lamp task blocks (no CPU) while a frame is on the wire. A 60 Hz stream needs
16.7 ms per frame; quality uses ~1.5 ms of each 4 ms tick, so new client frames are
picked up within one tick and never queue behind the dither frames.

## HTTP (port 80)

| Method, path                                                                                                                                                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`, `GET /info`                                                                                                                                               | JSON: version, slots, Boot-Once, `confirmed` (otadata verified to point at this firmware), `confirm_after_s`, `confirm_rem_s` (-1 when confirmed or reverted), `confirm_attempts`, `confirm_err` (0 or the last write error), `reverted`, keepalive, dead-man and Wi-Fi-revert countdowns (-1 = off), IP/RSSI, rail (+settle/hold), `profile{…}`, `front{…}` (target, current, applied `cw_us`/`ww_us`/`period_us`, `period_nom_us`, `period_win_pm`, `d0_cw`, `d0_ww`, `floor_us`, `knee_lo_pm`, `knee_hi_pm`, `eff_ct` (effective CCT of the output after the low-end knee, 0 when dark or raw), kick settings, raw-test state, main calibration values), `back{…}` (mode, kind `drgb`/`drgb16`, colours, fps, `max_pm`, `budget_ma`, `ma_per_ch`, `est_ma`, `est_ma_peak`, `limit_pm`, `limited`), WS2812 counters |
| `GET /diag`                                                                                                                                                        | Detailed JSON, see "Diagnostics"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /diag?on=1\|0&reset=1&abort_gap_us=N`                                                                                                                        | Switch detailed timing on/off (default off), reset counters, set the chunk-gap abort threshold (5-250 µs, default 30)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /front?on=&bright=&pct=&ct=&ms=`                                                                                                                             | Front white: `bright` in ‰ (or `pct` 0-100), `ct` K, `ms` fade (unchanged from 0.2.0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /front?period_us=&period_win_pm=&d0_cw=&d0_ww=&floor_us=&knee_lo_pm=&knee_hi_pm=&split_on_us=&split_off_us=&kick_ms=&kick_us=&rail_settle_us=&rail_hold_ms=` | Front tuning (see "Front white"; `d0_*`, `floor_us`, `split_*` take decimals such as `41.5`); a request with only these does not change the light. 0.3.0's `min_pulse_us`/`min_hz` are accepted and ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /calib?cw_gain=&ww_gain=&cold_k=&warm_k=&lum_norm=&total_cap=&cw_cap=&ww_cap=&cct=&reset=1`                                                                  | Front colour calibration (see "Front calibration"); `GET /calib` returns all values plus the current cold share and PWM                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /profile?name=perf\|quality&dither=&dither_floor=&dither_max=&rise_ms=&fall_ms=&tick_hz=&fade=smooth\|linear`                                                | Profile and its overrides, and the lamp-wide fade curve (see "Fades"); `GET /profile` returns them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /pwmraw?cw_us=&ww_us=&period_us=` / `POST /pwmraw?off=1`                                                                                                     | **TEST ENDPOINT**, raw front PWM (see "Raw PWM test")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /back?r=&g=&b=&ms=`                                                                                                                                          | Rear solid colour with fade                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /back?off=1&ms=&end=1`                                                                                                                                       | Rear solid off; `end=1` also ends a live stream                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /back?gamma=0\|1`                                                                                                                                            | Legacy LUT gamma on/off                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /back?max_pm=&budget_ma=&ma_per_ch=`                                                                                                                         | Rear global cap and power limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /back?prefer=<ip>`                                                                                                                                           | Preferred stream source (boot default `LAMP_PREFER_IP`, `0.0.0.0` = none); malformed → `ok:false`. See "Stream source arbitration"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /keepalive[?wifi_revert_s=N]`                                                                                                                                | Before the confirmation only: stop the 10-min dead-man; optionally set the Wi-Fi-down revert time (30-3600 s, default 180)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /confirm`                                                                                                                                                    | Confirm now instead of after 30 healthy seconds (see "Safety behaviour"); 500 with the error if the otadata write fails                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /revert`                                                                                                                                                     | Point boot at the stock slot and reboot; no automatic confirm happens before the reboot (stock stays)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /reboot`                                                                                                                                                     | Plain restart. Confirmed: this firmware comes back (and confirms itself again after 30 s); not yet confirmed: stock comes up. The reply says which                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /partitions`, `/dump/partitions`, `/dump/otadata`                                                                                                             | Read-only flash inspection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GET /hw`, `POST /probe?do=…`                                                                                                                                      | Debug build only: the hardware probe, see "Hardware probe"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Out-of-range values are clamped (except `/pwmraw` and a malformed `cct` list, which
answer 400). There is no `/ota` endpoint: from this app the only other slot is the stock
image, which must stay intact for the rollback. Updates of this firmware go through the
vendor OTA path.

## Runtime parameters (RAM only, defaults after every boot)

| Parameter                     | Endpoint   | Default                 | Range                                               | Meaning                                                                                                                       |
| ----------------------------- | ---------- | ----------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `period_us`                   | /front     | 1000                    | 250-4000                                            | Nominal front PWM period (1 kHz)                                                                                              |
| `period_win_pm`               | /front     | 150                     | 0-300                                               | The period may move ± this ‰ per level for finer duty steps (a ± 8 µs nudge always remains)                                   |
| `d0_cw`, `d0_ww`              | /front     | 41.5, 45.5              | 0-200                                               | Duty threshold per channel, µs per 1000 µs period (scales with the period: 4.15 % / 4.55 %)                                   |
| `floor_us`                    | /front     | 1.0                     | 0.01-20                                             | At 1 ‰ the (warm) bank runs this far above its threshold, µs per 1000 µs                                                      |
| `knee_lo_pm`, `knee_hi_pm`    | /front     | 100, 250                | 0-1000, hi ≥ lo                                     | Warm only below `knee_lo_pm`; requested CCT from `knee_hi_pm`; smooth cross-fade between (lo = hi = 0: off)                   |
| `split_on_us`, `split_off_us` | /front     | 3.0, 2.0                | 0.01-50, off ≤ on                                   | A bank runs next to the other only with ≥ `split_on_us` above its threshold, and leaves below `split_off_us` (µs per 1000 µs) |
| `min_pulse_us`, `min_hz`      | /front     | —                       | —                                                   | 0.3.0 parameters, accepted and ignored                                                                                        |
| `kick_ms`                     | /front     | 0 (off)                 | 0-500                                               | Start-up kick length when the front goes from dark to a low level (rounded up to the 10 ms lamp tick)                         |
| `kick_us`                     | /front     | 150                     | 1-400                                               | On-time per 1 ms period during the kick (per lit channel)                                                                     |
| `rail_settle_us`              | /front     | 3000                    | 0-20000                                             | Busy wait after the LED rail (GPIO4) switches on, before any PWM pulse or WS2812 frame                                        |
| `rail_hold_ms`                | /front     | 1000                    | 0-600000                                            | Rail stays on this long after front and rear are both dark                                                                    |
| `total_cap`                   | /calib     | 850                     | 50-1000                                             | CW + WW duty sum cap, ‰ (0.1.x/0.2.0: 85 %)                                                                                   |
| `cw_cap`, `ww_cap`            | /calib     | 1000                    | 0-1000                                              | Per-channel duty cap, ‰                                                                                                       |
| `cw_gain`, `ww_gain`          | /calib     | 1000                    | 0-2000                                              | Drive per unit of light, ×1000 (0 = channel unused)                                                                           |
| `cold_k`, `warm_k`            | /calib     | 6500, 2700              | warm 1700-10000, cold 2000-20000, cold ≥ warm + 300 | White points of the two banks                                                                                                 |
| `lum_norm`                    | /calib     | 1                       | 0/1                                                 | 1: same luminance at every CCT for one ‰; 0: every CCT reaches the cap                                                        |
| `cct`                         | /calib     | off                     | 2-8 values, −150..150                               | CCT correction table, mired                                                                                                   |
| `max_pm`                      | /back      | 1000                    | 0-1000                                              | Rear global cap, ‰ of wire 255                                                                                                |
| `prefer`                      | /back      | `LAMP_PREFER_IP` (none) | IPv4, 0.0.0.0 = none                                | Stream source that always takes over port 21324                                                                               |
| `budget_ma`                   | /back      | 1600                    | 100-5000                                            | Rear current budget for the limiter                                                                                           |
| `ma_per_ch`                   | /back      | 16                      | 1-60                                                | Assumed current of one channel at wire 255                                                                                    |
| `dither`                      | /profile   | perf 0, quality 1       | 0/1                                                 | Temporal dithering                                                                                                            |
| `dither_floor`                | /profile   | 64                      | 0-128                                               | Fractions closer than this (1/256 step) to a whole step round instead of dithering                                            |
| `dither_max`                  | /profile   | 64                      | 0-255                                               | Dither only below this wire value                                                                                             |
| `rise_ms`, `fall_ms`          | /profile   | perf 0, quality 15 / 30 | 0-2000                                              | Bar-side smoothing time constants (0 = off)                                                                                   |
| `tick_hz`                     | /profile   | 250                     | 100-400                                             | Render tick while smoothing/dithering                                                                                         |
| `fade`                        | /profile   | `smooth`                | `smooth`, `linear`                                  | Curve of timed fades (see "Fades"); not reset by loading a profile                                                            |
| `abort_gap_us`                | /diag      | 30                      | 5-250                                               | WS2812 chunk gap above which a frame is cut and re-sent                                                                       |
| `wifi_revert_s`               | /keepalive | 180                     | 30-3600                                             | Unconfirmed: reboot to stock after this long without IP                                                                       |

## Front white

- GPIO12 = cold, GPIO5 = warm, GPIO4 = LED power rail (taken from the community ESPHome
  ports; check live: `ct=6500` lights only `cw_us`, `ct=2700` only `ww_us`).
- The SDK PWM runs on the Wi-Fi MAC timer (1 µs edges) inside the WDEV NMI.

### Brightness: duty thresholds (0.3.1)

Measured live on 0.3.0 with `/pwmraw` and a camera (per-cycle off baseline):

- It is a **duty threshold**, independent of frequency from 250 Hz to 4 kHz: periods of
  250, 500, 1000, 2000 and 4000 µs all start lighting at about 4.0-4.5 % duty, and 70 µs
  pulses at 2, 5, 10 and 20 ms periods give **no light**. 0.3.0's period stretching was
  therefore wrong: its 1 ‰ (70 µs every 5 ms) was dark.
- At 1000 µs: cold dark at ≤ 41 µs, lit on 3/3 cold starts from 42 µs; warm dark at
  ≤ 45 µs, weak at 46 µs, solid from 47 µs.
- Above the threshold light rises about linearly with (duty − threshold), e.g. cold
  45 µs → 3.0, 50 → 5.3, 55 → 7.3, 60 → 8.6, 70 → 10.7, 80 → 13.5 (camera units).
- The channels have independent thresholds (cw 25 + ww 25 µs gives nothing) and their
  light adds.

0.3.1 model:

- Fixed frequency, nominal `period_us` = 1000 µs.
- Each channel `ch` has a threshold `d0_ch` (duty; defaults 41.5 and 45.5 µs per 1000 µs)
  and gives light ∝ (duty − `d0_ch`) / `gain_ch`. A lit channel runs at
  `duty_ch = d0_ch + light_ch × gain_ch`; a channel without light runs at **0**.
- Permille curve, gamma on the **light**: `L = Lmin + (Lmax − Lmin) × x^2.2`,
  `x = (‰ − 1) / 999`. `Lmin` puts the dominant bank `floor_us` (1.0 µs) above its
  threshold at 1 ‰; `Lmax` is the largest light the caps allow (with `lum_norm`, the same
  at every CCT). Colour mix and luminance equalisation work on light, so total light is
  monotonic in ‰ at every CCT.
- **Low end (user decision): warm only.** Below `knee_lo_pm` (100 ‰) only the warm bank
  lights, whatever CCT is requested ("cosy"); from `knee_hi_pm` (250 ‰) the requested CCT;
  in between the cold share is scaled by a smoothstep from 0 to 1. Defaults: the cold bank
  joins at 208 ‰ (3000 K), 164 ‰ (4000 K), 155 ‰ (5000 K), 149 ‰ (6500 K); at 6500 K the
  warm bank leaves at 227 ‰.
- **Bank gating with hysteresis.** A bank runs next to the other only with at least
  `split_on_us` (3.0 µs) above its threshold and leaves below `split_off_us` (2.0 µs); the
  other bank then carries its light, so total light is unchanged when a bank joins or
  leaves. If the warm bank belongs to the requested mix at full light, it is held at
  `split_on_us` instead of leaving and re-joining in the knee (slightly warmer than
  requested until its own part is larger). Result: in a fade (off → level, level → off,
  level → level) each bank switches on and off at most once, and never close to its
  threshold.
- **Resolution.** The SDK edge is 1 µs, as much as the whole floor at 1 kHz. The period
  may move ± `period_win_pm` (15 %, 850-1150 µs) per level and the integer (period, cw, ww)
  is chosen so that total light is closest to the target (colour error as tie-break) and
  the SDK reproduces both on-times exactly. The threshold is a duty, so it scales with the
  period. Offline the total-light error is ≤ 0.14 µs-equivalent (typically < 0.03) and
  per-channel errors ≤ 0.6 µs in sum (near simple ratios like 1/2). The output is static
  PWM: no temporal dithering of the front. About 300 integer candidates per update
  (≲ 1 ms; only while the front fades).
- `/info` `front.eff_ct` shows the effective CCT (e.g. 2700 at the low end).
- A front update is only handed to the SDK two periods after the previous one (the SDK
  silently drops an update that arrives before the previous one was picked up). A
  deferred update is recomputed from the current fade position on the next 10 ms tick, so
  updates can be delayed one tick but never dropped or reordered, also right after the
  rail switches on (the rail's settle wait comes first, then the PWM update).

Defaults at 2700 K: 1 ‰ → 53/1140 µs (46.5 µs-equivalent = 1.0 above the threshold),
1000 ‰ → ~809 µs (light 763 µs-equivalent, the largest that keeps both thresholds plus
light within `total_cap` at mixed CCTs; `lum_norm`). At 4000 K 150 ‰ is warm only
(60/1033) and 300 ‰ uses both banks (65/68 at 939 µs).

### Start-up kick (optional, off by default)

When the front goes from dark to a level whose on-time is below `kick_us` per 1000 µs,
it first runs `kick_us` per 1000 µs period on the lit channel(s) for `kick_ms`, then the
target. For drivers that need a stronger first pulse train after being off (soft start,
output capacitor). The kick is a short visible flash; leave it off unless the live test
shows that dark → dim fails while dim → dimmer works.

### Power rail

On before any light, with `rail_settle_us` of settle time before the first PWM pulse or
WS2812 frame; off once the front PWM is 0 and the rear has been dark for `rail_hold_ms`
(both sides now; 0.2.0 dropped the rail 10 ms after the front went dark).

### Raw PWM test (`/pwmraw`) — test endpoint

`POST /pwmraw?cw_us=N&ww_us=N&period_us=P` drives the front PWM with exactly these values,
bypassing brightness, CCT, calibration, thresholds and kick (period 100-50000 µs, each
on-time ≤ period, sum ≤ `total_cap`). The rail is switched on. The answer includes
`sdk_cw_us`/`sdk_ww_us`, the on-times the SDK really produces (its float truncation loses
1 µs for some pairs). Raw mode **ends by itself 30 s after the last call** (repeat the call
to keep it) or with `POST /pwmraw?off=1`; normal front commands are stored meanwhile and
show when raw mode ends. `GET /info` shows `front.raw` and `front.raw_rem_s`.

### Front calibration (`/calib`)

- `cold_k`/`warm_k`: the measured white points of the two banks.
- Mixing: the cold bank's **luminance share** for a requested CCT is solved so that the
  CIE 1931 xy mix of the two Planckian white points has that CCT (McCamy, ±15 K over
  2200-6500 K), tabulated at 33 points when the white points change. 0.2.0's linear-in-mired
  mix was off by up to +230 K (e.g. 4600 K → 4817 K); the 0.3.0 mix is within 15 K of
  the target, assuming both banks sit on the Planckian locus.
- `cct`: optional correction for real banks: 2-8 mired offsets, evenly spaced in mired
  from `warm_k` (first) to `cold_k` (last), added to the request before mixing. Measure the
  CCT at a few settings and enter the needed offsets (positive = warmer). `cct=off` clears.
- `cw_gain`/`ww_gain`: drive per unit of light. If one bank is dimmer at equal duty,
  raise its gain (e.g. warm 20 % less efficient → `ww_gain=1250`). The real luminous
  efficacy ratio of the two banks is unknown; it is exactly this pair of factors.
- `lum_norm=1` (default): the same ‰ gives the same luminance at every CCT; full scale is
  `total_cap / max(gain)`, so with unequal gains the more efficient bank never reaches the
  cap. `lum_norm=0`: every CCT reaches the cap at 1000 ‰, luminance varies with CCT.
- With both gains 1.0 (default) the luminance per ‰ is the same as in 0.2.0 at the pure
  ends; mid CCTs now use the corrected mix.
- `cw_cap`/`ww_cap`/`total_cap`: duty caps (thresholds included); `Lmax` is chosen so no cap
  is exceeded, so the colour stays.
- `d0_cw`/`d0_ww` (in `/front`) belong to calibration too: they are the zero-light
  intercepts. If a bank lights a little below its `d0`, the mixed-CCT floor is brighter and
  colder than modelled; if it stays dark a little above, the low end loses that bank.

## Diagnostics (`GET /diag`)

- `ws`: frames, retransmits, torn/aborted/late chunks, hung transfers, busy drops,
  inter-chunk gaps (with diagnostics on).
- `udp`: `stream_rx`, `ctrl_rx`, `superseded` (frames replaced before being shown),
  `bad` = sum of `bad_wled_short` (port 21324, no pixel in range), `bad_ctrl_magic` (port 21325,
  < 4 bytes or not `'L'`), `bad_ctrl_parse` (bad version/length/command/value), and
  `bad_last` (source address, port, length, first 4 bytes of the last bad datagram).
  A valid DRGB/DRGB16 packet is never counted as bad.
- `udp.ignored_source` (frames from a non-owner while a stream was live) and
  `udp.preempts` (preferred source took over), see "Stream source arbitration".
- `udp.foreign` (0.3.1): datagrams on 21324 with a protocol byte this lamp does not speak,
  ignored silently and not counted as bad, with `foreign_last` (sender, length, first 4
  bytes). In the field these came from another device on the LAN (head `feff4753`).
- `udp.late` (gap > 50 ms between stream wake-ups while live), `gap_worst_us` and
  `gap_hist_ms` (20-50, 50-100, 100-250, 250-500, > 500 ms; diagnostics on). The Rust
  client does not resend an unchanged frame for 400 ms, so a still picture shows up as
  250-500 ms gaps: that is expected, not packet loss. 0.2.0 measured these gaps with
  `esp_timer_get_time()`, which is not tick-safe; a backwards step wrapped to ~4.29e9 µs
  and was counted as late.
- `loop` (max/avg/n, µs, diagnostics on): lamp-loop work time per iteration, now timed in
  CPU cycles. 0.2.0 used `esp_timer_get_time()` (`g_esp_os_us + ccount/…` read without
  masking the tick, plus a non-atomic 64-bit read): a tick between the loads moves the
  result ±10 ms, so a negative delta wrapped to ~4.29e9 µs and the average became
  6.5e6 µs. All lamp-task timing now uses a tick-safe monotonic clock.
- `render` (max/avg/n µs with diagnostics on, `total` renders, `skipped` renders not sent
  because the LEDs already show them, render tick state and count).
- `wifi`, `heap`, `stack_free` (bytes), `pwm_deferred`, `cmd_q_full`, `kicks`.

## Wireless dial (1.2.0)

The bar's wireless dial (the "puck") talks to a 2.4 GHz receiver on the board, and the
receiver sends each event as 4800 baud 8N1 serial to GPIO2; it is never written to. A
frame is 8 bytes, `5A <id> 02 <cmd> <step> 00 00 <sum>`, where `sum` is the low byte of
the sum of bytes 0..6; the receiver repeats an event three times with the same id
(captured on the bar with the probe build, 2026-12-08). The firmware decodes it in a GPIO
interrupt and a small task (`dial.c`, `dial_frame.h`, host tests in `test/test_dial.c`),
drops repeats (the same id within 5 s; 1.2.0 counted the first event after a longer
silence twice, fixed in 1.2.1) and sends each new event as 0x85 to the status clients.
Since 1.2.2 the interrupt wakes the task at once instead of at its next 10 ms tick, and
the frame's last byte is taken as soon as its stop bit has passed (a wait of at most
~2 ms), not on the next tick. Since 1.2.3 the dial task runs at priority 6 (above `httpd` at 5, below
`lamp_task` at 7), refreshes `mono_us()` and drains any newly arrived edges before the
idle check so preemption cannot push a completed byte to the next 10 ms tick, skips the
2 ms wait on repeat frames whose id already matches the last event, and defers the
2-second board ADC read while a frame or turn burst is active. The lamp does
nothing with the dial itself: the client (Lugn) decides what it controls. A line that
toggles more than 3000 times a second is not the receiver: the firmware stops listening
for 10 s.

## Operating information (1.2.0)

`GET /ops` is a small JSON page for a client that shows how the lamp is doing: `fw`,
`uptime_s`, `confirmed`, `reset` (`poweron`, `sw`, `panic`, `task_wdt`, `wdt`, …),
`rssi`, `free_heap`, `min_free_heap`, `wifi_reconnects`, `board_adc{raw, mean_x100}`,
`dial{events, seq, last, last_step, last_age_s, frames, repeats, bad_sum, bad_cmd,
framing_errors, drops, sent, peers, flood_pauses, decode_us_last, decode_us_max}` (the
`decode_us` pair, 1.2.2: microseconds from the end of an event's last frame byte to its
datagram), `rear{est_ma, est_ma_peak, limited}` and `ws{frames, torn, aborted, retx}`. The status reply carries the reset reason, the
board ADC, the free heap and the dial counter, so a client that polls the status needs no
HTTP.

**Board ADC.** Something on the board holds the TOUT pin at a steady ~0.12 V (raw ~115).
It does not move when the front or the rear (1.6 A) switch, so it is neither a current
sense nor a supply divider; it reads higher at faster sampling, so the source has a high
impedance. It is reported raw until it is known to be a temperature (an NTC would drift
slowly with heat) or a fixed board identification divider.

## Hardware probe (debug build only)

The debug build (`-DLAMP15_PROBE=1`, README "Debug build") reports `fw` as `1.2.0-probe` and
adds a search for what else is on the board. The normal image has none of it: `GET /hw`
answers 404 there. Everything below is RAM only, like the rest of the firmware.

**What it watches (passive, always on in the debug build).** Five seconds after boot, and
on `POST /probe?do=scan`, every free pin is read 16 times with its internal pull off and 16
times with it on. Pins 4, 5, 12 and 13 (light), 1 (our log output) and 6-11 (flash) are
never touched.

| GPIO | Notes                                                        |
| ---- | ------------------------------------------------------------ |
| 0    | Boot strap (must be high at reset)                           |
| 2    | Not probed since 1.2.0: the wireless dial (`dial.c`) owns it |
| 3    | UART0 RX: read and counted only, its function is left alone  |
| 14   | HSPI clock pad, unused by this firmware                      |
| 15   | Boot strap (must be low at reset; the board has a pull-down) |
| 16   | RTC GPIO: pull-down only, no interrupt, polled every 10 ms   |

Each pin gets a class: `high` or `low` (the same level with and without the pull: driven,
or pulled on the board), `floating` (follows the pull: nothing on it, or a high-impedance
input), `active` (it changed while being read). After the scan each pin stays an input
with its pull on, and an interrupt counts its edges (`edges`, `rate` per second,
`min_gap_us` = the shortest time between two edges, which is about one bit time on a
serial line). A pin with more than 2000 edges/s stops being watched (`watched:false`).

The edges of one pin can also be decoded as an 8N1 UART (`do=uart`, default off since 1.2.0;
1.1.0-probe decoded GPIO2, where it found the dial).
Bytes closer together than three byte times form a message; the last 8 are kept as hex.
In 1.1.0-probe, turning the dial filled `uart.recent`; that is how its protocol was found.

The ADC (TOUT pin, 0..1023 for 0..~1.0 V) is read once a second, and every 10 s an entry
`[raw, front permille, rear estimated mA]` goes into a 10-minute history. The stock
firmware has `over_tem_param` and `prod_info.rt_temp` settings, so an NTC thermistor on
TOUT is likely: a reading that drifts slowly as the front runs bright and recovers when it
is dark is a temperature; a reading that is 0 or jumps around without load is not
connected. No temperature is computed until the divider is known.

**`GET /hw`** (JSON):

| Field                                                                                                                    | Meaning                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `probe`, `uptime_s`                                                                                                      | Always 1; seconds since boot                                                                                                       |
| `chip{mac, reset, flash_id, sdk, free_heap}`                                                                             | Station MAC, last reset reason (`poweron`, `sw`, `panic`, `task_wdt`, …), JEDEC flash id                                           |
| `scan{count, age_s}`                                                                                                     | Scans done, seconds since the last (-1: none yet)                                                                                  |
| `adc{ok, raw, mv, min, max, mean_x100, var_x100, n, hist_every_s, hist}`                                                 | TOUT readings since boot (mean and variance ×100); `hist` oldest first                                                             |
| `pins[]{gpio, class, free_ones, pulled_ones, of, level, edges, rate, min_gap_us, last_age_ms, watched, may_drive, note}` | Per pin, see above; `free_ones`/`pulled_ones` = reads that were 1 out of `of`                                                      |
| `uart{gpio, baud, bytes, framing_errors, drops, messages, recent[]{age_ms, len, truncated, hex}}`                        | The soft UART decoder; `recent[0]` is the newest message                                                                           |
| `found[]`                                                                                                                | The gist: `uart-gpioN` (messages decoded), `adc` (TOUT reads above 10), `gpioN-signal` (edges seen), `gpioN-high`/`-low`/`-active` |

**`POST /probe?do=…`** (503 until the first scan has run):

| Request                             | Effect                                                                                                                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `do=scan`                           | Scan the pins again; answers like `GET /hw`                                                                                                                                                                                                                                         |
| `do=adc&n=256&us=500`               | A burst of `n` (≤ 1024) readings `us` (100-10000) apart, at most 2 s: `min`, `max`, `mean_x100`, `var_x100`, the first 32 values. A microphone shows a large variance with sound and a small one in silence                                                                         |
| `do=uart&gpio=2&baud=4800`          | Decode another pin or baud (300-57600); `gpio=-1` stops. Resets the messages                                                                                                                                                                                                        |
| `do=pulse&gpio=14&level=1&ms=500`   | **Drives a pin.** Only a `floating` pin with no edges (409 otherwise), 10-3000 ms; GPIO0/2 low and GPIO15 high at most 500 ms, because a reset at that moment would boot the ROM loader or SDIO mode. Watch for a light                                                             |
| `do=i2c&sda=14&scl=0[&driven_ok=1]` | **Drives pins.** A 10 kHz open-drain address scan (0x08-0x77) on two of GPIO0/2/14/15: refused on `low`/`active` pins or pins with edges; `high` pins (an external pull-up, or a driver) need `driven_ok=1`. Answers `bus` (`idle`/`stuck_low`) and the addresses that acknowledged |

## Safety behaviour

The vendor firmware stays untouched in the other OTA slot. Only `otadata` (which slot the
bootloader starts) is ever written.

- **Boot-Once.** The first statement of `app_main()` points otadata at the stock slot. Until
  this boot confirms, any reset, crash, watchdog or power cut starts stock next time.
- **Self-confirm (1.0.0).** After 30 s of healthy running (lamp task looping and HTTP server
  up; Wi-Fi is _not_ required, because after a power cut the router often comes back later
  than the lamp) the firmware points otadata back at itself and reads it back. Only a
  verified write counts as `confirmed` (`/info`, status flag bit5, beacon). A failed write
  is retried every 10 s and shown in `confirm_err`/`confirm_attempts`; if it never succeeds
  the unconfirmed safety nets below return the lamp to stock.
- **Every boot repeats this**, because nothing else is stored: Boot-Once flips to stock,
  30 s later the firmware confirms again (two small otadata writes per boot).
- **Escape hatch: cut the power within the first 30 s after power-on and the next boot is
  the stock firmware** (it stays there: stock never points otadata back). The same happens
  if this firmware crashes or hangs twice in a row within 30 s of booting, so a crash
  loop cannot keep the lamp away from stock.
- After the confirmation there is no dead-man and no Wi-Fi-down revert. A crash,
  watchdog reset, lamp-task stall restart (5 s) or `POST /reboot` starts this firmware
  again, which re-runs Boot-Once and confirms again after 30 s: no fall back to stock
  and no boot loop unless the fault repeats within the first 30 s.
- Unconfirmed (the boot never became healthy): reboot (= stock) after 10 min unless
  `/keepalive`, and after `wifi_revert_s` (default 180 s) without an IP.
- `POST /revert` points otadata at stock, blocks the automatic confirm, and reboots.
- Wi-Fi retries forever with backoff (immediately, then 1, 2, 4 … 30 s). A WPA2 rescue AP
  (`WIFI_AP_SSID`, 192.168.4.1) starts after 60 s without Wi-Fi once confirmed, **only
  if** `WIFI_AP_PASSWORD` has at least 8 characters; there is never an open AP.
- A supervisor restarts the chip if the lamp task loop stalls for 5 s; the SDK task
  watchdog stays on.
- Flash writes: only otadata, via `esp_ota_set_boot_partition` (Boot-Once, self-confirm,
  `/confirm`, `/revert`). No NVS, phy_init or vendor partitions are touched; all other
  settings live in RAM.
- Timers: front PWM = SDK PWM on the MAC TSF timer (NMI); rear render tick = FRC1
  (`hw_timer`, level-1 interrupt, only gives a semaphore), armed only while dithering or
  smoothing is configured.
