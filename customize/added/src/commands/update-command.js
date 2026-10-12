// /update — the fork's self-update, surfaced in the TUI.
//
//   /update          status: installed vs latest, and what to do next
//   /update check    fetch the latest release (network), cache it
//   /update run      build the next release in the background (release + regenerate)
//   /update apply    install a built, verified candidate (swaps src/ and the binary)
//
// Long steps are spawned detached and logged; `call` returns quickly with text, so the TUI
// never blocks. State lives in the upstream store's state.json, written by tools/upstream.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const STORE = path.join(os.homedir(), ".local/share/meowcode/upstream");
const STATE = path.join(STORE, "state.json");
const RUN_LOG = path.join(STORE, "update-run.log");

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } };
const writeState = (patch) => { try { fs.writeFileSync(STATE, JSON.stringify({ ...readState(), ...patch }, null, 1)); } catch {} };
const releaseJson = (v) => { try { return JSON.parse(fs.readFileSync(path.join(STORE, "releases", v, "regenerate.json"), "utf8")); } catch { return null; } };
const cmp = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const text = (value) => ({ type: "text", value });

function runnerAlive(st) {
  const pid = st.updateRunPid;
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function tail(file, n = 3) {
  try { return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).slice(-n).join("\n"); } catch { return ""; }
}

// spawn `bun tools/upstream/upstream.js <args...>` detached, logging to RUN_LOG, recording the pid
function spawnPipeline(repo, args, label) {
  const log = fs.openSync(RUN_LOG, "a");
  fs.writeSync(log, `\n=== ${label} @ ${new Date().toISOString()}\n`);
  const child = spawn("bun", [path.join(repo, "tools/upstream/upstream.js"), ...args],
    { cwd: repo, detached: true, stdio: ["ignore", log, log], env: { ...process.env, CLAUDE_CODE_DISABLE_AUTOUPDATE: "1" } });
  child.unref();
  writeState({ updateRunPid: child.pid, updateRunLabel: label, updateRunAt: new Date().toISOString() });
  return child.pid;
}

export const call = async (args) => {
  const sub = String(args ?? "").trim().split(/\s+/)[0] || "status";
  const st = readState();
  const repo = st.repo;
  const current = st.applied ?? "2.1.288";
  const latest = st.latest;
  const busy = runnerAlive(st);

  if (!repo || !fs.existsSync(path.join(repo, "tools/upstream/upstream.js"))) {
    return text("Self-update isn't set up here: the meowcode-src checkout with tools/upstream wasn't found. Run a build from the checkout once to initialize it.");
  }

  if (sub === "check") {
    const r = spawnSync("bun", [path.join(repo, "tools/upstream/fetch.js"), "latest"], { timeout: 30_000, encoding: "utf8" });
    const v = (r.stdout || "").trim().match(/\d+\.\d+\.\d+/)?.[0];
    if (!v) return text(`Couldn't reach the release channel. ${(r.stderr || "").trim().split("\n").pop() || ""}`.trim());
    writeState({ latest: v, latestCheckedAt: new Date().toISOString() });
    return text(cmp(v, current) > 0
      ? `Update available: ${current} → ${v}. Run \`/update run\` to build it in the background.`
      : `Up to date — ${current} is the latest release.`);
  }

  if (sub === "run") {
    if (busy) return text(`A build is already running (${st.updateRunLabel}). Run \`/update\` to check progress.`);
    const target = latest && cmp(latest, current) > 0 ? latest : null;
    if (!target) return text(`Nothing to build — ${current} is current. Run \`/update check\` first to look for a newer release.`);
    // `prepare` = release (when the upstream branch isn't at target yet) then regenerate, in one
    // process: spawning them separately raced, and regenerate failed before release finished
    const pid = spawnPipeline(repo, ["prepare", target], `build ${target}`);
    const slow = st.upstream !== target ? " (preparing the release first — this takes a while)" : "";
    return text(`Building ${target} in the background${slow}, pid ${pid}. Run \`/update\` to check progress; \`/update apply\` once it's ready.`);
  }

  if (sub === "apply") {
    const target = latest ?? st.upstream;
    const rj = target && releaseJson(target);
    if (!rj || rj.status !== "ready") return text(`No built, verified update to apply${target ? ` for ${target}` : ""}. Run \`/update run\` first.`);
    if (busy) return text("A build is still running. Wait for it to finish, then `/update apply`.");
    spawnPipeline(repo, ["decide", target, "update"], `apply ${target}`);
    return text(`Installing ${target} in the background. New sessions will use it; restart this one to switch. Run \`/update\` to confirm.`);
  }

  // status (default)
  const lines = [`Meowcode ${current}${st.previous ? ` (was ${st.previous})` : ""}.`];
  if (busy) {
    lines.push(`Working: ${st.updateRunLabel}. Recent log:`, tail(RUN_LOG, 3));
  } else if (st.updateRunLabel && st.updateRunPid) {
    const target = latest ?? st.upstream;
    const rj = target && releaseJson(target);
    if (rj?.status === "ready") lines.push(`${target} is built and verified — run \`/update apply\` to install it.`);
    else if (rj) lines.push(`Last build of ${target} ended: ${rj.status}. Log: ${RUN_LOG}`);
    else lines.push(`Last step "${st.updateRunLabel}" finished. Log: ${RUN_LOG}`);
    writeState({ updateRunPid: undefined });
  } else if (latest && cmp(latest, current) > 0) {
    lines.push(`Update available: ${latest}. Run \`/update run\` to build it.`);
  } else if (latest) {
    lines.push(`Latest checked: ${latest} — you're current.`);
  } else {
    lines.push("Run `/update check` to look for a newer release.");
  }
  return text(lines.join("\n"));
};

export default { call };
