#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'lugn-linux-agent install: %s\n' "$1" >&2
  exit 1
}

usage='usage: install.sh [--browser] [path/to/release/lugn-linux-agent]'
with_browser=0
if [[ "${1:-}" = --browser ]]; then
  with_browser=1
  shift
fi
[[ $# -le 1 && "${1:-}" != --* ]] || fail "$usage"
agent_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
home_dir="${HOME:?HOME must be set}"
config_home="${XDG_CONFIG_HOME:-$home_dir/.config}"
[[ "$home_dir" = /* && "$config_home" = /* ]] || fail 'HOME and XDG_CONFIG_HOME must be absolute paths.'

binary_source="${1:-$agent_dir/target/release/lugn-linux-agent}"
binary_dir="$home_dir/.local/bin"
config_dir="$config_home/lugn-linux-agent"
config_file="$config_dir/config.toml"
unit_dir="$config_home/systemd/user"
unit_name='lugn-linux-agent.service'

[[ -f "$binary_source" && -x "$binary_source" ]] || fail 'Release binary missing or not executable; run cargo build --release or pass its path.'
host_source="$(dirname -- "$binary_source")/lugn-browser-host"
host_name='lugn_browser_host'
manifest_dir="$home_dir/.mozilla/native-messaging-hosts"
extension_id='lugn-browser@lugn.local'
if [[ "$with_browser" = 1 ]]; then
  [[ -f "$host_source" && -x "$host_source" ]] || fail 'lugn-browser-host missing next to the agent binary; run cargo build --release.'
  [[ "$binary_dir" != *[[:cntrl:]]* && "$binary_dir" != *'"'* && "$binary_dir" != *\\* ]] || fail 'The install path must not contain quotes, backslashes or control characters.'
fi
[[ -f "$agent_dir/config.example.toml" ]] || fail 'config.example.toml is missing.'
[[ -f "$agent_dir/systemd/$unit_name" ]] || fail 'The systemd user service file is missing.'
[[ ! -L "$config_file" ]] || fail 'config.toml must not be a symbolic link.'
[[ ! -e "$config_file" || -f "$config_file" ]] || fail 'config.toml must be a regular file.'
command -v systemctl >/dev/null 2>&1 || fail 'systemctl is required.'
systemctl --user show-environment >/dev/null 2>&1 || fail 'A systemd user manager is required; run this as the desktop user.'

mkdir -p -- "$binary_dir" "$unit_dir"
install -d -m 700 -- "$config_dir"
install -m 755 -- "$binary_source" "$binary_dir/lugn-linux-agent"
if [[ ! -e "$config_file" ]]; then
  # noclobber also prevents overwriting a config created during installation.
  (umask 077; set -o noclobber; cat -- "$agent_dir/config.example.toml" > "$config_file")
fi
chmod 600 -- "$config_file"
install -m 644 -- "$agent_dir/systemd/$unit_name" "$unit_dir/$unit_name"
systemctl --user daemon-reload
systemctl --user enable "$unit_name"

if [[ "$with_browser" = 1 ]]; then
  # Replace atomically: a running host keeps its old inode, and the manifest
  # is never seen half written.
  host_tmp="$(mktemp -- "$binary_dir/.lugn-browser-host.XXXXXX")"
  install -m 755 -- "$host_source" "$host_tmp"
  mv -f -- "$host_tmp" "$binary_dir/lugn-browser-host"
  mkdir -p -- "$manifest_dir"
  manifest_tmp="$(mktemp -- "$manifest_dir/.$host_name.XXXXXX")"
  cat > "$manifest_tmp" <<MANIFEST
{
  "name": "$host_name",
  "description": "Lugn browser context host",
  "path": "$binary_dir/lugn-browser-host",
  "type": "stdio",
  "allowed_extensions": ["$extension_id"]
}
MANIFEST
  chmod 644 -- "$manifest_tmp"
  mv -f -- "$manifest_tmp" "$manifest_dir/$host_name.json"
fi

printf 'Installed %s\n' "$binary_dir/lugn-linux-agent"
printf 'Config: %s (mode 0600; existing contents preserved)\n' "$config_file"
printf 'Enabled graphical-session startup. The service has not been started.\n'
printf 'Edit the config first, then run: systemctl --user start %s\n' "$unit_name"
printf 'Optional MQTT password override: LUGN_MQTT_PASSWORD in %s/environment (mode 0600).\n' "$config_dir"
if [[ "$with_browser" = 1 ]]; then
  printf 'Installed %s and the native messaging manifest %s\n' "$binary_dir/lugn-browser-host" "$manifest_dir/$host_name.json"
  printf 'Browser context stays off until browser_enabled = true is set in the config and the extension is loaded.\n'
fi
