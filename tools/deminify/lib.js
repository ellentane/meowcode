// Shared helpers for the deminify pipeline.
import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import _generate from "@babel/generator";
import * as t from "@babel/types";
import fs from "node:fs";
import path from "node:path";

export const traverse = _traverse.default ?? _traverse;
export const generate = _generate.default ?? _generate;

export const ROOT = path.resolve(import.meta.dirname, "../..");
// DEMINIFY_SRC / DEMINIFY_WORK run the tools on any tree in place (tools/fork names stage)
export const SRC = path.resolve(process.env.DEMINIFY_SRC ?? path.join(ROOT, "src"));
export const WORK = path.resolve(process.env.DEMINIFY_WORK ?? path.join(ROOT, "tools/deminify/work"));

// Every JS module of the program: chunks, the entry, and the hand-written
// helpers. Hand-written files are parsed (they import chunks) but never
// rewritten by the LLM passes.
export const HANDWRITTEN = new Set(["meow-mascot.js", "cell-segmenter.js"]);

export function listModules(dir = SRC) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(p);
      } else if (/\.(m?js)$/.test(e.name) || (d === dir && e.name === "cli")) {
        // vendored minified third-party bundles shipped as assets
        if (/\.min\.js$|\.generated\.min\.js$/.test(e.name)) continue;
        out.push(p);
      }
    }
  };
  walk(dir);
  return out.sort();
}

export function parseFile(code, file = "") {
  return parse(code, {
    sourceType: "module",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
    allowImportExportEverywhere: true,
    allowUndeclaredExports: true,
    errorRecovery: false,
    sourceFilename: file,
    plugins: ["jsx", "importAttributes", "explicitResourceManagement", "decorators", "importMeta", "topLevelAwait"].filter(Boolean),
  });
}

// Fingerprint of every string-like constant in the file. Renaming passes
// must leave it unchanged (file-renaming passes map path strings first).
export { stringFingerprint } from "./fingerprint.js";

// Resolve an import specifier string to a module path under `dir`.
export function resolveSpec(spec, fromFile, dir = SRC) {
  if (spec.startsWith("/")) return spec.startsWith(dir) ? spec : null;
  if (spec.startsWith("./") || spec.startsWith("../")) return path.resolve(path.dirname(fromFile), spec);
  return null; // bare: builtin or package
}

// fn(node, parent) for every node under `node`, pre-order, without @babel/traverse (which builds
// a NodePath per node, seconds on the multi-MB modules): for passes that need no scopes.
export function eachNode(node, fn, parent = null) {
  fn(node, parent);
  for (const k of t.VISITOR_KEYS[node.type] ?? []) {
    const v = node[k];
    if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") eachNode(c, fn, node); }
    else if (v && typeof v.type === "string") eachNode(v, fn, node);
  }
}

export function isImportMetaRequire(node) {
  return node?.type === "CallExpression"
    && node.callee.type === "MemberExpression"
    && node.callee.object.type === "MetaProperty"
    && node.callee.object.meta.name === "import"
    && node.callee.property.name === "require";
}

export function readJSON(p, dflt) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return dflt; }
}
export function writeJSON(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 1));
}

// Bun reads files carrying the `// @bun` pragma as Latin-1, so emitted code
// must stay pure ASCII. Literals keep their raw (already ASCII) text; the only
// non-ASCII the generator produces is decoded identifier names, which are
// valid as \u{...} escapes.
export function asciiOnly(code) {
  return code.replace(/[^\x00-\x7f]/gu, (c) => "\\u{" + c.codePointAt(0).toString(16) + "}");
}

export function emit(ast) {
  return asciiOnly(generate(ast, { comments: true, compact: false, jsescOption: { minimal: true } }).code);
}

// Refuse to work from an index built for a different state of src/.
export function assertIndexFresh(index, dir = SRC) {
  let stale = 0;
  for (const [mod, m] of Object.entries(index.modules)) {
    let size = -1;
    try { size = fs.readFileSync(path.join(dir, mod), "utf8").length; } catch {}
    if (size !== m.size) stale++;
  }
  if (stale) throw new Error(`work/index.json is stale for ${stale} modules: rerun \`bun index.js\``);
}
