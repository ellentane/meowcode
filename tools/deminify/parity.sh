#!/usr/bin/env bash
# Behavioural parity snapshot of a meowcode build.
#
#   tools/deminify/parity.sh <outdir> [cmd...]     (default cmd: bun src/cli)
#
# Writes one file per probe into <outdir>; compare two snapshots with
#   diff -r baseline/ current/
# Runs against a throwaway CLAUDE_CONFIG_DIR (never logged in), and shreds
# it afterwards so no debug log survives.
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$1; shift
[ $# -eq 0 ] && set -- bun "$ROOT/src/cli"
mkdir -p "$OUT"
CFG=$(mktemp -d)
trap 'rm -rf "$CFG"' EXIT
export CLAUDE_CONFIG_DIR=$CFG DISABLE_AUTOUPDATER=1 NO_COLOR=1

run() {  # run <name> <args...>
  local name=$1; shift
  timeout 60 "$@" </dev/null >"$OUT/$name.out" 2>&1
  echo "exit=$?" >>"$OUT/$name.out"
}

run version "$@" --version
run help "$@" --help
run print-nologin "$@" -p hi
run unknown-flag "$@" --definitely-not-a-flag

# Startup registry counts (skills, plugins, commands) from the debug log.
rm -rf "$CFG/debug"
timeout 60 "$@" --debug -p hi </dev/null >/dev/null 2>&1
cat "$CFG"/debug/*.txt 2>/dev/null \
  | sed -E 's/^[0-9TZ:.-]+ //' \
  | command grep -E 'getSkills returning|Found [0-9]+ plugins|Total plugin|Loaded [0-9]+ unique skills' \
  | sort >"$OUT/startup-counts.out"   # async ordering is racy
rm -rf "$CFG/debug"

# Unit tests (only meaningful against the source tree).
if [ "$1" = bun ]; then
  (cd "$ROOT" && timeout 120 bun test test/ 2>&1 | command grep -E '^ *[0-9]+ (pass|fail)|^Ran ' | sed -E 's/ \[[0-9.]+m?s\]$//') >"$OUT/unit-tests.out"
fi

# Interactive TUI first screen (onboarding, not logged in).
(cd "$ROOT" && timeout 60 uv run -q --with pyte python3 scripts/pty-harness.py \
  --cols 100 --rows 30 --seconds 8 -- "$@") 2>&1 \
  | python3 -c '
import re, sys
# The welcome starfield twinkles on a timer: drop star glyphs above the
# ground line and the byte count, keep everything else verbatim.
lines = sys.stdin.read().split("\n")
out = []
for i, l in enumerate(lines):
    if i == 0:
        l = re.sub(r"^-- \d+ bytes", "-- N bytes", l)
    elif i <= 7:
        l = re.sub(r"[\u00b7*+.\u2726\u2727\u22c6]", " ", l).rstrip(" |") + "|"
    out.append(l)
print("\n".join(out))' >"$OUT/tui.out"

echo "parity snapshot -> $OUT"
