# Camera calibration rig

Two tools for calibrating the light bar against a camera that sees the screen and the wall behind it. The measurement sequence itself is not written yet.

## Test patterns

`screen.py` fills the screen with patterns it is told over stdin (commands are listed at the top of the file). It gives the screen back on any key or mouse button, on focus loss, when the controlling process goes away, after `--idle` seconds of silence and after `--max` seconds in total. It needs PyQt6.

```sh
python3 -m unittest test_screen    # offscreen, shows nothing
```

## Phone camera

`camera.py` receives an RTMP stream, for example from Blackmagic Camera (free, iOS and Android). Install [MediaMTX](https://github.com/bluenviron/mediamtx/releases) (check the release checksum) and a venv for decoding:

```sh
D=~/.local/share/lugn-ambilight/calibration
mkdir -p "$D/mediamtx"                          # unpack the mediamtx release here
python3 -m venv "$D/venv" && "$D/venv/bin/pip" install av pillow numpy
```

Then:

1. `python3 camera.py start` prints the address of a settings file. It listens only on this machine's Tailscale address; pass `--address` for another one.
2. On the phone, open that address, then open the downloaded XML with Blackmagic Camera.
3. In the app choose the `Lugn calibration` service under Settings > Live Stream, enter any stream key, and start streaming.
4. `python3 camera.py status`, then `"$D/venv/bin/python" camera.py snapshot picture.png`.

`python3 camera.py stop` removes the receiver. Anyone who can reach the listening address can send a stream, so keep it on a private network.

For measurements, lock exposure, ISO, shutter, white balance and focus in the camera app, record in Rec.709 (no HDR or log), turn stabilisation off and darken the room.
