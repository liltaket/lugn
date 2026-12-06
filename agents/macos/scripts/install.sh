#!/bin/bash
# Installs the Lugn macOS agent for the current user.
#   scripts/install.sh [--binary PATH] [--start]
# Installs the binary inside ~/Applications/Lugn Agent.app (signed), writes an example
# configuration ONLY if none exists (mode 0600), installs the LaunchAgent, and with
# --start loads it. Without --start the agent is not started, so the configuration
# can be edited first.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
binary="$here/target/release/lugn-macos-agent"
start=0
while [ $# -gt 0 ]; do
  case "$1" in
    --binary) binary="$2"; shift 2 ;;
    --start) start=1; shift ;;
    *) echo "usage: $0 [--binary PATH] [--start]" >&2; exit 2 ;;
  esac
done
home="${HOME:?}"
config="${XDG_CONFIG_HOME:-$home/.config}/lugn-macos-agent"
state="$home/Library/Logs/lugn-macos-agent"
agents="$home/Library/LaunchAgents"
label="com.lugn.macos-agent"
[ -x "$binary" ] || { echo "missing binary: $binary (run cargo build --release --locked)" >&2; exit 1; }
app="$home/Applications/Lugn Agent.app"
version="$(sed -n 's/^version = "\(.*\)"/\1/p' "$here/Cargo.toml" | head -1)"
mkdir -p "$app/Contents/MacOS" "$config" "$state" "$agents"
chmod 700 "$config"
# A bare launchd binary is refused LAN access ("No route to host"). Inside a
# signed app bundle with a usage description it can be allowed once under
# System Settings > Privacy & Security > Local Network.
install -m 755 "$binary" "$app/Contents/MacOS/lugn-macos-agent.new"
mv -f "$app/Contents/MacOS/lugn-macos-agent.new" "$app/Contents/MacOS/lugn-macos-agent"
sed -e "s|@VERSION@|${version:-0}|g" "$here/launchd/Info.plist.in" > "$app/Contents/Info.plist"
# Prefer an Apple Development certificate (a stable identity keeps the Local
# Network permission across updates); select by hash since names may repeat.
identity="${LUGN_CODESIGN_IDENTITY:-$(security find-identity -v -p codesigning 2>/dev/null | awk '/Apple Development/ {print $2; exit}')}"
signed=0
if [ -n "$identity" ] && codesign --force --sign "$identity" --identifier com.lugn.macos-agent "$app" 2>/dev/null; then
  echo "Signed with certificate $identity"
  signed=1
fi
if [ "$signed" = 0 ]; then
  # No certificate, or its key is locked (typical over SSH). Ad hoc works, but
  # the identity then changes with every build.
  codesign --force --sign - --identifier com.lugn.macos-agent "$app"
  echo "Signed ad hoc: allow Local Network again after every update (run this from a Terminal with a certificate for a stable identity)." >&2
fi
if [ -e "$config/config.toml" ]; then
  [ ! -L "$config/config.toml" ] || { echo "refusing a symlinked config" >&2; exit 1; }
else
  install -m 600 "$here/config.example.toml" "$config/config.toml"
  echo "Wrote an example configuration: $config/config.toml (edit it first)"
fi
sed -e "s|@APP@|$app/Contents/MacOS/lugn-macos-agent|g" -e "s|@CONFIG@|$config|g" -e "s|@STATE@|$state|g" \
  "$here/launchd/$label.plist.in" > "$agents/$label.plist"
chmod 644 "$agents/$label.plist"
if [ "$start" = 1 ]; then
  domain="gui/$(id -u)"
  launchctl bootout "$domain/$label" 2>/dev/null || true
  launchctl bootstrap "$domain" "$agents/$label.plist"
  echo "Started $label"
else
  echo "Installed. Edit $config/config.toml, then:"
  echo "  launchctl bootstrap gui/\$(id -u) $agents/$label.plist"
fi
