// Phase 4 apply, step (b): rename each export to its (already final) local
// name and respell it everywhere it is used: import specifiers, and the
// member reads / destructuring keys of runtime-loaded namespaces.
//
//   bun exports.js                    whole tree, one process; edits text in place
//   bun exports.js --plan             only decide the renames (work/export-renames.json)
//   bun exports.js --files <mod...>   only edit these modules, by that plan (tools/fork runs
//                                     the plan once, then the edits on every core)
//
// Exports of modules reached by an opaque runtime load (namespace escapes
// where we cannot follow it, e.g. `load: () => import(x)` command thunks)
// keep their names, as do `default` exports. Edits are token splices, so
// everything else in each file stays byte-identical.
import fs from "node:fs";
import path from "node:path";
import { listModules, parseFile, traverse, resolveSpec, isImportMetaRequire, SRC, WORK, readJSON, writeJSON, assertIndexFresh } from "./lib.js";
import { namespaceUse } from "./nsuse.js";

const mode = ["--plan", "--files"].includes(process.argv[2]) ? process.argv[2] : null;
const PLAN = path.join(WORK, "export-renames.json");
const DYNAMIC = path.join(WORK, "export-dynamic.json"); // modules that load a renamed one at runtime

// module -> Map(oldExportName -> newExportName), from the index
function plan() {
  const index = readJSON(path.join(WORK, "index.json"));
  assertIndexFresh(index);
  const M = index.modules;
  const pinned = new Set();
  for (const m of Object.values(M)) for (const l of m.loads) if (l.opaque && l.from && M[l.from]) pinned.add(l.from);
  // reached through `import * as` or `export ... from`, which the edits below don't respell
  for (const m of Object.values(M)) {
    for (const i of m.imports) if (i.names.some(([n]) => n === "*") && M[i.from]) pinned.add(i.from);
    for (const r of m.reexports) if (M[r.from]) pinned.add(r.from);
  }
  const renames = {};
  let nRen = 0, nPinned = 0;
  for (const [mod, m] of Object.entries(M)) {
    const map = new Map();
    const used = new Set(Object.keys(m.exports));
    for (const [exp, local] of Object.entries(m.exports)) {
      if (exp === "default" || !local || exp === local) continue;
      if (pinned.has(mod)) { nPinned++; continue; }
      if (used.has(local)) continue; // would clash with another export name
      used.delete(exp);
      used.add(local);
      map.set(exp, local);
      nRen++;
    }
    if (map.size) renames[mod] = map;
  }
  writeJSON(PLAN, Object.fromEntries(Object.entries(renames).map(([k, v]) => [k, Object.fromEntries(v)])));
  const dynamic = Object.entries(M).filter(([, m]) => m.loads.some((l) => l.from && renames[l.from])).map(([mod]) => mod);
  writeJSON(DYNAMIC, dynamic);
  console.log(`exports: ${nRen} exports to rename (${nPinned} kept: opaque loads), ${dynamic.length} module(s) load a renamed one at runtime`);
  return { renames, dynamic };
}

const { renames, dynamic } = mode === "--files"
  ? { renames: Object.fromEntries(Object.entries(readJSON(PLAN)).map(([mod, map]) => [mod, new Map(Object.entries(map))])), dynamic: readJSON(DYNAMIC, []) }
  : plan();
const loadsRenamed = new Set(dynamic);
if (mode === "--plan") process.exit(0);

let files = 0, edits = 0;
for (const file of mode === "--files" ? process.argv.slice(3).map((m) => path.join(SRC, m)) : listModules()) {
  const mod = path.relative(SRC, file);
  const code = fs.readFileSync(file, "utf8");
  if (!/export|import/.test(code)) continue;
  const ast = parseFile(code, file);
  const ed = []; // [start, end, text]
  const depOf = (spec) => { const r = resolveSpec(spec, file); return r ? path.relative(SRC, r) : null; };
  const own = renames[mod];
  // import and export specifiers only occur in top-level declarations: no tree walk needed
  for (const st of ast.program.body) {
    if (st.type === "ExportNamedDeclaration" && !st.source && own) {
      for (const sp of st.specifiers) {
        if (sp.type !== "ExportSpecifier") continue;
        const { local, exported } = sp;
        const nu = own.get(exported.name ?? exported.value);
        if (!nu) continue;
        if (nu === local.name) ed.push([sp.start, sp.end, nu]);
        else if (exported.start === local.start) ed.push([sp.start, sp.end, `${local.name} as ${nu}`]); // shorthand
        else ed.push([exported.start, exported.end, nu]);
      }
    } else if (st.type === "ImportDeclaration") {
      const map = renames[depOf(st.source.value)];
      if (!map) continue;
      for (const sp of st.specifiers) {
        if (sp.type !== "ImportSpecifier") continue;
        const { imported, local } = sp;
        const nu = map.get(imported.name ?? imported.value);
        if (!nu) continue;
        if (nu === local.name) ed.push([sp.start, sp.end, nu]);
        else if (imported.start === local.start) ed.push([sp.start, sp.end, `${nu} as ${local.name}`]); // shorthand
        else ed.push([imported.start, imported.end, nu]);
      }
    }
  }
  // what a runtime load reads off the module it loads needs scopes: only where one loads a renamed module
  if (loadsRenamed.has(mod)) traverse(ast, {
    "CallExpression|ImportExpression"(p) {
      const n = p.node;
      let src = null;
      if (n.type === "ImportExpression") src = n.source;
      else if (isImportMetaRequire(n) || n.callee.type === "Import") src = n.arguments[0];
      if (src?.type !== "StringLiteral") return;
      const map = renames[depOf(src.value)];
      if (!map) return;
      const u = namespaceUse(p);
      if (u.opaque) throw new Error(`${mod}: opaque load of renamed module ${depOf(src.value)}`);
      for (const s of u.sites) {
        const old = s.node.type === "Identifier" ? s.node.name : s.node.value;
        const nu = map.get(old);
        if (!nu) continue;
        if (s.role === "key" && s.prop.shorthand) ed.push([s.prop.key.start, s.prop.key.start, nu + ": "]);
        else ed.push([s.node.start, s.node.end, nu]);
      }
    },
  });
  if (!ed.length) continue;
  // dedupe (a namespace var's reads are reached from each of its load sites)
  const seen = new Set();
  const uniq = ed.filter(([a, b]) => { const k = a + ":" + b; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => y[0] - x[0]);
  for (let i = 1; i < uniq.length; i++) {
    if (uniq[i][1] > uniq[i - 1][0]) throw new Error(`${mod}: overlapping edits at ${uniq[i][0]}`);
  }
  let out = code;
  for (const [a, b, s] of uniq) out = out.slice(0, a) + s + out.slice(b);
  parseFile(out, file);
  fs.writeFileSync(file, out);
  files++;
  edits += uniq.length;
}
if (!mode) console.log(`exports: ${edits} edits in ${files} files`);
