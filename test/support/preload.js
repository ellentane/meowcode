// Preloaded into every test process (bunfig.toml): no test reaches the owner's real config
// directory. A shell's CLAUDE_CONFIG_DIR (the real one, for a `bun test` run by hand) or none at
// all (where the code falls back to ~/.claude) is replaced by a fresh directory under the system's
// temp directory before any test module loads; one already under it (a suite runner's, a test's)
// is kept. The value is then checked, and the run stops if it is not a temp directory.
//
// `bun test` fires no exit hook a preload could use (see provider-env.js), so a watcher waits for
// this process to end and then removes the directory it made (removeWhenGone, which also works in a
// `bun test --parallel` worker).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeWhenGone, underTemp } from "./temp-dir.js";

if (!process.env.CLAUDE_CONFIG_DIR || !underTemp(process.env.CLAUDE_CONFIG_DIR)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-test-config-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  removeWhenGone(dir);
}
if (!underTemp(process.env.CLAUDE_CONFIG_DIR)) throw new Error(`test preload: CLAUDE_CONFIG_DIR ${process.env.CLAUDE_CONFIG_DIR} is not under ${os.tmpdir()}`);
