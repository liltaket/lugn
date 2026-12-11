# LB100 native firmware 0.1.0: protocol

Two UDP ports and a small HTTP API. Nothing is authenticated: anyone on the LAN can
drive the lamp, as with lamp15. Use it on a trusted network only.

| Port            | Use                                                                                     |
| --------------- | --------------------------------------------------------------------------------------- |
| UDP 21324       | Realtime light: one-zone DRGB, DRGB16 or RGBCW16 frames                                 |
| UDP 21326       | Binary control with a status reply (the ack)                                            |
| TCP 80          | `GET /info`, `GET /log`, `GET/POST /calib`, `POST /ota`, `POST /reboot`, `POST /rejoin` |
| UDP 21327 (out) | Announce: the status frame (seq 0), broadcast every 30 s and right after joining Wi-Fi  |
| UDP 18090 (out) | Optional beacon to `LB_BEACON_HOST`: `LB100 fw=… up=… boot=… confirmed=…`               |

Control uses magic `'C'` on port 21326, so it can never be mistaken for lamp15 (`'L'` on 21325) in either direction: Lugn's lamp15 discovery broadcast is ignored here, and a
lamp15 never answers this lamp's status request.

**Runtime settings are RAM only**, as on lamp15: calibration, fade defaults and the
preferred stream source return to their defaults after a reboot. A change of `boot_id` in
the status reply means the lamp restarted; the client then pushes its settings again.
The rescue state (below) is the only thing this firmware writes to flash besides an update.

## Light model

- **Brightness** is a perceptual permille, 1..1000 (0 = off): gamma 2.2 on the light, not
  on the duty. Permille 1 is the dimmest stable glow: the dominant channel `floor` counts
  above its threshold.
- **White** is permille + colour temperature, mixed from CW and WW by CIE 1931 xy on the
  Planckian locus (same luminance at every CCT by default). A request outside
  `warm_k..cold_k` is clamped.
- **Colour** is a linear 16-bit RGB direction (its largest component is full) + permille.
- **Raw** is five linear 16-bit drives (65535 = the channel's full span above its threshold).
- **Fades** use the premium curve (`curve` 2, default): quintic smootherstep from rest. A
  new command mid-fade starts from the current value, velocity and acceleration, so the
  light neither jumps nor kinks, and never overshoots the new target. Curve 1 is the cubic
  smoothstep, 0 the old linear ramp. Brightness fades in permille, colour temperature in
  mired, colour per channel in gamma 2.2 space. A change between white, colour and raw,
  an effect starting or stopping, and the end of a stream cross-fade the output with the
  same curve. `transition = 0` is applied on the next render, without any added latency.

## UDP 21324: realtime

| Byte | DRGB (2)         | DRGB16 (0x20)            | RGBCW16 (0x21)                       |
| ---- | ---------------- | ------------------------ | ------------------------------------ |
| 0    | `2`              | `0x20`                   | `0x21`                               |
| 1    | timeout, 1..10 s | same                     | same                                 |
| 2..  | R, G, B (8 bit)  | R16, G16, B16 linear, LE | R16, G16, B16, CW16, WW16 linear, LE |
| size | 5, or 122        | 8, or 242                | 12                                   |

DRGB and DRGB16 also come with exactly 40 LEDs (`LB_STREAM_LEDS`, an LED-strip client such
as lugn-ambilight's `--target wled`): the strip is one zone, so the lamp shows their mean
in linear light. Only whole frames of exactly these sizes with a timeout of 1..10 s are
taken; the "GS" broadcaster lamp15 met on this port is refused at every size. DRGB passes gamma 2.2; the
16-bit forms are linear light. RGB gets the white balance (`wb_*`), everything the
`stream_max` cap.

- **Arbitration** is lamp15's (`stream_arb.h`, shared): the first sender owns a live
  stream, others are ignored (`/info` `stream.ignored_src`) until it times out, the
  preferred source (`POST /calib?prefer=a.b.c.d`) takes over at once (`stream.preempts`).
- **Fallback**: when the stream times out, the light cross-fades in 300 ms (premium curve)
  from the last frame to the lamp's own state. `OFF` with flag bit0 ends a stream at once,
  over its transition.
- **Smoothing**: `stream_tau` (ms, default 0 = off) is an exponential approach per channel
  on the render tick (250 Hz); with it a new stream also glides in from the light shown.
- lugn-ambilight drives it as it drives an LED strip: `--target wled --proto drgb16` with
  its default 40 LEDs (README "Ambilight"). The client sends unicast to the address it is
  given, so a stream meant for lamp15 never reaches this lamp.

## UDP 21326: control

Little-endian. Header: `'C'` (0x43), version `1`, command, seq. `seq = 0`: no reply;
anything else gets the status reply with the same seq (the ack). Trailing bytes are
ignored, so later versions can append fields. `transition` 0xFFFF = the configured
default (500 ms); `curve` 0xFF or absent = the configured default (2).

| Cmd  | Name     | Bytes after the header                                                                                            |
| ---- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| 0x01 | WHITE    | flags (bit0 on, bit1 bright valid, bit2 ct valid, bit7 keep effect), bright u16, ct u16, transition u16 [, curve] |
| 0x02 | COLOR    | flags (bit0 on, bit1 bright valid, bit7 keep effect), R16, G16, B16, bright u16, transition u16 [, curve]         |
| 0x03 | OFF      | flags (bit0 also end a live stream), transition u16 [, curve]                                                     |
| 0x04 | STATUS   | —                                                                                                                 |
| 0x05 | RAW      | flags (bit7 keep effect), 5 × drive u16 (R, G, B, CW, WW), transition u16 [, curve]                               |
| 0x06 | EFFECT   | id (0 none, 1 breathe, 2 candle, 3 hue loop), period ms u16, depth ‰ u16, transition u16 [, curve]                |
| 0x07 | FADE_CFG | default curve, default transition u16                                                                             |

- `on` without a valid brightness switches on at the last brightness (default 500 ‰);
  brightness 0 switches off. A black COLOR (0, 0, 0) is refused (result 4).
- WHITE, COLOR and RAW stop a running effect unless bit7 is set. Effects modulate the
  lamp's own state: breathe (brightness, `depth` of it, cosine over `period`), candle
  (smoothed random dips and a warmer tint), hue loop (replaces the colour, saturation =
  `depth`). They cost nothing while off.

### 0x84 status reply (58 bytes; 52 before 0.1.25)

| Byte  | Field                                                                                                                                             |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0-3   | `'C'`, 1, 0x84, seq of the request                                                                                                                |
| 4     | result: 0 ok, 1 too short, 2 unknown command, 3 version, 4 bad value                                                                              |
| 5     | flags: bit0 on, bit1 a channel is lit (PWM), bit2 stream live, bit3 fading, bit4 confirmed, bit5 safe mode, bit6 effect, bit7 golden image staged |
| 6     | base: 1 white, 2 colour, 3 raw                                                                                                                    |
| 7     | default curve                                                                                                                                     |
| 8-9   | target brightness ‰ (0 when off)                                                                                                                  |
| 10-11 | current brightness ‰ (mid-fade)                                                                                                                   |
| 12-13 | target CT, K                                                                                                                                      |
| 14-15 | current CT, K                                                                                                                                     |
| 16-21 | target colour R16, G16, B16                                                                                                                       |
| 22-31 | applied PWM duty per channel R, G, B, CW, WW (counts, what the hardware gets)                                                                     |
| 32-33 | PWM period, counts (13000 = 2 kHz)                                                                                                                |
| 34-37 | uptime, s                                                                                                                                         |
| 38-41 | boot id (random per boot)                                                                                                                         |
| 42-43 | command generation (low 16 bits of commands applied since boot)                                                                                   |
| 44    | RSSI, dBm (i8)                                                                                                                                    |
| 45-47 | firmware major, minor, patch                                                                                                                      |
| 48    | reset reason (0 power-on, 1 reboot, 2 watchdog, 5-10 crash, SDK `RESET_SOURCE_*`)                                                                 |
| 49    | realtime frames in the last second                                                                                                                |
| 50    | flags2: bit0 last frame limited by the total cap                                                                                                  |
| 51    | effect id                                                                                                                                         |
| 52-57 | station MAC (0.1.25+)                                                                                                                             |

Desired vs observed: bytes 8-21 are what was asked, 10-15 where the fade is now, 22-31
what the PWM really gets. A client that sees `boot_id` change, or `cmd_gen` not move after
a command it sent with seq 0, re-sends its state. Readers take 52 bytes or more and read
the MAC only when it is there; later fields will be appended the same way.

**Announce (0.1.25+).** The lamp sends that same frame with seq 0 and result 0, unasked,
to UDP 21327 at the limited broadcast (255.255.255.255) and its subnet broadcast: every
30 s, together with the gratuitous ARP, and right after it gets an IP. A client that
knows the MAC finds the lamp at any address from the sender, without a request, and so
also while the lamp has stopped receiving broadcasts (README, known issues).

### Examples (hex)

```
43 01 01 00  07  F4 01  A0 0F  2C 01            white on, 500 ‰, 4000 K, 300 ms, no reply
43 01 01 05  07  F4 01  A0 0F  2C 01  00        same, linear curve, reply seq 5
43 01 02 00  03  FF FF 00 40 00 00  E8 03  C8 00   colour (1, 0.25, 0) at 1000 ‰, 200 ms
43 01 03 00  01  F4 01                          off and end a stream, 500 ms
43 01 04 01                                     status, seq 1
43 01 06 00  01  D0 07  2C 01  F4 01            breathe, 2 s, 30 % deep, 500 ms in
20 02  FF FF 00 00 00 00                         DRGB16 (port 21324): full red, 2 s timeout
```

## HTTP

- `GET /info`: firmware, uptime, boot id, reset reason, RSSI, rescue state (`confirmed`,
  `safe`, `run_crc`, `golden_crc`, `unhealthy`, `trial_boots`), lamp (targets, current,
  `cmd_gen`), stream (owner, kind, fps, counters), PWM (period, duties, `limited`), `hw` (`temp_raw`, `temp_c10`, read counters, `key`/`ir` pin levels and edge counts; the over-temperature guard: `therm` 0 normal / 1 derated / 2 cut, `therm_pm` output scale, `temp_max_c10` since boot, `therm_trips`, `temp_invalid` rejected readings), `link`:
  gateway echo (`gw_sent`, `gw_replies`, `gw_ago_ms`), `rx_ago_ms` (since lwIP last counted
  a received packet), SDK Wi-Fi events since boot (`disc` disconnects, `bcn_lost` beacon
  losses, `conn`, `got_ip`, `fail`, `last_evt` the last event code), `rejoins` (station restarts by the broadcast watchdog or `POST /rejoin`), `garps` (gratuitous ARPs sent), `arp_rx` (ARP packets received), `kicks` (station
  restarts by the two-way check), `tdet_open` (the SDK's temperature compensation holds the
  ADC: stuck at 1 means it hangs), `boot_seq` and `ev_idx` (event log position),
  `lwip_mem` (lwIP's 16 KB heap, which holds every received frame: used, peak, failed
  allocations), `mac` (MAC registers: RX control, control 1, `dbg_phy`, `tx_bw`), `gtk`
  (the station's default group key: valid, installed-key mask, key index, hardware index,
  cipher, receive packet number low and high word), `mac_resets` and `mac_resets_own` (LMAC
  soft resets, and those within 8 s of our own station start), `mac_reset_ago_ms`,
  `rx_fifo_ovf`, `phy_err`, `phy_underrun` (the LMAC's own counters), `bc_rx` and
  `bc_ago_ms` (broadcast and multicast frames that reached lwIP, ms since the last one),
  `echo_rx` (our own broadcasts relayed back by the access point), `pn_fix`,
  `pn_fix_ago_ms` and `pn_bad` (group key replay counters put back, ms since the last one,
  its bad value as low and high word; README "Known issues").
- `POST /rejoin`: restart the Wi-Fi station (new association and DHCP; the light keeps
  running).
- `GET /log`: the event log (README "Event log"), oldest first, one record per line:
  `boot up_s cause reset rssi sta heap heap_min gw_ago rx_ago disc kicks arg`. `boot` is
  the boot's sequence number (`/info` `boot_seq`), `gw_ago` 65535 = no reply this boot.
  Causes: 1 boot (arg = boot flags), 2 update armed, 3 upload broke off (arg = KB), 4
  `/reboot`, 5 trial without IP, 6 no IP for 15 min, 7 gateway silent (arg = s), 8 nothing
  received (arg = s), 9 heap low (arg = bytes), 10 station restart (arg = s silent), 11
  gateway answers again (arg = s silent), 12 IP back (arg = s without), 13 over-temperature derate, 14 over-temperature cut, 15 cooled down (13 to 15: arg = chip degC × 10),
  16 station restarted for lost broadcast reception (arg = s without a broadcast), 17 a group
  key's replay counter put back (arg = bits 32 to 47 of the bad value; at most one record per
  10 min),
  18 station restarted for a weak link (arg = dB under this boot's best RSSI), 19 reboot for a
  link that stayed weak (same arg).
- `GET /calib`, `POST /calib?<key>=<value>&…`: the calibration (README "Calibration"):
  `period`, `d0_r|g|b|cw|ww`, `cap_*`, `total_cap`, `floor`, `split_on`, `split_off`,
  `gamma` (×100), `wb_r|g|b`, `lum_cw`, `lum_ww`, `cold_k`, `warm_k`, `lum_norm`,
  `knee_lo`, `knee_hi` (dim to warm), `blend`, `blend_k`, `blend_gain` (LuminBlend),
  `dither`, `dither_floor`, `dither_max`, `stream_max`, `stream_tau`, `prefer`.
- `POST /ota[?window_all=1]`, body = an RBL or a Tuya UG file, `Content-Length` required:
  checked (header CRC, `app`, AES+gzip, size, package CRC) while it is written to slot 0,
  header sector last, then the lamp reboots and the bootloader installs it. Errors answer
  400 with the reason and nothing is armed. `window_all=1` lets the image span both slots
  (a revert to OpenBeken, whose image is larger); the golden image is lost.
- `POST /reboot`.
