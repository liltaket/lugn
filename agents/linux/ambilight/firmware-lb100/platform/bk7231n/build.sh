#!/bin/bash
# Build the LB100 firmware with the OpenBK7231N SDK (Beken BK7231N, FreeRTOS, lwIP).
#   platform/bk7231n/build.sh <OpenBK7231N checkout> [version]
# Needs platform/bk7231n/local_config.h (copy local_config.example.h). Outputs the .rbl
# (what /ota and OpenBeken's OTA take) and the Tuya UG .bin, and checks the image fits a
# rescue slot (README.md "Flash layout").
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
sdk=$(cd "${1:?usage: build.sh <OpenBK7231N checkout> [version]}" && pwd)
ver=${2:-0.1.0}
cfg="$here/platform/bk7231n/local_config.h"
[ -f "$cfg" ] || { echo "missing $cfg (copy local_config.example.h)"; exit 1; }

app="$sdk/apps/lb100"
rm -rf "$app"
mkdir -p "$app/src/core" "$app/include"
cp "$here"/core/*.c "$app/src/core/"
cp "$here"/platform/bk7231n/*.c "$app/src/"
cp "$here"/core/*.h "$cfg" "$app/include/"
cp "$here"/../firmware-native/main/stream_arb.h "$here"/../firmware-native/main/stream_frame.h "$app/include/"
{
    echo "#pragma once"
    echo "#define LB_FW_VERSION \"$ver\""
    # LB_TEST_HANG_S=<s>: a test image that hangs before confirming (proves the rescue).
    [ -n "${LB_TEST_HANG_S:-}" ] && echo "#define LB_TEST_HANG_S $LB_TEST_HANG_S"
    true
} > "$app/include/lb_build.h"
# The SDK's application.mk includes apps/<app>/components.mk after its own LFLAGS: count the
# LMAC's soft resets (lb_main.c __wrap_rwxl_reset_patch). rwnx.o calls rwxl_reset_patch as an
# undefined symbol, so --wrap reaches it without touching the SDK.
echo 'LFLAGS += -Wl,-wrap,rwxl_reset_patch' > "$app/components.mk"

# The SDK's packaging script uses bash syntax but is run with sh: give it bash.
shim=$(mktemp -d)
trap 'rm -rf "$shim"' EXIT
ln -s "$(command -v bash)" "$shim/sh"
(cd "$sdk" && PATH="$shim:$PATH" ./build_app.sh apps/lb100 lb100 "$ver")

gen="$sdk/platforms/bk7231n/bk7231n_os/tools/generate"
out="$app/output/$ver"
rbl="$out/lb100_$ver.rbl"
[ -f "$rbl" ] || rbl="$gen/lb100_$ver.rbl"
size=$(stat -c %s "$rbl")
slot=$((0x4D000))
echo "rbl: $rbl ($size bytes, slot $slot)"
ls -l "$out" 2>/dev/null || true
if [ "$size" -gt "$slot" ]; then
    echo "TOO BIG for a rescue slot: the golden image could not be kept"
    exit 2
fi
