// What the verify stage's test suite reads that a build id does not cover. A build id hashes the
// upstream tree, customize/, tools/fork, tools/deminify and Bun, so a change to the tests alone
// keeps the id, and a verified id would be reused without running them. The suite's own inputs
// are hashed apart and stored with the verified id; when they differ, the build is verified
// again (stages/verify.js), its customize and build reused.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { REPO } from "./run.js";

// the test files and fixtures, the pty harness the TUI tests drive, the router-eval replay a
// test imports, the dependencies the suite resolves, and bun's config (the test preload)
export const SUITE_INPUTS = ["test", "scripts", "tools/router-eval", "package.json", "bun.lock", "bunfig.toml"];

export function suiteHash(root = REPO, inputs = SUITE_INPUTS) {
  const h = crypto.createHash("sha256");
  const add = (rel) => {
    const abs = path.join(root, rel);
    let st;
    try { st = fs.statSync(abs); } catch { return; }
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(abs).sort()) if (e !== "node_modules") add(`${rel}/${e}`);
    } else h.update(rel).update("\0").update(fs.readFileSync(abs)).update("\0");
  };
  for (const rel of inputs) add(rel);
  return h.digest("hex").slice(0, 16);
}

// What a build id still needs. `verified` is state.verified[id]: { at, tests }, or an older bare
// timestamp, whose suite is unknown. `artifacts`: its binary, tree and touched list all exist.
//   "build"  customize, build and verify (never verified, or its artifacts are gone)
//   "tests"  verify again: the suite changed since this build was verified
//   "none"   reuse it as it is
export function reuseDecision({ verified, artifacts, tests }) {
  if (!verified || !artifacts) return "build";
  const recorded = typeof verified === "object" ? verified.tests : null;
  return recorded && recorded === tests ? "none" : "tests";
}
