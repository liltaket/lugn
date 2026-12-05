#!/bin/bash
# Exercises scripts/install.sh with stubbed codesign/security/launchctl.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/home"
cat > "$work/bin/codesign" <<'STUB'
#!/bin/bash
echo "codesign $*" >> "$STUB_LOG"
[ -z "${STUB_SIGN_FAILS:-}" ] || { [ "$2" = "--sign" ] && [ "$3" = "-" ] || exit 1; }
STUB
cat > "$work/bin/security" <<'STUB'
#!/bin/bash
echo '  1) AAAA1111 "Apple Development: someone (X)"'
STUB
cat > "$work/bin/launchctl" <<'STUB'
#!/bin/bash
echo "launchctl $*" >> "$STUB_LOG"
STUB
chmod +x "$work/bin/"*
printf '#!/bin/sh\nexit 0\n' > "$work/agent"
chmod +x "$work/agent"
export HOME="$work/home" PATH="$work/bin:$PATH" STUB_LOG="$work/log" XDG_CONFIG_HOME=
unset XDG_CONFIG_HOME
: > "$STUB_LOG"
fail() { echo "FAIL: $*" >&2; exit 1; }

bash "$here/scripts/install.sh" --binary "$work/agent" > "$work/out" 2>&1 || { cat "$work/out"; fail "install"; }
app="$HOME/Applications/Lugn Agent.app"
[ -x "$app/Contents/MacOS/lugn-macos-agent" ] || fail "binary not installed in the bundle"
grep -q com.lugn.macos-agent "$app/Contents/Info.plist" || fail "Info.plist"
grep -q NSLocalNetworkUsageDescription "$app/Contents/Info.plist" || fail "usage description"
grep -q 'sign AAAA1111' "$STUB_LOG" || fail "certificate hash not used"
plist="$HOME/Library/LaunchAgents/com.lugn.macos-agent.plist"
grep -q "$app/Contents/MacOS/lugn-macos-agent" "$plist" || fail "plist program path"
grep -q "$HOME/.config/lugn-macos-agent/config.toml" "$plist" || fail "plist config path"
! grep -q '@' "$plist" || fail "unreplaced placeholder"
[ "$(stat -c %a "$HOME/.config/lugn-macos-agent/config.toml")" = 600 ] || fail "config mode"
[ "$(stat -c %a "$HOME/.config/lugn-macos-agent")" = 700 ] || fail "config dir mode"
! grep -q launchctl "$STUB_LOG" || fail "started without --start"

# An existing configuration is kept; a certificate failure falls back to ad hoc.
echo 'device_id = "keepme"' > "$HOME/.config/lugn-macos-agent/config.toml"
STUB_SIGN_FAILS=1 bash "$here/scripts/install.sh" --binary "$work/agent" --start > "$work/out2" 2>&1 || { cat "$work/out2"; fail "second install"; }
grep -q keepme "$HOME/.config/lugn-macos-agent/config.toml" || fail "config overwritten"
grep -q 'Signed ad hoc' "$work/out2" || fail "no ad hoc fallback"
grep -q 'launchctl bootstrap' "$STUB_LOG" || fail "--start did not bootstrap"

# A symlinked configuration is refused.
rm "$HOME/.config/lugn-macos-agent/config.toml"
ln -s /etc/hostname "$HOME/.config/lugn-macos-agent/config.toml"
if bash "$here/scripts/install.sh" --binary "$work/agent" > "$work/out3" 2>&1; then fail "symlink accepted"; fi
echo "install tests passed"
