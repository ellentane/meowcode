// Phase 4/5 apply, step (a): write the chosen names into the code as pure
// local renames. Export and import specifier names stay as they are
// (`export { renderFoo as Lge }`, `import { Lge as renderFoo }`); exports.js
// renames those afterwards.
//
//   bun apply.js <module...>      (paths relative to src/)
//
// Per file: string and property fingerprints must be unchanged, output must
// reparse and be pure ASCII, and the module-level names must match what
// name.js published to importers.
import fs from "node:fs";
import path from "node:path";
import * as t from "@babel/types";
import { ModuleModel } from "./model.js";
import { SRC, WORK, readJSON, emit, parseFile, stringFingerprint, traverse , assertIndexFresh } from "./lib.js";
import { propFingerprint } from "./fingerprint.js";
import { finalTopNames, importDesired, applyLocals } from "./plan.js";

const index = readJSON(path.join(WORK, "index.json"));
if (!process.env.INDEX_CHECKED) assertIndexFresh(index); // drivers check once, then run batches
const nfile = (mod) => path.join(WORK, "names", mod.replaceAll("/", "__") + ".json");
const names = new Proxy({}, { get: (c, mod) => (c[mod] ??= readJSON(nfile(mod), null)) });

// `{ text: text }` / `{ text: text = 1 }` -> `{ text }` / `{ text = 1 }`
function reShorthand(ast) {
  traverse(ast, {
    ObjectProperty(p) {
      const n = p.node;
      if (n.computed || n.shorthand || !t.isIdentifier(n.key)) return;
      const v = t.isAssignmentPattern(n.value) && p.parentPath.isObjectPattern() ? n.value.left : n.value;
      if (t.isIdentifier(v) && v.name === n.key.name) n.shorthand = true;
    },
  });
}

let ok = 0, failed = 0, renamed = 0;
for (const mod of process.argv.slice(2)) {
  const file = path.join(SRC, mod);
  const n = names[mod];
  if (!n) continue;
  try {
    const code = fs.readFileSync(file, "utf8");
    const model = new ModuleModel(code, mod);
    const s0 = stringFingerprint(model.ast).join("\0");
    const p0 = propFingerprint(model.ast).join("\0");
    const before = new Map(model.binds.map((b) => [b, b.name]));
    const fin = finalTopNames(model, n.top ?? {});
    for (const [orig, name] of Object.entries(n.final ?? {})) {
      if (fin[orig] !== name) throw new Error(`module-level name drift: ${orig} -> ${fin[orig]} (published ${name})`);
    }
    for (const [b, desired] of importDesired(model, mod, names, index)) model.rename(b, desired);
    applyLocals(model, n.locals ?? {});
    for (const b of model.binds) if (before.get(b) !== b.name) renamed++;
    reShorthand(model.ast);
    const out = emit(model.ast);
    const ast2 = parseFile(out, mod);
    if (stringFingerprint(ast2).join("\0") !== s0) throw new Error("string fingerprint changed");
    if (propFingerprint(ast2).join("\0") !== p0) throw new Error("property fingerprint changed");
    fs.writeFileSync(file, out);
    ok++;
  } catch (e) {
    failed++;
    console.error("FAIL", mod, e.message);
  }
}
console.log(`apply: ${ok} ok, ${failed} failed, ${renamed} bindings renamed`);
process.exit(failed ? 1 : 0);
