// A second process for the cross-process refresh tests:
//   bun test/support/openai-refresh-child.js <configDir> <authBase> [--exit-after-ms <n> | --exit-on-stdin]
// It builds the auth as the composition root does, with upstream's own lock (acquireFileLock), exit
// cleanup (registerExitCleanup, drainExitCleanup) and shutdown flag (isCleanupDraining) from the
// built tree at MEOWCODE_SRC, and asks for a token once. Without a flag it prints
// JSON.stringify({ token }) (or { error } and exits 1). With --exit-after-ms, after <n> ms it does
// what upstream's shutdown does, drainExitCleanup() and then process.exit(0), printing nothing.
// With --exit-on-stdin, a byte on stdin starts that shutdown: the drain raced against upstream's
// 2 s, then the rest of shutdown (here: up to 5 s for the token), then it prints { token } or
// { error } and exits 0.
// Upstream's cleanup registry works outside the app (it lives on the default session's host), so
// no stand-in registry is needed here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [configDir, authBase, ...rest] = process.argv.slice(2);
const flag = rest.indexOf("--exit-after-ms");
const exitAfterMs = flag >= 0 ? Number(rest[flag + 1]) : null;
const exitOnStdin = rest.includes("--exit-on-stdin");
const SRC = process.env.MEOWCODE_SRC;

// Never the owner's real config directory: only a directory under the system temp dir.
const tmp = fs.realpathSync(os.tmpdir()) + path.sep;
if (!configDir || !authBase || !SRC || !fs.realpathSync(configDir).startsWith(tmp) || (flag >= 0 && !Number.isFinite(exitAfterMs))) {
  process.stderr.write("usage: openai-refresh-child.js <configDir under the temp dir> <authBase> [--exit-after-ms <n>], with MEOWCODE_SRC set\n");
  process.exit(2);
}
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.MEOWCODE_OPENAI_AUTH_BASE = authBase;

const { acquireFileLock } = await import(`${SRC}/settings/policy/managed-settings-policy.js`);
const { registerExitCleanup, drainExitCleanup, isCleanupDraining } = await import(`${SRC}/utils/filesystem/safe-path-io.js`);
const { createOpenAIAuth } = await import("../../customize/added/src/meow-openai-auth.js");

const auth = createOpenAIAuth({
  fetchImpl: fetch,
  lock: (file, opts) => acquireFileLock(file, opts),
  now: Date.now,
  log: (m) => process.stderr.write(`${m}\n`),
  holdExit: (p) => registerExitCleanup(() => p),
  exiting: isCleanupDraining,
});

if (exitAfterMs !== null) {
  setTimeout(async () => {
    await drainExitCleanup();
    process.exit(0);
  }, exitAfterMs);
  auth.token().catch(() => {});
} else if (exitOnStdin) {
  const outcome = auth.token().then((token) => ({ token }), (e) => ({ error: String(e?.message ?? e) }));
  process.stdin.once("data", async () => {
    await Promise.race([drainExitCleanup().catch(() => {}), Bun.sleep(2000)]);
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
