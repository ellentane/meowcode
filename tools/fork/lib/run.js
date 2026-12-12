// Process helpers shared by the stages.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const REPO = path.resolve(import.meta.dirname, "../../..");
export const DEMINIFY = path.join(REPO, "tools/deminify");
// the babel toolchain lives with the deminify tools; scripts that import it bare need NODE_PATH
export const NODE_PATH = path.join(DEMINIFY, "node_modules");

// a stage run in a child process (customize) logs on its parent's clock
export const LOG_T0 = Number(process.env.MEOWCODE_FORK_LOG_T0) || Date.now();
export const log = (...a) => console.log(`[fork ${((Date.now() - LOG_T0) / 1000).toFixed(0)}s]`, ...a);

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? REPO, env: { ...process.env, NODE_PATH, ...opts.env }, input: opts.input,
    timeout: opts.timeout, maxBuffer: 1 << 30, stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
  });
  const out = { status: r.status ?? (r.signal ? 128 : 1), signal: r.signal ?? null, stdout: r.stdout?.toString() ?? "", stderr: r.stderr?.toString() ?? "" };
  if (out.status !== 0 && !opts.allowFail) {
    const tail = (out.stderr || out.stdout).trim().split("\n").slice(-8).join("\n");
    throw new Error(`${path.basename(cmd)} ${args.slice(0, 3).map((a) => path.basename(String(a))).join(" ")} failed (${out.status})${tail ? `:\n${tail}` : ""}`);
  }
  return out;
}
export const git = (args, opts = {}) => sh("git", args, opts).stdout.trim();

// Run `bun <script> ...pre <files...>` over many files on every core: small files 40 per process,
// big ones alone and at most 3 at a time (the babel passes are memory-hungry on the multi-MB
// modules). Largest work starts first, so a big module never runs alone at the end.
const BIG = 1_500_000;
export async function overFiles(script, pre, root, rels, opts = {}) {
  const sized = rels.map((r) => [fs.statSync(path.join(root, r)).size, r]).sort((a, b) => b[0] - a[0]);
  const queue = sized.filter(([s]) => s >= BIG).map(([, r]) => ({ files: [r], big: true }));
  const small = sized.filter(([s]) => s < BIG).map(([, r]) => r);
  for (let i = 0; i < small.length; i += 40) queue.push({ files: small.slice(i, i + 40), big: false });
  const slots = Math.max(2, os.availableParallelism());
  let running = 0, bigRunning = 0, failed = 0, firstError = "";
  const env = { ...process.env, NODE_PATH, ...opts.env };
  await new Promise((done, fail) => {
    const next = () => {
      if (!queue.length && !running) return done();
      while (running < slots && queue.length) {
        const i = queue.findIndex((b) => !b.big || bigRunning < 3);
        if (i < 0) break;
        const [b] = queue.splice(i, 1);
        running++; if (b.big) bigRunning++;
        const child = Bun.spawn(["bun", ...(b.big ? [] : ["--smol"]), script, ...pre, ...b.files], { cwd: opts.cwd ?? root, env, stdout: "pipe", stderr: "pipe" });
        Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(([stdout, stderr, status]) => {
          running--; if (b.big) bigRunning--;
          if (status !== 0) { failed++; firstError ||= (stderr || stdout).trim().split("\n").slice(-8).join("\n"); opts.onError?.({ status, stdout, stderr }); }
          next();
        }, fail);
      }
    };
    next();
  });
  if (failed && !opts.allowFail) throw new Error(`${path.basename(script)} failed on ${failed} batch(es)${firstError ? `:\n${firstError}` : ""}`);
  return failed;
}

export const readJSON = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
// atomic: readers (the TUI, a concurrent stage) never see a half-written file
export function writeJSON(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 1) + "\n");
  fs.renameSync(tmp, p);
}
