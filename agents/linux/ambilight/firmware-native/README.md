# Native firmware for the Yeelight Screen Light Bar Pro (lamp15)

Custom ESP8266_RTOS_SDK firmware for the Yeelight LED Screen Light Bar Pro
(`yeelink.light.lamp15`, YLTD003). It makes the bar a low-latency ambilight target:

- **Rear:** 40 individually addressed WS2812 LEDs. They take WLED realtime packets
  (whole DRGB frames) and a 16-bit linear variant (DRGB16) on UDP 21324, with optional
  dithering, smoothing and a power limiter.
- **Front:** the cold/warm white light, calibrated for colour temperature and for the dim
  end of the range.
- **Control:** a small HTTP API and a binary UDP protocol.
- **Wireless dial:** since 1.2.0 the dial's events go to the client (Lugn) as UDP
  datagrams, so it can control the whole room; the lamp does nothing with them itself.
- **Operating information:** reset reason, Wi-Fi, heap and the dial's counters in the
  status reply and on `GET /ops`.

[PROTOCOL.md](PROTOCOL.md) documents the protocols, parameters and diagnostics.

`test/run.sh` runs the host tests for the self-confirm, stream-source, frame and fade-curve
logic (needs only a C compiler).

## Hardware

| Pin    | Function                                    |
| ------ | ------------------------------------------- |
| GPIO4  | LED power rail enable (front and rear)      |
| GPIO12 | Front cold white PWM                        |
| GPIO5  | Front warm white PWM                        |
| GPIO13 | WS2812 data, 40 LEDs, driven by HSPI (MOSI) |

- **Chip:** ESP8266 with 2 MB flash. The partition table is the stock dual-OTA layout
  (`partitions_lamp15.csv`).
- **Pin maps:** taken from the community ESPHome ports by dckiller51 (YLTD001) and Zooblik
  (YLTD003), with K-4U's work on the bar's wireless remote.

## Safety design

- **Stock firmware is kept.** The vendor firmware stays untouched in the other OTA slot.
  The only flash this firmware ever writes is `otadata`, the record of which slot to
  boot. It never writes NVS, `phy_init` or vendor data, and all settings live in RAM.
- **Boot-Once on every boot.** The first statement points the next boot at the stock
  slot.
- **Self-confirm after 30 s.** After 30 s of healthy running, the firmware points the next
  boot back at itself and verifies the write. A crash during the first 30 s therefore
  lands in stock.
- **Escape hatch.** Switch the power off within 30 s of switching it on, and the bar
  starts the stock firmware from then on. Two crashes in a row within 30 s of boot do the
  same.
- **HTTP endpoints:**
  - `POST /revert` returns to stock for good.
  - `POST /confirm` confirms at once.
  - `POST /reboot` restarts, which shows that the confirmation persists.
- **No authentication.** The HTTP and UDP interfaces are unauthenticated, like the
  stock LAN protocol. Use the bar on a trusted network only.

## Build

You need ESP8266_RTOS_SDK v3.x (with `IDF_PATH` set) and the `xtensa-lx106-elf`
toolchain.

```sh
cp main/wifi_secrets.example.h main/wifi_secrets.h     # Wi-Fi credentials (git-ignored)
cp main/local_config.example.h main/local_config.h     # optional: beacon host, preferred source
idf.py build
python3 verify_bin.py build/lamp15-ambilight.bin lamp15-crc.bin
```

`sdkconfig.defaults` sets the flash mode, size and layout to match the stock bootloader.
It also turns off Wi-Fi NVS and `phy_init` writes. Keep those settings.

`verify_bin.py` checks the image before it goes anywhere near the device:

- header (DOUT, 2 MB), load address and entry point;
- that the RAM segments, including IRAM, stay within their limits;
- the checksum, SHA-256 and size.

It then appends the 4-byte trailer that the vendor OTA path expects.

### Debug build

`idf.py -DLAMP15_PROBE=1 build` (use a separate build directory, `-B build-probe`, so the
two images do not mix) adds the hardware probe: it looks for what else is on the board
(a sensor on the ADC pin, signals on the free
pins) and reports it on `GET /hw`. Its version reads `1.2.3-probe`. It is passive unless
asked: only `POST /probe?do=pulse` and `do=i2c` drive a pin, under the limits in
[PROTOCOL.md](PROTOCOL.md) "Hardware probe". The normal image does not contain it.

## Delivery over the vendor OTA path

The stock firmware accepts an OTA image from an HTTP URL. Triggering this needs the
bar's local miIO token. The method for Yeelight lamps is described in the public
[syssi/esphome-yeelight-ceiling-light](https://github.com/syssi/esphome-yeelight-ceiling-light)
project. Serve the packed image (the `verify_bin.py` output) and point the lamp at it.

The stock bootloader starts the new slot, and the firmware takes over from the next
boot. If anything goes wrong within the first 30 s, the bar comes back on stock.
Updating this firmware later goes the same way from stock, after a `POST /revert`.

## What does not work

- **Vendor app, cloud and Yeelight LAN protocol.** None of them are available while this
  firmware runs. Use `POST /revert` to get them back.
- **Saved settings.** Nothing persists across a reboot, so the client must push its
  settings after each boot.
