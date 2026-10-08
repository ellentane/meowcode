// Phase 6b: tidy the src/ root after files.js.
//
//   bun layout.js
//
// - Data assets (*.md, *.zst, *.txt, fonts, ...) move to src/assets/. They are
//   only ever referenced by absolute path string (readAssetFile* uses an
//   absolute path as-is), so a path rewrite is enough. Assets also referenced
//   relatively (the native .node addons) stay put.
// - Root modules whose only self-location is the `import.meta.dirname`
//   fallback base passed to readAssetFile* move to their proposed directory;
//   modules that really resolve files relative to themselves stay in src/.
// References are rewritten as `<src>/<old>` followed by a quote, in every JS
// file of the program; chunk-map.json is updated to the new locations.
import fs from "node:fs";
import path from "node:path";
import { listModules, parseFile, traverse, SRC, ROOT, WORK, readJSON, writeJSON } from "./lib.js";

const MAP = path.join(ROOT, "tools/deminify/chunk-map.json");
const chunkMap = readJSON(MAP);
const proposed = readJSON(path.join(WORK, "paths.json"));
const programFiles = [...new Set([...listModules(), path.join(SRC, "audio-capture.js"), path.join(SRC, "clipboard-napi.js")])];
const texts = new Map(programFiles.map((f) => [f, fs.readFileSync(f, "utf8")]));
const count = (needle) => { let n = 0; for (const c of texts.values()) n += c.split(needle).length - 1; return n; };

const moves = {}; // old rel -> new rel
// 1. assets
for (const f of fs.readdirSync(SRC)) {
  const p = path.join(SRC, f);
  if (!fs.statSync(p).isFile() || f.endsWith(".js") || f === "cli" || f.endsWith(".mjs")) continue;
  const all = count(f), abs = count(path.join(SRC, f));
  if (all && all === abs) moves[f] = "assets/" + f;
}
// 2. root modules that only use dirname as the asset-reader fallback
const SELF = /import\.meta\.(url|dir|dirname|path|filename|file)\b|__dirname|__filename/;
const byNew = Object.fromEntries(Object.entries(chunkMap).map(([o, n]) => [n, o]));
const taken = new Set();
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else taken.add(path.relative(SRC, p)); } };
walk(SRC);
for (const [rel, old] of Object.entries(byNew)) {
  if (rel.includes("/")) continue;
  const code = texts.get(path.join(SRC, rel));
  if (!SELF.test(code)) continue;
  let onlyAssetBase = true;
  traverse(parseFile(code, rel), {
    MetaProperty(p) {
      const mem = p.parentPath;
      if (!mem.isMemberExpression() || mem.node.property.name === "require") return;
      const call = mem.parentPath;
      if (!(call.isCallExpression() && call.node.arguments[1] === mem.node && /^readAsset/.test(call.node.callee.name ?? ""))) onlyAssetBase = false;
    },
    Identifier(p) { if (/^__(dirname|filename)$/.test(p.node.name) && !p.scope.getBinding(p.node.name)) onlyAssetBase = false; },
  });
  if (!onlyAssetBase || !proposed[old]?.includes("/")) continue;
  let q = proposed[old].toLowerCase(), i = 2;
  while (taken.has(q)) q = proposed[old].replace(/\.js$/, `-${i++}.js`);
  taken.add(q);
  moves[rel] = q;
}

// rewrite absolute references
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const re = new RegExp(esc(SRC + "/") + "(" + Object.keys(moves).map(esc).join("|") + ")(?=[\"'`])", "g");
let refs = 0;
for (const [f, code] of texts) {
  const out = code.replace(re, (all, name) => { refs++; return SRC + "/" + moves[name]; });
  if (out !== code) fs.writeFileSync(f, out);
}
// moved modules: re-resolve their own relative import specifiers
for (const [from, to] of Object.entries(moves)) {
  if (!to.endsWith(".js")) continue;
  const file = path.join(SRC, from);
  const code = fs.readFileSync(file, "utf8");
  const ed = [];
  traverse(parseFile(code, file), {
    "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(p) {
      const lit = p.node.source;
      if (!lit || !/^\.\.?\//.test(lit.value)) return;
      const target = path.relative(SRC, path.resolve(SRC, lit.value));
      let r = path.relative(path.dirname(path.join(SRC, to)), path.join(SRC, moves[target] ?? target));
      if (!r.startsWith(".")) r = "./" + r;
      ed.push([lit.start, lit.end, JSON.stringify(r)]);
    },
  });
  let out = code;
  for (const [a, b, t] of ed.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + t + out.slice(b);
  if (out !== code) fs.writeFileSync(file, out);
}
for (const [from, to] of Object.entries(moves)) {
  fs.mkdirSync(path.dirname(path.join(SRC, to)), { recursive: true });
  fs.renameSync(path.join(SRC, from), path.join(SRC, to));
}
for (const [o, n] of Object.entries(chunkMap)) if (moves[n]) chunkMap[o] = moves[n];
writeJSON(MAP, chunkMap);
const nAssets = Object.values(moves).filter((m) => m.startsWith("assets/")).length;
console.log(`layout: ${nAssets} assets -> src/assets/, ${Object.keys(moves).length - nAssets} modules moved, ${refs} references rewritten`);
