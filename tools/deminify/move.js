// Move files inside src/ and fix every reference.
//
//   bun move.js <moves.json>      {"old/rel/path.js": "new/rel/path.js", ...}
//
// References to program files are absolute path strings (`<src>/<rel>` inside
// a quote) or, in a few hand-written files, relative import specifiers. Both
// are rewritten; relative specifiers are re-resolved from each file's new
// location. tools/deminify/chunk-map.json follows the moves. Empty
// directories left behind are removed.
import fs from "node:fs";
import path from "node:path";
import { listModules, parseFile, traverse, isImportMetaRequire, SRC, ROOT, readJSON, writeJSON } from "./lib.js";

const moves = readJSON(path.resolve(process.argv[2]));
for (const [a, b] of Object.entries(moves)) {
  if (!fs.existsSync(path.join(SRC, a))) throw new Error(`missing: ${a}`);
  if (a !== b && fs.existsSync(path.join(SRC, b)) && !moves[b]) throw new Error(`target exists: ${b}`);
}
const targets = Object.values(moves);
if (new Set(targets).size !== targets.length) throw new Error("two files moved to the same path");

const program = [...new Set([...listModules(), ...["audio-capture.js", "clipboard-napi.js"].map((f) => path.join(SRC, f)).filter((f) => fs.existsSync(f))])];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const keys = Object.keys(moves).sort((a, b) => b.length - a.length);
// absolute references: the checkout path (old trees) or upstream's canonical /$bunfs/root (normalized)
const re = new RegExp("(" + esc(SRC + "/") + "|" + esc("/$bunfs/root/") + ")(" + keys.map(esc).join("|") + ")(?=[\"'`])", "g");
const newLoc = (rel) => moves[rel] ?? rel;

let abs = 0, rel = 0;
for (const f of program) {
  const relF = path.relative(SRC, f);
  let code = fs.readFileSync(f, "utf8");
  let out = code.replace(re, (all, prefix, name) => { abs++; return prefix + moves[name]; });
  if (/["']\.\.?\//.test(out)) {
    const ast = parseFile(out, f);
    const ed = [];
    const fix = (lit) => {
      if (lit?.type !== "StringLiteral" || !/^\.\.?\//.test(lit.value)) return;
      const target = path.relative(SRC, path.resolve(path.dirname(f), lit.value));
      if (target.startsWith("..") || !fs.existsSync(path.join(SRC, target))) return;
      let r = path.relative(path.dirname(path.join(SRC, newLoc(relF))), path.join(SRC, newLoc(target)));
      if (!r.startsWith(".")) r = "./" + r;
      if (r !== lit.value) ed.push([lit.start, lit.end, JSON.stringify(r)]);
    };
    traverse(ast, {
      "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(p) { fix(p.node.source); },
      ImportExpression(p) { fix(p.node.source); },
      CallExpression(p) { if (p.node.callee.type === "Import" || isImportMetaRequire(p.node)) fix(p.node.arguments[0]); },
    });
    for (const [a, b, t] of ed.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + t + out.slice(b);
    rel += ed.length;
  }
  if (out !== code) fs.writeFileSync(f, out);
}
// two-phase rename so swaps and chains work
const tmp = {};
for (const [a, b] of Object.entries(moves)) {
  if (a === b) continue;
  tmp[a] = path.join(SRC, ".move-tmp-" + Math.random().toString(36).slice(2) + path.extname(a));
  fs.renameSync(path.join(SRC, a), tmp[a]);
}
for (const [a, b] of Object.entries(moves)) {
  if (a === b) continue;
  fs.mkdirSync(path.dirname(path.join(SRC, b)), { recursive: true });
  fs.renameSync(tmp[a], path.join(SRC, b));
}
const prune = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) prune(path.join(d, e.name));
  if (d !== SRC && !fs.readdirSync(d).length) fs.rmdirSync(d);
};
prune(SRC);
if (!process.env.DEMINIFY_SRC) { // the historical deminify run's chunk map follows its tree only
  const mapFile = path.join(ROOT, "tools/deminify/chunk-map.json");
  const map = readJSON(mapFile);
  for (const [o, n] of Object.entries(map)) if (moves[n]) map[o] = moves[n];
  writeJSON(mapFile, map);
}
console.log(`move: ${Object.keys(moves).length} files, ${abs} absolute and ${rel} relative references rewritten`);
