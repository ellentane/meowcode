#!/usr/bin/env bash
# Full gate for a phase: static checks, source parity, compiled-binary parity.
#   tools/deminify/verify.sh <phase-name>
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd); D=$ROOT/tools/deminify
name=$1; snap=$D/snap/$name; rm -rf "$snap"; ok=1
bun "$D/check.js" || ok=0
"$D/parity.sh" "$snap/src" >/dev/null
diff -r "$D/baseline/src" "$snap/src" || ok=0
(cd "$ROOT" && python3 scripts/build.py --compile --tree build/tsrc-verify --outfile build/meowcode-deminify >"$snap/build.log" 2>&1) || { echo "BUILD FAILED"; tail "$snap/build.log"; ok=0; }
"$D/parity.sh" "$snap/bin" "$ROOT/build/meowcode-deminify" >/dev/null
diff -r -x unit-tests.out "$D/baseline/bin" "$snap/bin" || ok=0
[ $ok = 1 ] && echo "VERIFY $name: PASS" || { echo "VERIFY $name: FAIL"; exit 1; }
