// The names a named tree gave each module's bindings, by binding: what `fork names --export-map`
// records in a names map (stages/names-map.js).
//
//   bun map-names.js <pristine> <named> <pairs.json> <outDir> <rel...>
//
// <rel> is a module of the pristine tree, pairs.json says where the named tree holds it. Naming
// only renames (apply.js, exports.js) and moves files (move.js), so both parse to the same tree
// and ModuleModel lists their bindings in the same order: a binding is its index in that list,
// the key apply.js replays the map by (plan.js applyExact). Per module the result is that list
// run-length coded: a number skips that many bindings that keep their name, a string is the next
// binding's new name. A module whose bindings don't line up fails (FAIL on stderr, exit 1).
import fs from "node:fs";
import path from "node:path";
import { ModuleModel } from "../../deminify/model.js";

const bindsOf = (root, rel) => new ModuleModel(fs.readFileSync(path.join(root, rel), "utf8"), rel).binds.filter((b) => b.scope !== null);

export function encode(before, after) {
  const out = [];
  let skip = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] === after[i]) { skip++; continue; }
    if (skip) out.push(skip);
    skip = 0;
    out.push(after[i]);
  }
  return out;
}

if (import.meta.main) {
  const [P, N, PAIRS, OUT, ...rels] = process.argv.slice(2);
  const pairs = JSON.parse(fs.readFileSync(PAIRS, "utf8"));
  const parts = {};
  let failed = 0;
  for (const rel of rels) {
    try {
      const a = bindsOf(P, rel), b = bindsOf(N, pairs[rel]);
      if (a.length !== b.length) throw new Error(`${a.length} bindings, ${b.length} in ${pairs[rel]}`);
      for (let i = 0; i < a.length; i++) {
        if (a[i].kind !== b[i].kind || a[i].top !== b[i].top) throw new Error(`binding #${i} is ${a[i].kind} here, ${b[i].kind} in ${pairs[rel]}`);
        if (a[i].frozen && a[i].name !== b[i].name) throw new Error(`binding #${i} can't be renamed (direct eval) but is`);
      }
      parts[rel] = encode(a.map((x) => x.name), b.map((x) => x.name));
    } catch (e) {
      failed++;
      console.error("FAIL", rel, e.message);
    }
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `${process.pid}-${Math.random().toString(36).slice(2)}.json`), JSON.stringify(parts));
  process.exit(failed ? 1 : 0);
}
