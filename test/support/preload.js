// Preloaded into every test process (bunfig.toml): no test reaches the owner's real config
// directory. A shell's CLAUDE_CONFIG_DIR (the real one, for a `bun test` run by hand) or none at
// all (where the code falls back to ~/.claude) is replaced by a fresh directory under the system's
// temp directory before any test module loads; one already under it (a suite runner's, a test's)
// is kept. The value is then checked, and the run stops if it is not a temp directory.
//
// `bun test` fires no exit hook a preload could use (see provider-env.js), so a watcher waits for
// this process to end and then removes the directory it made (removeWhenGone, which also works in a
// `bun test --parallel` worker).
//
// It also marks the process as a test (MEOWCODE_TEST=1, controller ruling I4). The Google auth's
// default programs read the mark: with it, an unset MEOWCODE_SECRET_TOOL or MEOWCODE_AGY resolves
// to a path that cannot exist, so no test reaches the owner's real keyring or agy login. Child
// processes a test starts with its environment inherit the mark. runMeowcode's binary runs drop
// every MEOWCODE_ variable, then get the mark back (with only what the caller passes besides) and
// a session bus that leads nowhere, and every provider base on the dead port below.
import { afterEach, beforeEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEAD_BASE, PROVIDER_BASES, removeWhenGone, underTemp } from "./temp-dir.js";

process.env.MEOWCODE_TEST = "1";
// the test mark honours these overrides, so a value inherited from the shell must never reach a test
delete process.env.MEOWCODE_SECRET_TOOL;
delete process.env.MEOWCODE_AGY;
// Every provider base defaults to a dead loopback port (final review minor 4), which the loopback
// rule honours: a test that sends without setting its own fake's base reaches no real host, and its
// fake token and agy User-Agent go nowhere. A base already set (a runner's, a test's) is kept.
// Files that delete a base in their own hooks, to test the real default, leave it deleted; global
// hooks put the dead base back around every test (ruling 135, m4), so the files that run after
// them in the same process, their module code and beforeAll included, still find it.
const deadBases = () => { for (const key of PROVIDER_BASES) process.env[key] ||= DEAD_BASE; };
deadBases();
// only inside `bun test`: a plain `bun --preload` run (providers-isolation.test.js's probes) has no
// test runner to register them with, and the line above is all it needs
try {
  beforeEach(deadBases);
  afterEach(deadBases);
} catch {}

if (!process.env.CLAUDE_CONFIG_DIR || !underTemp(process.env.CLAUDE_CONFIG_DIR)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-test-config-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  removeWhenGone(dir);
}
if (!underTemp(process.env.CLAUDE_CONFIG_DIR)) throw new Error(`test preload: CLAUDE_CONFIG_DIR ${process.env.CLAUDE_CONFIG_DIR} is not under ${os.tmpdir()}`);
