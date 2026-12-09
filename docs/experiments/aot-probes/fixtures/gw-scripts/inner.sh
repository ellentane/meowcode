#!/bin/bash
# Runs inside the sandbox: start the loopback stub, then the binary.
python3 -I "$GW_SCRIPT" "$GW_LOG" & sleep 1
"$@"; rc=$?; kill %1 2>/dev/null; exit $rc
