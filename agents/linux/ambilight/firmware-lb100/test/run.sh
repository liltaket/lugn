#!/bin/sh
# Host tests for the pure logic in core/ (no SDK or hardware needed). Needs a C compiler.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
core="$dir/../core"
shared="$dir/../../firmware-native/main"    # stream_arb.h, stream_frame.h (shared with lamp15)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
srcs="$core/fade.c $core/color.c $core/quant.c $core/lamp.c $core/proto.c $core/rbl.c"
for t in fade color quant lamp proto rbl rescue evlog thermal linkwatch; do
    cc -std=c99 -O1 -Wall -Wextra -Wshadow -Wdouble-promotion -I"$core" -I"$shared" \
        "$dir/test_$t.c" $srcs -lm -o "$out/$t"
    "$out/$t"
done
