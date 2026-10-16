// One module's entry in the symbol index (index.js): its exports (exported name -> local
// binding), static imports, re-exports, and every runtime load with the export names it reads.
// apply.js runs it on the AST it has just verified, so the index after renaming needs no second
// parse of the tree.
import path from "node:path";
import { parseFile, traverse, resolveSpec, isImportMetaRequire } from "./lib.js";
import { namespaceUse } from "./nsuse.js";

export function analyzeModule(file, dir, code, ast = parseFile(code, file)) {
  const rel = (f) => path.relative(dir, f);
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
  return m;
}
