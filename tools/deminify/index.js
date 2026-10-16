// Build the cross-module symbol index.
//
//   bun index.js [srcDir] [out.json]                  whole tree, one process
//   bun index.js --part <part-dir> <module...>         some modules (relative to DEMINIFY_SRC)
//   bun index.js --merge <part-dir>...                parts -> work/index.json; a later dir's
//                                                      part of a module wins (tools/fork runs the
//                                                      parts on every core, then merges)
//
// For each module: its exports (exported name -> local binding), static
// imports, re-exports, and every runtime load (import.meta.require / import())
// with the export names it reads. A runtime load whose result escapes (passed
// around, computed access, returned from a thunk) is "opaque": the target's
// exports cannot be renamed safely, so they are pinned.
import fs from "node:fs";
import path from "node:path";
import { listModules, SRC, WORK, writeJSON } from "./lib.js";
import { analyzeModule } from "./symbols.js";

const t0 = Date.now();
const mode = ["--part", "--merge"].includes(process.argv[2]) ? process.argv[2] : null;
const dir = mode ? SRC : path.resolve(process.argv[2] ?? SRC);
const rel = (f) => path.relative(dir, f);

const analyze = (file) => analyzeModule(file, dir, fs.readFileSync(file, "utf8"));

if (mode === "--part") {
  const [, , , partDir, ...mods] = process.argv;
  const out = {};
  for (const mod of mods) out[mod] = analyze(path.join(dir, mod));
  writeJSON(path.join(partDir, `${process.pid}-${Math.random().toString(36).slice(2)}.json`), out);
  process.exit(0);
}
const modules = {};
let outFile;
if (mode === "--merge") {
  outFile = path.join(WORK, "index.json");
  const parts = {};
  for (const partDir of process.argv.slice(3)) for (const f of fs.readdirSync(partDir)) Object.assign(parts, JSON.parse(fs.readFileSync(path.join(partDir, f), "utf8")));
  // same key order as a whole-tree run (listModules order): the index is byte-identical
  for (const file of listModules(dir)) {
    const m = parts[rel(file)];
    if (!m) throw new Error(`index part missing for ${rel(file)}`);
    modules[rel(file)] = m;
  }
} else {
  outFile = process.argv[3] ?? path.join(WORK, "index.json");
  for (const file of listModules(dir)) modules[rel(file)] = analyze(file);
}

// Consistency: every statically imported / runtime-read name must exist.
const problems = [];
const exportsOf = (mod, seen = new Set()) => {
  const m = modules[mod];
  if (!m || seen.has(mod)) return new Set();
  seen.add(mod);
  const s = new Set(Object.keys(m.exports));
  for (const r of m.reexports) {
    if (r.names[0][0] === "*" && r.names[0][1] === "*") for (const x of exportsOf(r.from, seen)) s.add(x);
    else for (const [, e] of r.names) s.add(e);
  }
  return s;
};
for (const [f, m] of Object.entries(modules)) {
  for (const imp of m.imports) {
    if (imp.from.startsWith("pkg:")) continue;
    if (!modules[imp.from]) { problems.push(`${f}: import from missing module ${imp.from}`); continue; }
    const ex = exportsOf(imp.from);
    for (const [name] of imp.names) if (name !== "*" && !ex.has(name)) problems.push(`${f}: ${imp.from} has no export ${name}`);
  }
  for (const l of m.loads) {
    if (!l.from || l.from.startsWith("pkg:")) continue;
    if (!modules[l.from]) { problems.push(`${f}: load of missing module ${l.from}`); continue; }
    const ex = exportsOf(l.from);
    for (const name of l.names) if (!ex.has(name)) problems.push(`${f}:${l.line} ${l.via} ${l.from} reads missing export ${name}`);
  }
}

writeJSON(outFile, { dir, modules, problems });
const all = Object.values(modules);
const loads = all.flatMap((m) => m.loads);
const byUse = {};
for (const l of loads) byUse[(l.via ?? l.kind) + ":" + l.use] = (byUse[(l.via ?? l.kind) + ":" + l.use] ?? 0) + 1;
console.log(JSON.stringify({
  modules: all.length,
  exports: all.reduce((a, m) => a + Object.keys(m.exports).length, 0),
  topBindings: all.reduce((a, m) => a + m.topBindings, 0),
  staticImportEdges: all.reduce((a, m) => a + m.imports.length, 0),
  reexports: all.reduce((a, m) => a + m.reexports.length, 0),
  loads: loads.length, byUse,
  problems: problems.length,
  secs: (Date.now() - t0) / 1000,
}, null, 1));
for (const p of problems.slice(0, 20)) console.log("PROBLEM", p);
