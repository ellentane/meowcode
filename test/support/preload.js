// Preloaded into every test process (bunfig.toml): no test reaches the owner's real config
// directory. A shell's CLAUDE_CONFIG_DIR (the real one, for a `bun test` run by hand) or none at
// all (where the code falls back to ~/.claude) is replaced by a fresh directory under the system's
// temp directory before any test module loads; one already under it (a suite runner's, a test's)
// is kept. The value is then checked, and the run stops if it is not a temp directory.
//
// `bun test` fires no exit hook a preload could use (see provider-env.js), so a detached shell
// waits for this process to end and then removes the directory it made.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { underTemp } from "./temp-dir.js";

if (!process.env.CLAUDE_CONFIG_DIR || !underTemp(process.env.CLAUDE_CONFIG_DIR)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-test-config-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  const reaper = 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; chmod -R u+rwx "$2"; rm -rf "$2"';
  try {
    const child = spawn("sh", ["-c", reaper, "sh", String(process.pid), dir], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
if (!underTemp(process.env.CLAUDE_CONFIG_DIR)) throw new Error(`test preload: CLAUDE_CONFIG_DIR ${process.env.CLAUDE_CONFIG_DIR} is not under ${os.tmpdir()}`);
