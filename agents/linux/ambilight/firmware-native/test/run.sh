#!/bin/sh
# Host tests for the pure logic in main/ (no SDK or hardware needed).
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
for t in confirm arb frame probe dial ease; do
    cc -std=c99 -Wall -Wextra -I"$dir/../main" "$dir/test_$t.c" -o "$out/$t"
    "$out/$t"
done
