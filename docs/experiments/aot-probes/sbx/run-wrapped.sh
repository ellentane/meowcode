#!/bin/bash
# Run an upstream binary in a sandbox: no network, no real home, no keyring bus,
# clean env, temp HOME / CLAUDE_CONFIG_DIR / XDG dirs. Usage:
#   run.sh <binary> <probe-dir> [K=V ...] -- <args...>
set -u
WRAP=$1; BIN=$2; P=$3; shift 3
A=(--ro-bind / / --tmpfs /home --tmpfs /run/user --tmpfs /tmp --dev /dev --proc /proc
   --bind "$P" "$P" --ro-bind "$BIN" "$P/bin/claude"
   --unshare-net --unshare-ipc --unshare-pid --die-with-parent --new-session --chdir "$P/work"
   --clearenv --setenv PATH /usr/bin:/bin --setenv TERM xterm-256color --setenv LANG C.UTF-8
   --setenv HOME "$P/home" --setenv CLAUDE_CONFIG_DIR "$P/cfg"
   --setenv XDG_CONFIG_HOME "$P/xdg/config" --setenv XDG_DATA_HOME "$P/xdg/data"
   --setenv XDG_CACHE_HOME "$P/xdg/cache" --setenv XDG_STATE_HOME "$P/xdg/state" --setenv TMPDIR "$P/tmp"
   --setenv DISABLE_AUTOUPDATER 1 --setenv DISABLE_TELEMETRY 1 --setenv DISABLE_ERROR_REPORTING 1
   --setenv CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC 1)
while [ $# -gt 0 ] && [ "$1" != "--" ]; do A+=(--setenv "${1%%=*}" "${1#*=}"); shift; done
[ "${1:-}" = "--" ] && shift
mkdir -p "$P/bin" "$P/home" "$P/cfg" "$P/xdg/config" "$P/xdg/data" "$P/xdg/cache" "$P/xdg/state" "$P/tmp" "$P/work"
exec bwrap "${A[@]}" /bin/bash "$WRAP" "$P/bin/claude" "$@"
