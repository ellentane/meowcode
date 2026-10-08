// Phase 6d: fold tiny leaf folders (fewer than --min files, no subfolders)
// and near-duplicate sibling folders into existing directories.
//
//   bun consolidate.js [--model M] [--min 3]   -> work/consolidate.json (moves)
//   bun move.js work/consolidate.json
import fs from "node:fs";
import path from "node:path";
import { parseFile, traverse, SRC, WORK, writeJSON } from "./lib.js";
import { ask, setConcurrency, stats } from "./llm.js";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1]; };
const MODEL = opt("model", "claude:claude-haiku-5-5");
const MIN = +opt("min", 3);

function summary(rel) {
  const code = fs.readFileSync(path.join(SRC, rel), "utf8");
  const exps = [];
  try { traverse(parseFile(code, rel), { ExportSpecifier(p) { exps.push(p.node.exported.name ?? p.node.exported.value); } }); } catch {}
  return `${rel} (${(code.length / 1024).toFixed(0)}K): ${exps.slice(0, 10).join(", ")}`;
}

const dirs = [], tiny = [];
const walk = (d) => {
  const ents = fs.readdirSync(d, { withFileTypes: true });
  const files = ents.filter((e) => e.isFile()).map((e) => e.name);
  const subs = ents.filter((e) => e.isDirectory());
  const rel = path.relative(SRC, d);
  if (rel && !rel.startsWith("assets") && !rel.startsWith("vendor")) {
    dirs.push(`${rel}/ (${files.length} files${subs.length ? ", " + subs.length + " subfolders" : ""})`);
    if (files.length < MIN && !subs.length) tiny.push(...files.filter((f) => f.endsWith(".js")).map((f) => path.join(rel, f)));
  }
  for (const s of subs) if (!(d === SRC && ["assets", "vendor"].includes(s.name))) walk(path.join(d, s.name));
};
walk(SRC);

const SCHEMA = {
  type: "object",
  properties: { moves: { type: "array", items: { type: "object", properties: { id: { type: "string" }, dir: { type: "string" } }, required: ["id", "dir"], additionalProperties: false } } },
  required: ["moves"],
  additionalProperties: false,
};
const ids = tiny.map((_, i) => `f${i}`);
const prompt = `You are tidying the source tree of "Meowcode", a terminal coding-assistant CLI. Below is every directory under src/ (vendor/ and assets/ omitted), then the files that sit in tiny folders (fewer than ${MIN} files). A developer should find each file where they would look for it.

For each tiny-folder file, give the directory it should live in: an EXISTING directory from the list (path relative to src/, no trailing slash), or its current directory if that really is the best home (for example a subsystem that will grow, or one with a distinctive name). Prefer merging near-duplicate folders (e.g. services/artifact and services/artifacts) and folding one-file folders into the closest related directory. Answer every id exactly once as {"id": "f0", "dir": "services/mcp"}.

DIRECTORIES
${dirs.join("\n")}

TINY-FOLDER FILES
${tiny.map((f, i) => `${ids[i]}: ${summary(f)}`).join("\n")}`;

setConcurrency(1, 1);
const known = new Set(dirs.map((d) => d.split("/ (")[0]));
const res = await ask({ prompt, schema: SCHEMA, model: MODEL, tag: "consolidate",
  validate: (o) => { if ((o.moves ?? []).length < tiny.length * 0.95) throw new Error("too few"); } });
const moves = {};
for (const m of res.moves) {
  const i = ids.indexOf(m.id);
  if (i < 0) continue;
  const dir = m.dir.replace(/^src\//, "").replace(/\/+$/, "");
  if (!known.has(dir) || dir === path.dirname(tiny[i])) continue;
  const to = path.join(dir, path.basename(tiny[i]));
  if (fs.existsSync(path.join(SRC, to)) || Object.values(moves).includes(to)) { console.log(`  skip ${tiny[i]} -> ${to} (name taken)`); continue; }
  moves[tiny[i]] = to;
}
writeJSON(path.join(WORK, "consolidate.json"), moves);
for (const [a, b] of Object.entries(moves)) console.log(`  ${a} -> ${b}`);
console.log(`consolidate: ${tiny.length} files in tiny folders, ${Object.keys(moves).length} moves (cost $${(stats.cost ?? 0).toFixed(3)})`);
