// Naming coverage per module; re-queue modules with gaps.
//
//   bun coverage.js            report
//   bun coverage.js --requeue  also clear done flags where coverage < 97%,
//                              so the next name.js run asks only for the gaps
import fs from "node:fs";
import path from "node:path";
import { ModuleModel } from "./model.js";
import { SRC, WORK, readJSON, writeJSON } from "./lib.js";

const requeue = process.argv.includes("--requeue");
const dir = path.join(WORK, "names");
let tot = 0, named = 0, requeued = 0;
const worst = [];
for (const f of fs.readdirSync(dir)) {
  const n = readJSON(path.join(dir, f));
  const mod = f.replace(/\.json$/, "").replaceAll("__", "/");
  const model = new ModuleModel(fs.readFileSync(path.join(SRC, mod), "utf8"), mod);
  let t = 0, k = 0;
  for (const b of model.binds) {
    if (b.scope === null || b.frozen || b.kind === "module") continue;
    t++;
    if (b.top ? n.top[b.orig] : n.locals[b.key]) k++;
  }
  tot += t; named += k;
  const cov = t ? k / t : 1;
  worst.push([cov, t - k, mod]);
  if (requeue && cov < 0.97 && n.done.L) {
    n.done.T = n.done.L = false;
    writeJSON(path.join(dir, f), n);
    requeued++;
  }
}
worst.sort((a, b) => b[1] - a[1]);
console.log(`coverage: ${named}/${tot} bindings named (${(100 * named / tot).toFixed(2)}%), ${requeued} modules requeued`);
for (const [c, miss, m] of worst.slice(0, 10)) console.log(`  ${m}: ${(100 * c).toFixed(1)}% (${miss} unnamed)`);
