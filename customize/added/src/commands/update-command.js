// /update: the fork's self-update, from inside the TUI. Everything runs through `bun fork`
// (tools/fork/cli.js in the checkout recorded in the store's state); this file only reads that
// state and starts the CLI.
//
//   /update            status: installed build, this session's build, latest release, progress
//   /update now        fetch, build, verify and install the latest release in the background
//   /update rollback   switch back to the previous build (instant)
//   /update log        the end of the update log
//   /update check      look for a newer release now (a few bytes)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const STORE = process.env.MEOWCODE_FORK_STORE ?? path.join(os.homedir(), ".local/share/meowcode/fork");
const STATE = path.join(STORE, "state.json");
const LOG = path.join(STORE, "update.log");
const DAY = 24 * 3600 * 1000;

const text = (value) => ({ type: "text", value });
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } };
const cmp = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const ago = (iso) => { const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); return s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
// this binary's build (defined at build time; absent when run from source)
const RUNNING = typeof MEOWCODE_BUILD_ID === "string" ? MEOWCODE_BUILD_ID : null;

// the CLI, awaited without blocking the TUI (a release check on a slow network can take seconds)
function cli(st, args, { detached = false, timeout = 30_000 } = {}) {
  const script = st.repo && path.join(st.repo, "tools/fork/cli.js");
  if (!script || !fs.existsSync(script)) return { error: "the meowcode-src checkout (tools/fork) wasn't found; run `bun fork update` there once" };
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE") delete env[k];
  if (detached) {
    fs.mkdirSync(STORE, { recursive: true });
    const log = fs.openSync(LOG, "a");
    fs.writeSync(log, `\n=== ${args.join(" ")} @ ${new Date().toISOString()}\n`);
    const child = spawn("bun", [script, ...args], { cwd: st.repo, detached: true, stdio: ["ignore", log, log], env });
    fs.closeSync(log); // the child has its own copy
    child.unref();
    return { pid: child.pid };
  }
  return new Promise((resolve) => {
    const child = spawn("bun", [script, ...args], { cwd: st.repo, env, stdio: ["ignore", "pipe", "pipe"], timeout });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => resolve({ status: 1, out: "", err: e.message }));
    child.on("close", (status) => resolve({ status: status ?? 1, out: out.trim(), err: err.trim() }));
  });
}

function status(st) {
  const lines = [];
  const inst = st.installed;
  if (inst) {
    const build = inst.id.split("-")[1];
    lines.push(`Meowcode ${inst.version} · build ${build}`);
    if (RUNNING && RUNNING !== build) lines.push(`This session runs build ${RUNNING}; restart to switch to ${build}.`);
  } else lines.push("No build installed by the fork pipeline yet.");
  const run = st.run;
  if (run?.pid && alive(run.pid)) {
    lines.push(`Updating: ${run.step ?? "?"}/${run.of ?? 6} ${run.stage ?? "starting"} (${ago(run.stageAt ?? run.at)})${run.label ? ` · ${run.label}` : ""}`);
    return lines.join("\n");
  }
  const latest = st.latest?.version;
  if (latest && inst && cmp(latest, inst.version) > 0) lines.push(`Update available: ${inst.version} → ${latest}. \`/update now\` builds and installs it in the background.`);
  else if (latest) lines.push(`Latest release ${latest} (checked ${ago(st.latest.at)} ago): up to date.`);
  if (st.last && !st.last.ok) lines.push(`Last update failed at ${st.last.stage ?? "?"}: ${st.last.error}\n\`/update log\` has the details.`);
  if (st.last?.drift) lines.push(`Edits you had made in src/ were saved to ${st.last.drift}.`);
  const older = (st.history ?? []).slice(0, -1);
  if (older.length) lines.push(`\`/update rollback\` returns to build ${older[older.length - 1].split("-")[1]}.`);
  return lines.join("\n");
}

export const call = async (args) => {
  const sub = String(args ?? "").trim().split(/\s+/)[0] || "status";
  let st = readState();

  if (sub === "check" || (sub === "status" && (!st.latest || Date.now() - Date.parse(st.latest.at) > DAY))) {
    const r = await cli(st, ["latest"], { timeout: 20_000 });
    if (r.error) return text(r.error);
    if (r.status !== 0 && sub === "check") return text(`Couldn't reach the release channel. ${r.err.split("\n").pop() ?? ""}`.trim());
    st = readState();
  }

  if (sub === "now") {
    if (st.run?.pid && alive(st.run.pid)) return text(`Already updating (${st.run.stage ?? "starting"}). \`/update\` shows progress.`);
    const r = cli(st, ["update", "--notify"], { detached: true });
    if (r.error) return text(r.error);
    return text("Updating in the background: fetch, build, verify, install. You'll get a notification; `/update` shows progress. Open sessions keep running; restart to switch.");
  }
  if (sub === "rollback") {
    const r = await cli(st, ["rollback"]);
    if (r.error) return text(r.error);
    return text(r.status === 0 ? `${r.out}\nRestart this session to use it.` : `Rollback failed: ${(r.err || r.out).split("\n").pop()}`);
  }
  if (sub === "log") {
    try { return text(fs.readFileSync(LOG, "utf8").trimEnd().split("\n").slice(-25).join("\n")); }
    catch { return text("No update log yet."); }
  }
  return text(status(st));
};

export default { call };
