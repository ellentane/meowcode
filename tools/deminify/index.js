// Build the cross-module symbol index.
//
//   bun index.js [srcDir] [out.json]
//
// For each module: its exports (exported name -> local binding), static
// imports, re-exports, and every runtime load (import.meta.require / import())
// with the export names it reads. A runtime load whose result escapes (passed
// around, computed access, returned from a thunk) is "opaque": the target's
// exports cannot be renamed safely, so they are pinned.
import fs from "node:fs";
import path from "node:path";
import { listModules, parseFile, traverse, resolveSpec, isImportMetaRequire, SRC, writeJSON } from "./lib.js";
import { namespaceUse } from "./nsuse.js";

const dir = path.resolve(process.argv[2] ?? SRC);
const outFile = process.argv[3] ?? path.join(import.meta.dirname, "work/index.json");
const rel = (f) => path.relative(dir, f);

const modules = {};
const t0 = Date.now();
for (const file of listModules(dir)) {
  const code = fs.readFileSync(file, "utf8");
  const ast = parseFile(code, file);
  const m = { size: code.length, exports: {}, imports: [], reexports: [], loads: [], topBindings: 0 };
  const src = (s) => {
    const r = resolveSpec(s, file, dir);
    return r ? rel(r) : "pkg:" + s;
  };
  traverse(ast, {
    Program(p) { m.topBindings = Object.keys(p.scope.bindings).length; },
    ImportDeclaration(p) {
      const names = p.node.specifiers.map((s) =>
        s.type === "ImportSpecifier" ? [s.imported.name ?? s.imported.value, s.local.name]
          : s.type === "ImportDefaultSpecifier" ? ["default", s.local.name]
            : ["*", s.local.name]);
      m.imports.push({ from: src(p.node.source.value), names });
    },
    ExportNamedDeclaration(p) {
      const n = p.node;
      if (n.source) {
        m.reexports.push({ from: src(n.source.value), names: n.specifiers.map((s) => [s.local?.name ?? "*", s.exported.name ?? s.exported.value]) });
        return;
      }
      if (n.declaration) {
        const ids = Object.keys(p.get("declaration").getOuterBindingIdentifiers());
        for (const id of ids) m.exports[id] = id;
      }
      for (const s of n.specifiers) m.exports[s.exported.name ?? s.exported.value] = s.local.name;
    },
    ExportDefaultDeclaration(p) {
      const d = p.node.declaration;
      m.exports.default = d.id?.name ?? (d.type === "Identifier" ? d.name : null);
    },
    ExportAllDeclaration(p) { m.reexports.push({ from: src(p.node.source.value), names: [["*", "*"]] }); },
    CallExpression(p) {
      const n = p.node;
      const isReq = isImportMetaRequire(n);
      const isDyn = n.callee.type === "Import";
      if (!isReq && !isDyn) return;
      const arg = n.arguments[0];
      if (arg?.type !== "StringLiteral") { m.loads.push({ from: null, kind: isReq ? "require" : "import", opaque: true, use: "non-literal" }); return; }
      const u = namespaceUse(p);
      m.loads.push({ from: src(arg.value), via: isReq ? "require" : "import", names: u.names, opaque: u.opaque, use: u.kind, line: n.loc.start.line });
    },
    ImportExpression(p) { // babel 8 represents import() as ImportExpression
      const arg = p.node.source;
      if (arg?.type !== "StringLiteral") { m.loads.push({ from: null, via: "import", opaque: true, use: "non-literal" }); return; }
      const u = namespaceUse(p);
      m.loads.push({ from: src(arg.value), via: "import", names: u.names, opaque: u.opaque, use: u.kind, line: p.node.loc.start.line });
    },
  });
  modules[rel(file)] = m;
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
