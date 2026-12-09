// Runs the built binary headless (`-p`, stream-json) in a fresh config directory. Async through
// Bun.spawn, never spawnSync: the fake provider answers from the test's own event loop, which a
// blocking spawn would stall. The binary sees none of this process's Anthropic, Meowcode, proxy
// or session variables (a test run inside a Meowcode session would otherwise leak its own), only
// what the caller passes. Its HOME is the case's temp root (freshHome's `root`) unless the caller
// passes one, so nothing it expands from ~ (a background session's launcher, a cache, a shell's
// ~) reaches the real home. Its session bus address leads nowhere unless the caller passes one, so
// no keyring helper it starts (secret-tool) reaches the owner's keyring over D-Bus, and it carries
// the test mark (MEOWCODE_TEST=1, after every other MEOWCODE_ variable is dropped), so its Google
// auth resolves no real secret-tool or agy either. Every provider base leads to a dead loopback
// port (temp-dir.js's DEAD_BASE) unless the caller passes its own fake's.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEAD_BASE, PROVIDER_BASES, underTemp } from "./temp-dir.js";

export const BIN = process.env.MEOWCODE_BIN;

// A config directory with onboarding done and a working directory it trusts.
export function freshHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-home-"));
  const configDir = path.join(root, "config");
  const cwd = path.join(root, "work");
  fs.mkdirSync(configDir);
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(configDir, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, hasSeenAutoDefaultNotice: true, theme: "dark", projects: { [cwd]: { hasTrustDialogAccepted: true } },
  }));
  return { root, configDir, cwd, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const DROPPED = [
  /^CLAUDE_CODE_/i, /^CLAUDECODE$/i, /^ANTHROPIC_/i, /^MEOWCODE_/i, /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i,
  /^(?:KITTY_|WEZTERM_|GHOSTTY_|ITERM_|TMUX|TERM_PROGRAM)/,
];

export function baseEnv(configDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!DROPPED.some((re) => re.test(key))) env[key] = value;
  const deadBases = Object.fromEntries(PROVIDER_BASES.map((key) => [key, DEAD_BASE]));
  return { ...env, CLAUDE_CONFIG_DIR: configDir, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent", MEOWCODE_CAT: "off", MEOWCODE_TEST: "1", ...deadBases, DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
}

// The HOME a run gets: the caller's `root`, else the parent of a temp config dir (freshHome lays
// out root/config), so no run falls back to the shell's real HOME and its installed build.
const homeFor = (root, configDir) => root ?? (configDir && underTemp(configDir) ? path.dirname(configDir) : undefined);

export async function runMeowcode({ args, env = {}, cwd, configDir, root, timeoutMs = 30000 }) {
  if (!BIN) throw new Error("runMeowcode: MEOWCODE_BIN is not set");
  const argv = [BIN, ...(args.includes("-p") || args.includes("--print") ? [] : ["-p"]), ...args, "--output-format", "stream-json", "--verbose"];
  const proc = Bun.spawn(argv, { cwd, env: { ...baseEnv(configDir), ...(homeFor(root, configDir) !== undefined && { HOME: homeFor(root, configDir) }), ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const events = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {}
    }
    const result = events.findLast((e) => e?.type === "result") ?? null;
    return { status, events, result, stderr: timedOut ? `${stderr}\n[runMeowcode: killed after ${timeoutMs} ms]` : stderr };
  } finally {
    clearTimeout(timer);
  }
}
