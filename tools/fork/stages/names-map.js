// Names maps: the recipe for a release's named tree, without the tree.
//
// The named trees live on the `upstream` branch, which holds upstream's code and is never
// published. A names map is what turns the pristine release (extract -> unminify -> normalize,
// names.js pristine) into that named tree, and nothing else:
//
//   {"format": 1, "version": "2.1.337", "release": {.release.json of the named tree},
//    "files": {"<file in the pristine tree>": ["<its path in the named tree>", [names]], ...}}
//
// Every file of the pristine tree has an entry; a program module that naming rewrote also has
// its names: its bindings in ModuleModel order (the same parse on both sides), a number skipping
// that many that keep their name, a string the next one's name (names/map-names.js). No code, no
// literals: identifiers, paths and counts. One entry per line, keys in code-point order, so an
// export of the same tree writes the same bytes.
//
// Replaying a map runs the same steps as a carry, from the names onwards: apply.js writes the
// names (`exact`), exports.js renames exports after them, move.js lays the files out. So the
// replay of a map exported from a named tree is that tree, byte for byte.
//
//   export   exportMap(version, namedDir)   pristine + named tree -> tools/fork/names-maps/<v>.json
//   replay   fromMap(version)               pristine + map -> trees/<v>/mapped-<hash> (cached)
import fs from "node:fs";
import path from "node:path";
import { REPO, log, overFiles, writeJSON } from "../lib/run.js";
import { listModules } from "../lib/modules.js";
import { pristine, indexOf, cached, copyTree, tree, symbolIndex, applyNames, layout } from "./names.js";
import { STORE } from "../lib/store.js";

export const MAPS = path.join(REPO, "tools/fork/names-maps");
export const mapFile = (version) => path.join(MAPS, `${version}.json`);
export const hasMap = (version) => fs.existsSync(mapFile(version));
const NAMES = path.join(import.meta.dirname, "../names");
// files of a named tree that are not in the pristine one: the pipeline's own records
const OWN = new Set([".complete", ".chunks.json", ".release.json"]);
const nfile = (work, mod) => path.join(work, "names", mod.replaceAll("/", "__") + ".json");

function files(root) {
  const out = [];
  const walk = (d, rel = "") => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (!OWN.has(r)) out.push(r);
    }
  };
  walk(root);
  return out.sort();
}

// ---- the file format -----------------------------------------------------------------------------
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export function serialize(map) {
  const head = JSON.stringify({ format: 1, version: map.version, release: map.release });
  const rows = Object.keys(map.files).sort(byCodePoint).map((k) => `${JSON.stringify(k)}:${JSON.stringify(map.files[k])}`);
  return `${head.slice(0, -1)},"files":{\n${rows.join(",\n")}\n}}\n`;
}
export function readMap(version, file = mapFile(version)) {
  const map = JSON.parse(fs.readFileSync(file, "utf8"));
  if (map.format !== 1) throw new Error(`${path.relative(REPO, file)}: unknown names map format ${map.format}`);
  if (map.version !== version) throw new Error(`${path.relative(REPO, file)} is the map of ${map.version}, not ${version}`);
  return map;
}

// ---- export -----------------------------------------------------------------------------------------
// Where the named tree holds each pristine file. The chunk files (all but a few hundred) are in
// the named tree's .chunks.json, which layout() wrote from this very pairing; a file that did not
// move is where it was. The rest pair by content: bytes for files naming never edits (move.js
// only rewrites program modules), the idx token keys for modules (bound names masked, module
// specifiers alike: what naming and moving change), then by file name.
async function pairFiles(P, N) {
  const pf = files(P), nf = files(N);
  const nset = new Set(nf), taken = new Set(), loc = {};
  const take = (a, b) => { loc[a] = b; taken.add(b); };
  const chunks = JSON.parse(fs.readFileSync(path.join(N, ".chunks.json"), "utf8"));
  const byBase = new Map();
  for (const a of pf) { const b = path.posix.basename(a); byBase.set(b, byBase.has(b) ? null : a); }
  for (const [b, base] of Object.entries(chunks)) {
    const a = byBase.get(base);
    if (!a || !nset.has(b)) throw new Error(`.chunks.json: ${b} came from ${base}, which ${a === null ? "is not unique" : "is not"} in the pristine tree`);
    take(a, b);
  }
  for (const a of pf) if (!loc[a] && nset.has(a) && !taken.has(a)) take(a, a);
  const restP = pf.filter((a) => !loc[a]), restN = nf.filter((b) => !taken.has(b));
  if (restP.length) {
    const program = new Set(listModules(P)), programN = new Set(listModules(N));
    const [iP, iN] = [await indexOf(P), await indexOf(N)];
    const key = (root, idx, rel, isProgram) => {
      if (!isProgram) return "b:" + Bun.hash(fs.readFileSync(path.join(root, rel))).toString(36);
      const x = JSON.parse(fs.readFileSync(path.join(idx, rel + ".json"), "utf8"));
      return x.error ? `e:${path.posix.basename(rel)}` : `m:${x.binds.length}:${x.stmts.length}:${Bun.hash(x.tk.join(",")).toString(36)}`;
    };
    const kN = new Map();
    for (const b of restN) { const k = key(N, iN, b, programN.has(b)); kN.set(k, kN.has(k) ? null : b); }
    const kP = new Map();
    for (const a of restP) { const k = key(P, iP, a, program.has(a)); kP.set(k, kP.has(k) ? null : a); }
    for (const [k, a] of kP) { const b = kN.get(k); if (a && b && !taken.has(b)) take(a, b); }
    // same content more than once, or a key that changed: the same file name, if that is unique
    const leftN = new Map();
    for (const b of restN) if (!taken.has(b)) { const n = path.posix.basename(b); leftN.set(n, leftN.has(n) ? null : b); }
    for (const a of restP) { if (loc[a]) continue; const b = leftN.get(path.posix.basename(a)); if (b && !taken.has(b)) take(a, b); }
  }
  const unpaired = pf.filter((a) => !loc[a]);
  if (unpaired.length) throw new Error(`${unpaired.length} pristine file(s) with no place in the named tree: ${unpaired.slice(0, 5).join(", ")}`);
  const extra = nf.filter((b) => !taken.has(b));
  if (extra.length) throw new Error(`${extra.length} file(s) of the named tree come from no pristine file: ${extra.slice(0, 5).join(", ")}`);
  return loc;
}

// The map of the named tree `named` (a directory) of `version`.
export async function exportMap(version, named, { out = mapFile(version) } = {}) {
  const P = await pristine(version);
  log(`pair the files of ${version} with ${named}`);
  const loc = await pairFiles(P, named);
  fs.mkdirSync(path.join(STORE, "work"), { recursive: true });
  const work = fs.mkdtempSync(path.join(STORE, "work", "names-map-"));
  try {
    const pairs = path.join(work, "pairs.json");
    fs.writeFileSync(pairs, JSON.stringify(loc));
    const parts = path.join(work, "parts");
    const mods = listModules(P);
    log(`read the names of ${mods.length} modules`);
    const failures = [];
    await overFiles(path.join(NAMES, "map-names.js"), [P, named, pairs, parts], P, mods, { allowFail: true, onError: (r) => failures.push(...r.stderr.split("\n").filter((l) => l.startsWith("FAIL"))) });
    if (failures.length) throw new Error(`${failures.length} module(s) don't line up with the named tree:\n${failures.slice(0, 5).join("\n")}`);
    const names = {};
    for (const f of fs.readdirSync(parts)) Object.assign(names, JSON.parse(fs.readFileSync(path.join(parts, f), "utf8")));
    const map = { version, release: JSON.parse(fs.readFileSync(path.join(named, ".release.json"), "utf8")), files: {} };
    for (const [a, b] of Object.entries(loc)) map.files[a] = names[a] ? [b, names[a]] : [b];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, serialize(map));
    const renamed = Object.values(names).reduce((n, l) => n + l.filter((x) => typeof x === "string").length, 0);
    const moved = Object.entries(loc).filter(([a, b]) => a !== b).length;
    log(`${path.relative(REPO, out)}: ${Object.keys(loc).length} files (${moved} moved), ${renamed} bindings named, ${fs.statSync(out).size} bytes`);
    return out;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

// ---- replay -----------------------------------------------------------------------------------------
// The named tree of `version` from its committed map: no previous tree, no model.
export async function fromMap(version, { file = mapFile(version), out } = {}) {
  const text = fs.readFileSync(file);
  const map = readMap(version, file);
  out ??= tree(version, `mapped-${Bun.hash(text).toString(36).slice(0, 10)}`);
  const N = await pristine(version);
  return cached(out, async (dir) => {
    const work = `${out}.meta`;
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(path.join(work, "names"), { recursive: true });
    copyTree(N, dir);
    fs.rmSync(path.join(dir, ".complete"), { force: true });
    const have = files(dir);
    const missing = have.filter((a) => !map.files[a]), stale = Object.keys(map.files).filter((a) => !fs.existsSync(path.join(dir, a)));
    if (missing.length || stale.length) throw new Error(`the names map of ${version} doesn't fit its pristine tree: ${missing.length} file(s) it has no entry for (${missing.slice(0, 3).join(", ")}), ${stale.length} entr(ies) for files it lacks (${stale.slice(0, 3).join(", ")})`);
    const mods = [];
    for (const [a, [, names]] of Object.entries(map.files)) if (names) { fs.writeFileSync(nfile(work, a), JSON.stringify({ exact: names })); mods.push(a); }
    const env = { DEMINIFY_SRC: dir, DEMINIFY_WORK: work, INDEX_CHECKED: "1" };
    log(`name ${version} from ${path.relative(REPO, file)}`);
    const parts = await symbolIndex(dir, work, env);
    await applyNames(dir, work, env, parts, mods.sort());
    const moved = await layout(dir, work, env, Object.fromEntries(Object.entries(map.files).map(([a, [b]]) => [a, b])));
    fs.writeFileSync(path.join(dir, ".release.json"), JSON.stringify(map.release) + "\n");
    fs.rmSync(work, { recursive: true, force: true });
    log(`${version}: ${mods.length} modules named, ${moved} files placed, from the names map`);
  });
}
