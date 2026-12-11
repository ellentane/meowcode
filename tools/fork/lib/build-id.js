// The build id's hash. A build is a function of the upstream tree, the fork's own sources (with
// the overlay's, when there is one: lib/overlay.js) and the Bun that compiles it; its id hashes
// all of them, so an unchanged fork never rebuilds and any edit (committed or not) or Bun upgrade
// gets a new id.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { REPO } from "./run.js";
import { findOverlay, hashOverlay } from "./overlay.js";

export function forkHash(upstreamCommit, { repo = REPO, overlay = findOverlay() } = {}) {
  const h = crypto.createHash("sha256").update(upstreamCommit).update(Bun.version);
  const add = (dir, filter = () => true) => {
    const rec = (rel) => {
      for (const e of fs.readdirSync(path.join(repo, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const r = `${rel}/${e.name}`;
        if (e.isDirectory()) { if (!["node_modules", "work", "baseline", "snap"].includes(e.name)) rec(r); }
        else if (filter(r)) h.update(r).update(fs.readFileSync(path.join(repo, r)));
      }
    };
    rec(dir);
  };
  add("customize");
  add("tools/fork");
  add("tools/deminify", (r) => r.endsWith(".js"));
  hashOverlay(h, overlay);
  return h.digest("hex").slice(0, 8);
}
