// Phase 6c: split large flat directories into feature subfolders.
//
//   bun group.js propose [--model M] [--min 25]   -> work/groups.json (moves)
//   bun move.js work/groups.json
//
// For every directory with more than --min files directly inside, the LLM sees
// one line per file (name, main exports, characteristic strings) and assigns
// each file to a subfolder or leaves it where it is. File names are kept.
import fs from "node:fs";
import path from "node:path";
import { parseFile, traverse, SRC, WORK, readJSON, writeJSON } from "./lib.js";
import { ask, setConcurrency, stats } from "./llm.js";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1]; };
const MODEL = opt("model", "claude:claude-haiku-5-5");
const MIN = +opt("min", 25);
const OUT = path.join(WORK, "groups.json");

function line(rel) {
  const code = fs.readFileSync(path.join(SRC, rel), "utf8");
  const exps = [], strs = new Map();
  try {
    traverse(parseFile(code, rel), {
      ExportSpecifier(p) { exps.push(p.node.exported.name ?? p.node.exported.value); },
      StringLiteral(p) {
        const v = p.node.value;
        if (p.parent.type === "ImportDeclaration" || v.includes("/") && v.includes("src") || v.length < 5 || v.length > 50) return;
        strs.set(v, (strs.get(v) ?? 0) + 1);
      },
    });
  } catch {}
  const s = [...strs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([v]) => JSON.stringify(v));
  return `${path.basename(rel)} (${(code.length / 1024).toFixed(0)}K): ${exps.slice(0, 8).join(", ")}${exps.length > 8 ? ", ..." : ""}${s.length ? " | " + s.join(" ") : ""}`;
}

const SCHEMA = {
  type: "object",
  properties: { files: { type: "array", items: { type: "object", properties: { id: { type: "string" }, folder: { type: "string" } }, required: ["id", "folder"], additionalProperties: false } } },
  required: ["files"],
  additionalProperties: false,
};

const dirs = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (!e.isDirectory() || ["assets", "vendor"].includes(e.name) && d === SRC) continue;
    walk(path.join(d, e.name));
  }
  if (d === SRC) return;
  const files = fs.readdirSync(d).filter((f) => f.endsWith(".js") && fs.statSync(path.join(d, f)).isFile());
  if (files.length > MIN) dirs.push([path.relative(SRC, d), files.sort()]);
};
walk(SRC);

setConcurrency(8, 12);
const moves = readJSON(OUT, {});
console.log(`group: ${dirs.length} directories: ${dirs.map(([d, f]) => `${d}(${f.length})`).join(" ")}`);
await Promise.all(dirs.map(async ([dir, files]) => {
  const subdirs = fs.readdirSync(path.join(SRC, dir), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const ids = files.map((_, i) => `f${i}`);
  const prompt = `You are organising one directory of "Meowcode", a terminal coding-assistant CLI (Bun, React + Ink terminal UI), into feature subfolders so a developer can find their way around.

Directory: src/${dir}/ (${files.length} files directly inside${subdirs.length ? `; existing subfolders: ${subdirs.join(", ")}` : ""})

Each line below is one file: its name, main exports, and a few characteristic strings.

Assign each file a subfolder of src/${dir}/, or "" to leave it directly in src/${dir}/.
Rules:
- Subfolder names: one lowercase kebab-case segment (e.g. "bash", "permissions", "remote-control"), no slashes. Reuse existing subfolders where they fit.
- Group by feature or subsystem, aiming for 4 to 20 files per subfolder. Do not create subfolders with fewer than 3 files.
- Leave genuinely general or one-off files at the top level ("").
- Don't repeat the directory name as a subfolder (no src/${dir}/${path.basename(dir)}/).
- Answer every id exactly once as {"id": "f0", "folder": "..."}.

${files.map((f, i) => `${ids[i]}: ${line(path.join(dir, f))}`).join("\n")}`;
  try {
    const res = await ask({ prompt, schema: SCHEMA, model: MODEL, tag: `group:${dir}`,
      validate: (o) => { if ((o.files ?? []).filter((x) => ids.includes(x.id)).length < files.length * 0.95) throw new Error("too few"); } });
    const counts = {};
    const pick = {};
    for (const x of res.files) {
      const i = ids.indexOf(x.id);
      if (i < 0) continue;
      const folder = x.folder.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
      if (!folder || folder === path.basename(dir)) continue;
      pick[files[i]] = folder;
      counts[folder] = (counts[folder] ?? 0) + 1;
    }
    for (const [f, folder] of Object.entries(pick)) {
      if (counts[folder] < 3 && !subdirs.includes(folder)) continue; // too small a group: stay
      const to = path.join(dir, folder, f);
      if (!fs.existsSync(path.join(SRC, to))) moves[path.join(dir, f)] = to;
    }
    console.log(`  ${dir}: ${Object.entries(counts).filter(([, n]) => n >= 3).map(([k, n]) => `${k}(${n})`).join(" ")}`);
  } catch (e) {
    console.error(`  ${dir}: ${e.message}`);
  }
}));
writeJSON(OUT, moves);
console.log(`group: ${Object.keys(moves).length} moves -> ${OUT} (cost $${(stats.cost ?? 0).toFixed(3)})`);
