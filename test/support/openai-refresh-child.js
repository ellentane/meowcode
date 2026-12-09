// A second process for the cross-process refresh tests:
//   bun test/support/openai-refresh-child.js <configDir> <authBase> [--exit-on-stdin]
// It builds the auth as the composition root does, with upstream's own lock (acquireFileLock), exit
// cleanup (registerExitCleanup, drainExitCleanup) and shutdown flag (isCleanupDraining) from the
// built tree at MEOWCODE_SRC, and asks for a token once. Without a flag it prints
// JSON.stringify({ token }) (or { error } and exits 1). With --exit-on-stdin, a byte on stdin
// starts upstream's shutdown: the drain raced against upstream's 2 s, then the rest of shutdown
// (here: up to 5 s for the token), then it prints { token } or { error } and exits 0.
// It tells the test where it is on stderr, so the test drives it from what has happened instead
// of from fixed sleeps: `child: lock` as it asks for the token file's lock, `child: shutdown` as
// the shutdown begins, and `child: drained by <drain|cap>, token <settled|pending>` once the drain
// is over (upstream exits there: a refresh still pending would be cut off).
// Upstream's cleanup registry works outside the app (it lives on the default session's host), so
// no stand-in registry is needed here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [configDir, authBase, ...rest] = process.argv.slice(2);
const exitOnStdin = rest.includes("--exit-on-stdin");
const SRC = process.env.MEOWCODE_SRC;

// Never the owner's real config directory: only a directory under the system temp dir.
const tmp = fs.realpathSync(os.tmpdir()) + path.sep;
if (!configDir || !authBase || !SRC || !fs.realpathSync(configDir).startsWith(tmp) || rest.some((a) => a !== "--exit-on-stdin")) {
  process.stderr.write("usage: openai-refresh-child.js <configDir under the temp dir> <authBase> [--exit-on-stdin], with MEOWCODE_SRC set\n");
  process.exit(2);
}
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.MEOWCODE_OPENAI_AUTH_BASE = authBase;

// upstream's file lock: its own module from 2.1.337, the managed-settings policy module before
const LOCK_MODULES = ["settings/policy/acquire-file-lock.js", "settings/policy/managed-settings-policy.js"];
const { acquireFileLock } = await import(`${SRC}/${LOCK_MODULES.find((m) => fs.existsSync(path.join(SRC, m)))}`);
const EXIT = `${SRC}/utils/filesystem/safe-path-io.js`;
const exitHooks = await import(EXIT);
const { registerExitCleanup, isCleanupDraining } = exitHooks;
// upstream's drain of the exit cleanup, by its shape (the exported function that calls
// `<hooks>.cleanup.drain()`): 2.1.337's carry put the name drainExitCleanup on another function
const drainName = /^(?:async )?function ([\w$]+)\([^)]*\) \{\n(?: {2}[^\n]*\n)*? {2}[^\n]*\.cleanup\.drain\(\)/m.exec(fs.readFileSync(EXIT, "utf8"))?.[1];
const drainExitCleanup = exitHooks[drainName];
if (typeof drainExitCleanup !== "function") { process.stderr.write(`no exported drain of the exit cleanup in ${EXIT}\n`); process.exit(2); }
const { createOpenAIAuth } = await import("../../customize/added/src/meow-openai-auth.js");

const auth = createOpenAIAuth({
  fetchImpl: fetch,
  lock: (file, opts) => {
    process.stderr.write("child: lock\n");
    return acquireFileLock(file, opts);
  },
  now: Date.now,
  log: (m) => process.stderr.write(`${m}\n`),
  holdExit: (p) => registerExitCleanup(() => p),
  exiting: isCleanupDraining,
});

if (exitOnStdin) {
  let settled = false;
  const outcome = auth.token().then((token) => ({ token }), (e) => ({ error: String(e?.message ?? e) })).finally(() => { settled = true; });
  process.stdin.once("data", async () => {
    process.stderr.write("child: shutdown\n");
    const by = await Promise.race([drainExitCleanup().then(() => "drain", () => "drain"), Bun.sleep(2000).then(() => "cap")]);
    process.stderr.write(`child: drained by ${by}, token ${settled ? "settled" : "pending"}\n`);
    console.log(JSON.stringify(await Promise.race([outcome, Bun.sleep(5000).then(() => ({ error: "still waiting at exit" }))])));
    process.exit(0);
  });
} else {
  try {
    console.log(JSON.stringify({ token: await auth.token() }));
  } catch (e) {
    console.log(JSON.stringify({ error: String(e?.message ?? e) }));
    process.exit(1);
  }
}
