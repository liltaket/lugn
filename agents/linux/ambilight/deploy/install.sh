#!/bin/sh
# Installs lugn-ambilight and its web UI for the current user (no sudo). Running it
# again updates everything in place.
#
#   deploy/install.sh [--no-build] [--files-only] [--restart] [--port N] [--lamp IP]
#                     [--audio-to HOST:PORT [--audio-sink NAME]]
#
#   --no-build    use the binary already in target/release
#   --files-only  only write the files (no systemctl, no KDE cache refresh)
#   --restart     restart lamp-ui.service if it is running (default: leave it)
#   --port N      web UI port (default 8099, bound to 127.0.0.1)
#   --lamp IP     address tried first when looking for the lamp (default: broadcast only)
#   --audio-to    also run lugn-audio as a user service, sending music measurements to
#                 Lugn at HOST:PORT (UDP, Lugn's musicReactive.port, usually 21330)
#   --audio-sink  the output lugn-audio measures (default: the default output)
#
# Installs:
#   ~/.local/bin/lugn-ambilight                         the ambilight client
#   ~/.local/bin/lugn-audio                             music measurements for Lugn
#   ~/.local/share/lugn-ambilight/                      the web UI (lamp_ui.py and helpers)
#   ~/.local/share/applications/lugn-ambilight.desktop  KWin permission to read the screen
#   ~/.config/systemd/user/lamp-ui.service              the web UI as a user service
#   ~/.config/systemd/user/lugn-audio.service           lugn-audio (only with --audio-to)
set -eu

build=1 files_only=0 restart=0 port=8099 lamp=auto audio_to= audio_sink=
while [ $# -gt 0 ]; do
    case "$1" in
        --no-build) build=0 ;;
        --files-only) files_only=1 ;;
        --restart) restart=1 ;;
        --port) port=$2; shift ;;
        --lamp) lamp=$2; shift ;;
        --audio-to) audio_to=$2; shift ;;
        --audio-sink) audio_sink=$2; shift ;;
        -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
        *) echo "unknown option $1" >&2; exit 2 ;;
    esac
    shift
done
case "$port" in ''|*[!0-9]*) echo "--port must be a number" >&2; exit 2 ;; esac
case "$lamp" in auto|*[!0-9.]*) [ "$lamp" = auto ] || { echo "--lamp must be an IPv4 address" >&2; exit 2; } ;; esac
case "$audio_to" in
    '') ;;
    *[!A-Za-z0-9.:-]*|:*|*:|*[!0-9]) echo "--audio-to must be HOST:PORT" >&2; exit 2 ;;
    *:*) ;;
    *) echo "--audio-to must be HOST:PORT" >&2; exit 2 ;;
esac
case "$audio_sink" in *[!A-Za-z0-9._:-]*) echo "--audio-sink must be an output name (pactl list sinks short)" >&2; exit 2 ;; esac
[ -z "$audio_sink" ] || [ -n "$audio_to" ] || { echo "--audio-sink needs --audio-to" >&2; exit 2; }

src=$(cd "$(dirname "$0")/.." && pwd)
bin_dir=$HOME/.local/bin
share=${XDG_DATA_HOME:-$HOME/.local/share}
ui_dir=$share/lugn-ambilight
apps=$share/applications
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
conf=${XDG_CONFIG_HOME:-$HOME/.config}/lugn-ambilight

if [ "$build" = 1 ]; then
    cargo=${CARGO:-$(command -v cargo || echo "$HOME/.cargo/bin/cargo")}
    [ -x "$cargo" ] || { echo "cargo not found (set CARGO=/path/to/cargo)" >&2; exit 1; }
    (cd "$src" && "$cargo" build --release --bin lugn-ambilight --bin lugn-audio)
fi
[ -x "$src/target/release/lugn-ambilight" ] || { echo "no target/release/lugn-ambilight (build it or drop --no-build)" >&2; exit 1; }
python=$(command -v python3) || { echo "python3 not found" >&2; exit 1; }

mkdir -p "$bin_dir" "$ui_dir" "$apps" "$units" "$conf"
chmod 700 "$conf"

# Replace the binary atomically: a running client keeps its old copy.
install -m 755 "$src/target/release/lugn-ambilight" "$bin_dir/.lugn-ambilight.new"
mv -f "$bin_dir/.lugn-ambilight.new" "$bin_dir/lugn-ambilight"
if [ -x "$src/target/release/lugn-audio" ]; then
    install -m 755 "$src/target/release/lugn-audio" "$bin_dir/.lugn-audio.new"
    mv -f "$bin_dir/.lugn-audio.new" "$bin_dir/lugn-audio"
elif [ -n "$audio_to" ]; then
    echo "no target/release/lugn-audio (build it or drop --no-build)" >&2; exit 1
fi

for f in lamp_ui.py lampnet.py follow.py calib_patch.py; do
    install -m 644 "$src/web/$f" "$ui_dir/.$f.new"
    mv -f "$ui_dir/.$f.new" "$ui_dir/$f"
done

# KWin only lets a program read the screen (org.kde.KWin.ScreenShot2) if a desktop
# file names its exact path. Remove this file to withdraw the permission.
cat > "$apps/lugn-ambilight.desktop.new" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Lugn ambilight
Exec=$bin_dir/lugn-ambilight
NoDisplay=true
X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2
DESKTOP
mv -f "$apps/lugn-ambilight.desktop.new" "$apps/lugn-ambilight.desktop"

lamp_arg="--lamp $lamp"
cat > "$units/lamp-ui.service.new" <<UNIT
[Unit]
Description=lamp15 web UI and ambilight (lugn-ambilight)
PartOf=graphical-session.target
After=network-online.target graphical-session.target

[Service]
ExecStart=$python -I $ui_dir/lamp_ui.py $lamp_arg --port $port --ambi-bin $bin_dir/lugn-ambilight
Restart=always
RestartSec=2
# The lugn-ambilight child process must stop with the UI.
KillMode=control-group

[Install]
WantedBy=graphical-session.target
UNIT
mv -f "$units/lamp-ui.service.new" "$units/lamp-ui.service"

echo "installed: $bin_dir/lugn-ambilight, $ui_dir/, $apps/lugn-ambilight.desktop, $units/lamp-ui.service"

if [ -n "$audio_to" ]; then
    sink_arg=
    [ -z "$audio_sink" ] || sink_arg=" --sink $audio_sink"
    cat > "$units/lugn-audio.service.new" <<UNIT
[Unit]
Description=Music measurements for Lugn (lugn-audio)
After=pipewire.service pipewire-pulse.service

[Service]
ExecStart=$bin_dir/lugn-audio --to $audio_to$sink_arg
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNIT
    mv -f "$units/lugn-audio.service.new" "$units/lugn-audio.service"
    echo "installed: $bin_dir/lugn-audio, $units/lugn-audio.service (to $audio_to)"
fi

if [ "$files_only" = 0 ]; then
    for k in kbuildsycoca6 kbuildsycoca5; do
        if command -v "$k" >/dev/null 2>&1; then "$k" >/dev/null 2>&1 || true; break; fi
    done
    systemctl --user daemon-reload
    systemctl --user enable lamp-ui.service >/dev/null
    if systemctl --user is-active --quiet lamp-ui.service; then
        if [ "$restart" = 1 ]; then
            systemctl --user restart lamp-ui.service
            echo "lamp-ui.service restarted"
        else
            echo "lamp-ui.service is running the previous version: systemctl --user restart lamp-ui.service"
        fi
    else
        systemctl --user start lamp-ui.service
        echo "lamp-ui.service started"
    fi
    if [ -n "$audio_to" ]; then
        systemctl --user enable lugn-audio.service >/dev/null
        # Its command line may have changed: always restart it (it holds no state).
        systemctl --user restart lugn-audio.service
        echo "lugn-audio.service (re)started"
    fi
fi

if [ ! -f "$conf/follow.json" ]; then
    echo "auto mode: create $conf/follow.json (chmod 600) with {\"url\": \"http://<lugn host>:<port>\", \"token\": \"...\"}"
fi
echo "web UI: http://127.0.0.1:$port"
