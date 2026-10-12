// Per-file index for name transfer: parse once, keep only what matching needs.
//   bun idx.js <root> <outDir> <rel...>      -> <outDir>/<rel>.json
// Specifier-like strings ("./x.js", "../y.md", "/$bunfs/root/z") compare equal whatever they
// point at: file layout differs between the trees being matched, the code does not.
// {rel, binds: [[key, name, kind, top]], stmts: [[h, hn, start, end, t0, t1, [declBind...]]],
//  tk: [tokenKeyHash...], tb: [bindIndex or -1...]}
// Bound names are masked: their token key is "$", and `tb` says which binding.
// h hashes the statement with bound names numbered by first occurrence and
// literals kept; hn is the same with literal values dropped. Imports and
// re-exports are not statements (their specifiers change every release).
import fs from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
const traverse = _traverse.default ?? _traverse;

const [ROOT, OUT, ...rels] = process.argv.slice(2);
const opts = { sourceType: "module", tokens: true, allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
  allowImportExportEverywhere: true, allowUndeclaredExports: true, errorRecovery: false,
  plugins: ["jsx", "importAttributes", "explicitResourceManagement", "decorators", "importMeta", "topLevelAwait"] };
// babel 8 labels template chunks "...`" / "...${"; babel 7 "template"
const LIT = new Set(["string", "template", "templateNonTail", "templateTail", "...`", "...${", "regexp", "jsxText", "num", "bigint", "decimal"]);
const SPEC = /^(?:\.\.?\/|\/\$bunfs\/root\/)/;
const keyHash = (s) => Bun.hash.xxHash32(s) | 0;
const strHash = (s) => Bun.hash(s).toString(36);
const MASK = keyHash("$");

for (const rel of rels) {
  const out = path.join(OUT, rel + ".json");
  let ast;
  try { ast = parse(fs.readFileSync(path.join(ROOT, rel), "utf8"), opts); } catch (e) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ rel, error: String(e.message).slice(0, 200) }));
    continue;
  }
  const bindIx = new Map(), binds = [], tokBind = new Map(), shorthand = new Map(), labels = new Set();
  let program;
  const bindOf = (b) => {
    let i = bindIx.get(b);
    if (i === undefined) { i = binds.length; bindIx.set(b, i); binds.push([b.identifier.start, b.identifier.name, b.kind, b.scope === program ? 1 : 0]); }
    return i;
  };
  traverse(ast, {
    Program(p) { program = p.scope; },
    // statement labels are renamed by naming but are not scope bindings: compare them as "label"
    "LabeledStatement|BreakStatement|ContinueStatement"(p) { if (p.node.label) labels.add(p.node.label.start); },
    // naming turns `{ text: e }` into `{ text }`: index both as `text : $n` so they hash alike
    ObjectProperty(p) { const n = p.node; if (n.shorthand && !n.computed && n.key.type === "Identifier") shorthand.set(n.key.start, n.key.name); },
    "Identifier|JSXIdentifier"(p) {
      const b = p.scope.getBinding(p.node.name);
      if (!b) return;
      if (p.isIdentifier() ? !(p.isReferencedIdentifier() || p.isBindingIdentifier()) : !p.isReferencedIdentifier()) return;
      tokBind.set(p.node.start, bindOf(b));
    },
  });
  const toks = ast.tokens, tk = [], tb = [], stmts = [];
  let dump; // IDX_DUMP=1: keep each statement's normalized token text (debugging hash mismatches)
  let ti = 0;
  for (const st of ast.program.body) {
    const skip = st.type === "ImportDeclaration" || st.type === "ExportAllDeclaration" || (st.type === "ExportNamedDeclaration" && !st.declaration);
    while (ti < toks.length && toks[ti].start < st.start) ti++;
    const t0 = tk.length, num = new Map(), full = [], lit = [];
    for (; ti < toks.length && toks[ti].start < st.end; ti++) {
      if (skip) continue;
      const t = toks[ti], k = t.type.label ?? t.type;
      if (k === "CommentLine" || k === "CommentBlock") continue;
      // a label shares its name with whatever variable is in scope; it is never that variable
      const b = (k === "name" || k === "jsxName") && !labels.has(t.start) ? tokBind.get(t.start) : undefined;
      if (b !== undefined) {
        const key = shorthand.get(t.start);
        if (key !== undefined) for (const v of [key, ":"]) { full.push(v); lit.push(v); tk.push(keyHash(v)); tb.push(-1); }
        if (!num.has(b)) num.set(b, num.size);
        const v = "$" + num.get(b);
        full.push(v); lit.push(v); tk.push(MASK); tb.push(b);
      } else if (labels.has(t.start)) {
        full.push("label"); lit.push("label"); tk.push(keyHash("label")); tb.push(-1);
      } else if (LIT.has(k)) {
        // module specifiers name files whose layout differs between trees; assets keep their file name
        const v = k === "string" && SPEC.test(t.value) ? (/\.m?js$/.test(t.value) ? "spec" : `spec:${t.value.slice(t.value.lastIndexOf("/") + 1)}`) : k + ":" + JSON.stringify(t.value);
        full.push(v); lit.push(k); tk.push(keyHash(v)); tb.push(-1);
      } else {
        const v = t.value != null ? String(t.value) : k;
        full.push(v); lit.push(v); tk.push(keyHash(v)); tb.push(-1);
      }
    }
    if (skip) continue;
    const d = st.type === "ExportNamedDeclaration" || st.type === "ExportDefaultDeclaration" ? st.declaration : st;
    const decl = [];
    const declId = (id) => { const b = id && tokBind.get(id.start); if (b !== undefined) decl.push(b); };
    if (d?.id) declId(d.id);
    for (const x of d?.declarations ?? []) if (x.id.type === "Identifier") declId(x.id);
    stmts.push([strHash(full.join(" ")), strHash(lit.join(" ")), st.start, st.end, t0, tk.length, decl]);
    if (process.env.IDX_DUMP) (dump ??= []).push(full);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ rel, binds, stmts, tk, tb, ...(dump && { dump }) }));
}
