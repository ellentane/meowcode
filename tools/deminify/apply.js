// Phase 4/5 apply, step (a): write the chosen names into the code as pure
// local renames. Export and import specifier names stay as they are
// (`export { renderFoo as Lge }`, `import { Lge as renderFoo }`); exports.js
// renames those afterwards.
//
//   bun apply.js <module...>      (paths relative to src/)
//
// With INDEX_PARTS=<dir>, it also writes each rewritten module's symbol-index entry there (as
// index.js --part would), from the AST it has just verified.
//
// A names file with `exact` (a names map's list, plan.js applyExact) sets those names as they
// are instead.
//
// Per file: string and property fingerprints must be unchanged, output must
// reparse and be pure ASCII, and the module-level names must match what
// name.js published to importers.
import fs from "node:fs";
import path from "node:path";
import * as t from "@babel/types";
import { ModuleModel } from "./model.js";
import { SRC, WORK, readJSON, writeJSON, emit, parseFile, eachNode, assertIndexFresh } from "./lib.js";
import { fingerprints } from "./fingerprint.js";
import { analyzeModule } from "./symbols.js";
import { finalTopNames, importDesired, applyLocals, applyExact } from "./plan.js";

const index = readJSON(path.join(WORK, "index.json"));
if (!process.env.INDEX_CHECKED) assertIndexFresh(index); // drivers check once, then run batches
const nfile = (mod) => path.join(WORK, "names", mod.replaceAll("/", "__") + ".json");
const names = new Proxy({}, { get: (c, mod) => (c[mod] ??= readJSON(nfile(mod), null)) });

// `{ text: text }` / `{ text: text = 1 }` -> `{ text }` / `{ text = 1 }`
function reShorthand(ast) {
  eachNode(ast, (n, parent) => {
    if (n.type !== "ObjectProperty" || n.computed || n.shorthand || !t.isIdentifier(n.key)) return;
    const v = t.isAssignmentPattern(n.value) && parent?.type === "ObjectPattern" ? n.value.left : n.value;
    if (t.isIdentifier(v) && v.name === n.key.name) n.shorthand = true;
  });
}

let ok = 0, failed = 0, renamed = 0;
const parts = {};
for (const mod of process.argv.slice(2)) {
  const file = path.join(SRC, mod);
  const n = names[mod];
  if (!n) continue;
  try {
    const code = fs.readFileSync(file, "utf8");
    const model = new ModuleModel(code, mod);
    const f0 = fingerprints(model.ast), s0 = f0.strings.join("\0"), p0 = f0.props.join("\0");
    const before = new Map(model.binds.map((b) => [b, b.name]));
    let imports = [];
    if (n.exact) applyExact(model, n.exact); // a names map's final names (tools/fork/stages/names-map.js)
    else {
      const carried = n.carried ? new Set(n.carried) : null;
      const fin = finalTopNames(model, n.top ?? {}, carried);
      for (const [orig, name] of Object.entries(n.final ?? {})) {
        if (fin[orig] !== name) throw new Error(`module-level name drift: ${orig} -> ${fin[orig]} (published ${name})`);
      }
      imports = importDesired(model, mod, names, index, carried);
      for (const [b, desired] of imports) model.rename(b, desired);
      applyLocals(model, n.locals ?? {}, carried);
    }
    for (const b of model.binds) if (before.get(b) !== b.name) renamed++;
    if (process.env.APPLIED_DIR) { // final names, keyed like work/names, for the next release's transfer
      const named = new Set(imports.map(([b]) => b));
      const applied = { top: {}, locals: {} };
      for (const b of model.binds) {
        if (b.key == null || b.scope === null) continue;
        if (b.top && b.kind !== "module") { if (n.top?.[before.get(b)]) applied.top[before.get(b)] = b.name; }
        else if (named.has(b) || (!b.top && n.locals?.[b.key])) applied.locals[b.key] = b.name;
      }
      fs.mkdirSync(process.env.APPLIED_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.APPLIED_DIR, mod.replaceAll("/", "__") + ".json"), JSON.stringify(applied));
    }
    reShorthand(model.ast);
    const out = emit(model.ast);
    const ast2 = parseFile(out, mod);
    const f2 = fingerprints(ast2);
    if (f2.strings.join("\0") !== s0) throw new Error("string fingerprint changed");
    if (f2.props.join("\0") !== p0) throw new Error("property fingerprint changed");
    fs.writeFileSync(file, out);
    if (process.env.INDEX_PARTS) parts[mod] = analyzeModule(file, SRC, out, ast2);
    ok++;
  } catch (e) {
    failed++;
    console.error("FAIL", mod, e.message);
  }
}
if (process.env.INDEX_PARTS) writeJSON(path.join(process.env.INDEX_PARTS, `${process.pid}-${Math.random().toString(36).slice(2)}.json`), parts);
console.log(`apply: ${ok} ok, ${failed} failed, ${renamed} bindings renamed`);
process.exit(failed ? 1 : 0);
