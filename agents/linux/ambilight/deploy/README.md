# Installing lugn-ambilight as a user service

```sh
deploy/install.sh [--no-build] [--files-only] [--restart] [--port N] [--lamp IP]
                  [--audio-to HOST:PORT [--audio-sink NAME]]
```

Run it from anywhere as the desktop user (no sudo). It builds the release binary
(`cargo`, or `CARGO=/path/to/cargo`) and installs:

| Path                                                 | What                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `~/.local/bin/lugn-ambilight`                        | the client (replaced atomically; a running one keeps its copy)                                                      |
| `~/.local/bin/lugn-audio`                            | music measurements for Lugn ([README](../README.md#music-measurements-lugn-audio))                                  |
| `~/.config/systemd/user/lugn-audio.service`          | only with `--audio-to`: runs `lugn-audio --to HOST:PORT` (and `--sink NAME`), restarted on every install            |
| `~/.local/share/lugn-ambilight/`                     | the web UI: `lamp_ui.py`, `lampnet.py`, `follow.py`, `calib_patch.py`                                               |
| `~/.local/share/applications/lugn-ambilight.desktop` | lets exactly that binary read the screen through KWin (`X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2`) |
| `~/.config/systemd/user/lamp-ui.service`             | runs the web UI (`--lamp auto`, port 8099, 127.0.0.1); the client runs as its child and stops with it               |
| `~/.config/lugn-ambilight/`                          | created (0700) if missing; profile, settings of the UI and `follow.json` live here                                  |

Then it refreshes KDE's service cache (`kbuildsycoca6`), reloads systemd, enables the
unit and starts it if it is not running. A running service is left alone (it keeps the
old version) unless `--restart` is given. Running the script again is safe: every file
is rewritten in place.

- `--no-build`: install the binary already in `target/release`.
- `--files-only`: write the files only; no systemctl, no cache refresh.
- `--port N`: port of the web UI (still bound to 127.0.0.1).
- `--lamp IP`: an address to try first; the bar is still found by broadcast if it does
  not answer there.
- `--audio-to HOST:PORT`: also run `lugn-audio` as a user service, sending to Lugn's
  `musicReactive.port` (21330). It records the output's sound only while something
  plays to it and sends numbers only. `--audio-sink NAME` picks the output
  (`pactl list sinks short`); default the default output.

Auto mode needs `~/.config/lugn-ambilight/follow.json` (mode 0600), see the main
[README](../README.md#auto-mode-follows-lugn). Without it auto mode keeps the
ambilight off.

The first time the client reads the screen, KDE may ask whether to allow it; the desktop
file above is what makes KWin grant the request to this binary only.

## Uninstall

```sh
systemctl --user disable --now lamp-ui.service lugn-audio.service
rm -f ~/.config/systemd/user/lamp-ui.service ~/.config/systemd/user/lugn-audio.service
systemctl --user daemon-reload
rm -f ~/.local/bin/lugn-ambilight ~/.local/bin/lugn-audio
rm -r ~/.local/share/lugn-ambilight
rm ~/.local/share/applications/lugn-ambilight.desktop   # withdraws the screen permission
kbuildsycoca6
# Optional: calibration, UI settings and the Lugn token
rm -r ~/.config/lugn-ambilight ~/.config/lugn-ambilight-ui.json
```

The bar keeps working on its own; with the native firmware it shows its last solid rear
colour (or what Lugn sets) once no stream arrives.
