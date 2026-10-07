#!/usr/bin/env bash
# Supervisor: rerun name.js until every module has both stages done.
# Failed windows leave their module pending, so each pass only redoes those.
cd "$(dirname "$0")"
for pass in $(seq 1 30); do
  echo "=== pass $pass $(date -Is)"
  bun name.js --concurrency 12 --max 16 "$@"
  left=$(bun -e '
    const fs = require("fs"); let n = 0;
    for (const f of fs.readdirSync("work/names")) { const j = JSON.parse(fs.readFileSync("work/names/" + f)); if (!j.done.T || !j.done.L) n++; }
    const total = Object.keys(require("./work/index.json").modules).filter((m) => fs.readFileSync("../../src/" + m, "utf8").startsWith("// @bun")).length;
    console.log(total - fs.readdirSync("work/names").length + n);')
  echo "=== pending after pass $pass: $left"
  [ "$left" = 0 ] && exit 0
  sleep 300
done
exit 1
