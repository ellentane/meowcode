// Adversarial renamer test: rename every binding to a name from a tiny pool
// so nearly every rename collides, then write the files. Run on a scratch
// checkout state, verify with verify.sh, then `git checkout -- src`.
//
//   bun stress.js <file...>
import fs from "node:fs";
import { ModuleModel } from "./model.js";
import { emit, stringFingerprint } from "./lib.js";
import { propFingerprint } from "./fingerprint.js";

const POOL = ["value", "item", "data", "result", "index", "options", "error", "node", "state", "props"];
let n = 0, failed = 0;
for (const f of process.argv.slice(2)) {
  try {
    const code = fs.readFileSync(f, "utf8");
    const m = new ModuleModel(code, f);
    const s0 = stringFingerprint(m.ast).join("\0"), p0 = propFingerprint(m.ast).join("\0");
    let i = 0;
    for (const b of m.binds) {
      if (b.scope === null || b.frozen) continue;
      if (b.kind === "module") continue; // import bindings keep their imported names here
      m.rename(b, POOL[i++ % POOL.length]);
      n++;
    }
    const out = emit(m.ast);
    const { parseFile } = await import("./lib.js");
    const a2 = parseFile(out, f);
    if (stringFingerprint(a2).join("\0") !== s0) throw new Error("string fingerprint changed");
    if (propFingerprint(a2).join("\0") !== p0) throw new Error("property fingerprint changed");
    fs.writeFileSync(f, out);
  } catch (e) {
    failed++;
    console.error("FAIL", f, e.message);
  }
}
console.log(`stress: ${n} renames, ${failed} failed`);
