// Process helpers shared by the stages.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const REPO = path.resolve(import.meta.dirname, "../../..");
export const DEMINIFY = path.join(REPO, "tools/deminify");
// the babel toolchain lives with the deminify tools; scripts that import it bare need NODE_PATH
export const NODE_PATH = path.join(DEMINIFY, "node_modules");

const t0 = Date.now();
export const log = (...a) => console.log(`[fork ${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? REPO, env: { ...process.env, NODE_PATH, ...opts.env }, input: opts.input,
    timeout: opts.timeout, maxBuffer: 1 << 30, stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
  });
  const out = { status: r.status ?? (r.signal ? 128 : 1), stdout: r.stdout?.toString() ?? "", stderr: r.stderr?.toString() ?? "" };
  if (out.status !== 0 && !opts.allowFail) {
    const tail = (out.stderr || out.stdout).trim().split("\n").slice(-8).join("\n");
    throw new Error(`${path.basename(cmd)} ${args.slice(0, 3).map((a) => path.basename(String(a))).join(" ")} failed (${out.status})${tail ? `:\n${tail}` : ""}`);
  }
  return out;
}
export const git = (args, opts = {}) => sh("git", args, opts).stdout.trim();

// Run `bun <script> ...pre <files...>` over many files in parallel batches: small files 40 per
// process, big ones alone (the babel passes are memory-hungry on the multi-MB modules).
export function overFiles(script, pre, root, rels, opts = {}) {
  const sized = rels.map((r) => [fs.statSync(path.join(root, r)).size, r]);
  const small = sized.filter(([s]) => s < 1_500_000).map(([, r]) => r), big = sized.filter(([s]) => s >= 1_500_000).map(([, r]) => r);
  let failed = 0;
  const xargs = (list, n, p, smol) => {
    if (!list.length) return;
    const r = sh("sh", ["-c", `xargs -0 -P ${p} -n ${n} bun ${smol ? "--smol " : ""}"$0" "$@"`, script, ...pre],
      { input: Buffer.from(list.join("\0")), cwd: opts.cwd ?? root, env: opts.env, allowFail: true });
    if (r.status !== 0) { failed++; if (opts.onError) opts.onError(r); }
  };
  xargs(small, 40, 14, true);
  xargs(big, 1, 3, false);
  if (failed && !opts.allowFail) throw new Error(`${path.basename(script)} failed on some files`);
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
