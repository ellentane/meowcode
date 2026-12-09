// Whether a path lands under the system's temp directory: the check every guard that keeps tests
// off the owner's real config directory uses (preload.js, openai-env.js). And the cleanup of a
// temp directory a test process keeps for its whole run (removeWhenGone), and the dead provider
// bases the preload and run-meowcode.js default to.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Every provider base override, and the dead loopback port a test defaults each to (final review
// minor 4): nothing listens on port 9, and the loopback rule honours it, so a test that sends
// without its own fake's base reaches no real host.
export const DEAD_BASE = "http://127.0.0.1:9";
export const PROVIDER_BASES = Object.freeze(["MEOWCODE_GEMINI_BASE_URL", "MEOWCODE_OPENAI_API_BASE", "MEOWCODE_OPENAI_AUTH_BASE"]);

// realpath of the nearest existing ancestor plus the rest, so a path that is not there yet (or a
// symlink into the real config) is judged by where it would really land.
export function resolved(p) {
  const rest = [];
  let cur = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {}
    const up = path.dirname(cur);
    if (up === cur) return path.join(cur, ...rest.reverse());
    rest.push(path.basename(cur));
    cur = up;
  }
}
export const underTemp = (p) => resolved(p).startsWith(fs.realpathSync(os.tmpdir()) + path.sep);

// Removes `dir` once this process has ended, a crash or Ctrl-C included: `bun test` fires no exit
// hook a test could use, so a watcher waits for this process to end. The watcher is a background
// child of a shell this process starts, not this process's own child: a `bun test --parallel`
// worker takes its own children down with it as it ends, so a direct child never got to remove
// anything there (each worker left its directories behind). chmod first: a test may have left part
// of it read-only.
export function removeWhenGone(dir) {
  if (typeof dir !== "string" || !underTemp(dir)) return;
  const watch = 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; chmod -R u+rwx "$2" 2>/dev/null; rm -rf "$2"';
  try {
    const child = spawn("sh", ["-c", `(${watch}) </dev/null >/dev/null 2>&1 &`, "sh", String(process.pid), dir], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
