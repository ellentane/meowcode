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

const dir = path.resolve(process.argv[2] ?? SRC);
const outFile = process.argv[3] ?? path.join(import.meta.dirname, "work/index.json");
const rel = (f) => path.relative(dir, f);

// Names read from a runtime-loaded namespace at `p` (the load expression).
// Returns { names: [...], opaque: bool, kind }.
function namespaceUse(p) {
  let cur = p;
  // `await import(x)` -> look at the await
  if (cur.parentPath.isAwaitExpression()) cur = cur.parentPath;
  // `(0, import.meta.require)(x)` style wrappers do not occur; parens are not nodes.
  const parent = cur.parentPath;
  const names = [];
  if (parent.isMemberExpression({ object: cur.node })) {
    if (parent.node.computed) {
      return parent.node.property.type === "StringLiteral"
        ? { names: [parent.node.property.value], opaque: false, kind: "member-str" }
        : { names, opaque: true, kind: "member-computed" };
    }
    const prop = parent.node.property.name;
    // import(x).then(ns => ...) / .then(({a, b}) => ...)
    if (prop === "then" && !isImportMetaRequire(p.node)) {
      const call = parent.parentPath;
      const fn = call.isCallExpression({ callee: parent.node }) ? call.get("arguments.0") : null;
      if (!fn?.isFunction()) return { names, opaque: true, kind: "then-nonfn" };
      const param = fn.get("params.0");
      if (!param?.node) return { names, opaque: false, kind: "then-noparam" };
      const r = patternUse(param);
      return { ...r, kind: "then-" + r.kind };
    }
    if ((prop === "catch" || prop === "finally") && !isImportMetaRequire(p.node)) {
      const call = parent.parentPath;
      return call.parentPath.isExpressionStatement()
        ? { names, opaque: false, kind: "side-effect-catch" }
        : { names, opaque: true, kind: "catch-chain" };
    }
    return { names: [prop], opaque: false, kind: "member" };
  }
  // const [{a}, b] = await Promise.all([import(x), import(y)])
  if (parent.isArrayExpression() && parent.parentPath.isCallExpression()
      && generateCallee(parent.parentPath.node.callee) === "Promise.all") {
    const idx = parent.node.elements.indexOf(cur.node);
    let call = parent.parentPath;
    if (call.parentPath.isAwaitExpression()) call = call.parentPath;
    const decl = call.parentPath;
    const pat = decl.isVariableDeclarator({ init: call.node }) ? decl.get("id")
      : decl.isAssignmentExpression({ right: call.node }) ? decl.get("left") : null;
    if (pat?.isArrayPattern()) {
      const el = pat.get("elements." + idx);
      if (!el?.node) return { names, opaque: false, kind: "all-skip" };
      const r = patternUse(el);
      return { ...r, kind: "all-" + r.kind };
    }
    return { names, opaque: true, kind: "all-escapes" };
  }
  if (parent.isExpressionStatement() || (parent.isSequenceExpression() && parent.node.expressions.at(-1) !== cur.node)) {
    return { names, opaque: false, kind: "side-effect" };
  }
  let target = null;
  if (parent.isVariableDeclarator({ init: cur.node })) target = parent.get("id");
  else if (parent.isAssignmentExpression({ right: cur.node }) && parent.node.operator === "=") target = parent.get("left");
  if (target) return patternUse(target);
  return { names, opaque: true, kind: "escapes:" + parent.node.type };
}

const PROMISE_METHODS = new Set(["then", "catch", "finally"]);

function generateCallee(n) {
  return n.type === "MemberExpression" && !n.computed && n.object.type === "Identifier"
    ? n.object.name + "." + n.property.name : null;
}

// Names read through a binding pattern that receives a namespace object.
function patternUse(target) {
  const names = [];
  if (target?.isObjectPattern()) {
    for (const prop of target.node.properties) {
      if (prop.type !== "ObjectProperty" || prop.computed) return { names, opaque: true, kind: "destructure-rest" };
      names.push(prop.key.type === "Identifier" ? prop.key.name : prop.key.value);
    }
    return { names, opaque: false, kind: "destructure" };
  }
  if (target?.isIdentifier()) {
    const binding = target.scope.getBinding(target.node.name);
    if (!binding) return { names, opaque: true, kind: "assign-global" };
    for (const ref of binding.referencePaths) {
      const rp = ref.parentPath;
      // a promise of a namespace (`r = import(x); r.then(...)`): give up
      if (rp.isMemberExpression({ object: ref.node }) && !rp.node.computed && PROMISE_METHODS.has(rp.node.property.name)) return { names, opaque: true, kind: "var-promise" };
      if (rp.isMemberExpression({ object: ref.node }) && !rp.node.computed) names.push(rp.node.property.name);
      else if (rp.isMemberExpression({ object: ref.node }) && rp.node.property.type === "StringLiteral") names.push(rp.node.property.value);
      else return { names, opaque: true, kind: "var-escapes" };
    }
    // the namespace var may also be assigned elsewhere (lazy init); those
    // other assignments are themselves load sites and get analysed on their own
    return { names: [...new Set(names)], opaque: false, kind: "var" };
  }
  return { names, opaque: true, kind: "pattern:" + target?.node?.type };
}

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
