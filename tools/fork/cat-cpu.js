// What the living cat costs: `bun tools/fork/cat-cpu.js <binary> [--seconds 60] [--mode adaptive] [--nap | --idle] [--fullscreen]`.
//
// Runs the binary's interactive UI under the pty harness with a throwaway config (onboarding done,
// the cat set to lively) and MEOWCODE_CAT_SCRIPT feeding it a busy session: the model working, a
// Bash command every few seconds, an error now and then, the yarn and a pet. After 10 s of warm-up
// it reads the process's CPU time (utime + stime from /proc/<pid>/stat) over the measured window,
// then does the same with MEOWCODE_CAT=off: the difference is the cat's own share of one core
// (the app alone idles at about 1.7% under the harness). Exits 1 when the cat's share is over 1%.
// --nap measures a cat asleep in a quiet session instead, --idle one left to itself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { REPO } from "./lib/run.js";
import { python } from "./stages/verify.js";

const LIMIT = 1; // percent of one core
const WARMUP_S = 10;

const args = process.argv.slice(2);
const bin = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a));
const seconds = Number(args[args.indexOf("--seconds") + 1]) || 60;
const mode = args.includes("--mode") ? args[args.indexOf("--mode") + 1] : "adaptive";
const napping = args.includes("--nap"); // a cat asleep in a quiet session: the floor of what it costs
const idle = args.includes("--idle"); // a quiet session, the cat left to itself: the usual case
const fullscreen = args.includes("--fullscreen"); // the fullscreen renderer (the cat drawn in the frame loop)
if (!bin || !fs.existsSync(bin)) {
  console.error("usage: bun tools/fork/cat-cpu.js <binary> [--seconds 60] [--mode adaptive] [--nap]");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tck = Number(spawnSync("getconf", ["CLK_TCK"]).stdout?.toString().trim()) || 100;

// utime + stime in seconds; the fields after the command name, which may hold spaces
function cpuSeconds(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return (Number(f[11]) + Number(f[12])) / tck;
}

async function childOf(pid) {
  for (let i = 0; i < 100; i++) {
    try {
      const kids = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
      if (kids) return Number(kids.split(" ")[0]);
    } catch {}
    await sleep(100);
  }
  throw new Error("the harness never started the binary");
}

// a busy session, looped for the whole run
function script(total) {
  if (napping) return `${JSON.stringify({ at: 0, event: { type: "interact", action: "nap" } })}\n`;
  if (idle) return `${JSON.stringify({ at: 0, event: { type: "status", status: "idle", blockedOn: null } })}\n`;
  const lines = [{ at: 0, event: { type: "status", status: "working", blockedOn: null } }];
  for (let t = 2000; t < total * 1000; t += 4000) {
    lines.push({ at: t, event: { type: "tool", phase: "start", name: "Bash" } });
    lines.push({ at: t + 1500, event: { type: "tool", phase: "end", name: "Bash", ok: t % 20000 !== 2000 } });
  }
  for (let t = 10_000; t < total * 1000; t += 30_000) lines.push({ at: t, event: { type: "interact", action: "play" } });
  for (let t = 25_000; t < total * 1000; t += 30_000) lines.push({ at: t, event: { type: "interact", action: "pet" } });
  return lines.sort((a, b) => a.at - b.at).map((l) => JSON.stringify(l)).join("\n") + "\n";
}

async function measure(cat) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cat-cpu-"));
  try {
    const cwd = path.join(dir, "cwd"), config = path.join(dir, "config");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(config, { recursive: true });
    if (fullscreen) fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ tui: "fullscreen" }));
    fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", meowCat: mode, projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    const file = path.join(dir, "cat.jsonl");
    fs.writeFileSync(file, script(WARMUP_S + seconds + 5));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "", DISABLE_AUTOUPDATER: "1", MEOWCODE_CAT_SCRIPT: file, XDG_RUNTIME_DIR: dir };
    for (const k of Object.keys(env)) if (/^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE") delete env[k];
    if (!cat) env.MEOWCODE_CAT = "off";
    const harness = spawn(python(), [path.join(REPO, "scripts/pty-harness.py"), "--cols", "120", "--rows", "36", "--seconds", String(WARMUP_S + seconds + 5), "--", path.resolve(bin)], { cwd, env, stdio: "ignore" });
    try {
      const pid = await childOf(harness.pid);
      await sleep(WARMUP_S * 1000);
      const t0 = performance.now(), c0 = cpuSeconds(pid);
      await sleep(seconds * 1000);
      const t1 = performance.now(), c1 = cpuSeconds(pid);
      return (100 * (c1 - c0)) / ((t1 - t0) / 1000);
    } finally {
      harness.kill("SIGKILL");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const on = await measure(true);
const off = await measure(false);
const share = on - off;
console.log(`cat on (${mode}${fullscreen ? ", fullscreen" : ""}, ${napping ? "napping" : idle ? "quiet session" : "busy session"}): ${on.toFixed(2)}% of a core over ${seconds} s; off: ${off.toFixed(2)}%`);
console.log(`the cat's own share: ${share.toFixed(2)}% (limit ${LIMIT}%)`);
process.exit(share > LIMIT ? 1 : 0);
