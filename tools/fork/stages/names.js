// names: turn a pristine release into the readable tree committed on `upstream`.
//
//   pristine(version)    extract -> unminify -> normalize          (cached: trees/<v>/pristine)
//   commitTree(ref)      `git archive <ref> src`, normalized        (cached: trees/git-<sha>)
//   carry(v, sources)    pristine(v) named and laid out after the named source trees
//                         (sources[0] = the previous release; later ones only fill gaps)
//
// No LLM: bindings nothing carries keep their minified names until `fork names --llm`.
// The only cross-release input is the previous named tree itself (a git commit), so losing the
// store costs time, never the ability to cut the next release.
import fs from "node:fs";
import path from "node:path";
import { STORE } from "../lib/store.js";
import { REPO, DEMINIFY, sh, git, log, overFiles, readJSON, writeJSON } from "../lib/run.js";
import { normalize, BUNFS } from "./normalize.js";
import { listModules } from "../lib/modules.js";

const HERE = import.meta.dirname;
const NAMES = path.join(HERE, "../names");
export const tree = (...p) => path.join(STORE, "trees", ...p);

export function copyTree(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (sh("cp", ["-a", "--reflink=auto", from, to], { allowFail: true }).status !== 0) fs.cpSync(from, to, { recursive: true });
}
// build into <dir>.tmp and rename: a cached tree is either complete or absent
export async function cached(dir, make) {
  if (fs.existsSync(path.join(dir, ".complete"))) return dir;
  const tmp = `${dir}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  await make(tmp);
  fs.writeFileSync(path.join(tmp, ".complete"), new Date().toISOString() + "\n");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  return dir;
}

export function releaseBinary(version) {
  const p = path.join(STORE, "releases", version, "meowcode");
  if (!fs.existsSync(p)) throw new Error(`no verified binary for ${version} (bun tools/fork/stages/fetch.js ${version})`);
  return p;
}

export function pristine(version) {
  return cached(tree(version, "pristine"), async (dir) => {
    log(`extract ${version}`);
    // exit status 3: a release built with bun --aot, which has no JS source (the reason is on stderr);
    // the error carries no `stage`, so cli.js never hands it to repair
    const r = sh("python3", [path.join(HERE, "extract.py"), releaseBinary(version), dir, version], { allowFail: true });
    if (r.status === 3) throw new Error(r.stderr.trim());
    if (r.status !== 0) throw new Error(`extract.py failed (${r.status}):\n${(r.stderr || r.stdout).trim().split("\n").slice(-8).join("\n")}`);
    const mods = listModules(dir);
    log(`unminify ${mods.length} modules`);
    await overFiles(path.join(DEMINIFY, "unminify.js"), [], dir, mods);
    const n = normalize(dir, BUNFS);
    log(`normalize: ${n.specifiers} specifiers relative, ${n.textAssets} text assets, ${n.addons} addons`);
  });
}

// a committed tree (old trees carry an absolute checkout path where /$bunfs/root belongs)
export async function commitTree(ref) {
  const sha = git(["rev-parse", `${ref}^{commit}`]);
  return cached(tree(`git-${sha.slice(0, 12)}`), (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    sh("sh", ["-c", `git archive ${sha} src | tar -x --strip-components=1 -C "$0"`, dir]);
    const origin = (() => { try { return git(["show", `${sha}:.setup-origin`]); } catch { return path.join(REPO, "src"); } })();
    const n = normalize(dir, origin);
    log(`tree ${ref} (${sha.slice(0, 10)}): ${n.specifiers} specifiers made relative`);
  });
}

// a carried tree just committed as `commit` becomes that commit's cached tree (what commitTree
// would extract from git), and its scratch goes: nothing is stored twice
export function adopt(dir, commit) {
  const to = tree(`git-${commit.slice(0, 12)}`);
  fs.rmSync(`${dir}.meta`, { recursive: true, force: true });
  if (fs.existsSync(path.join(to, ".complete"))) { fs.rmSync(dir, { recursive: true, force: true }); return to; }
  fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(dir, to);
  return to;
}

// idx of a tree, cached next to it (keyed by the tree's own completion stamp)
export async function indexOf(dir) {
  const out = `${dir}.idx`;
  // keyed by the tree and by the indexer itself: a changed idx.js must not reuse old indexes
  const stamp = fs.readFileSync(path.join(dir, ".complete"), "utf8") + Bun.hash(fs.readFileSync(path.join(NAMES, "idx.js"))).toString(36);
  if (fs.existsSync(path.join(out, ".complete")) && fs.readFileSync(path.join(out, ".complete"), "utf8") === stamp) return out;
  fs.rmSync(out, { recursive: true, force: true });
  log(`index ${path.relative(STORE, dir)}`);
  await overFiles(path.join(NAMES, "idx.js"), [dir, out], dir, listModules(dir));
  fs.writeFileSync(path.join(out, ".complete"), stamp);
  return out;
}

// tools/deminify/index.js (the cross-module index apply and exports read), its per-module part
// on every core; the parts stay in <work>/index-parts for the index after renaming
export async function symbolIndex(dir, work, env) {
  const parts = path.join(work, "index-parts");
  fs.rmSync(parts, { recursive: true, force: true });
  fs.mkdirSync(parts, { recursive: true });
  await overFiles(path.join(DEMINIFY, "index.js"), ["--part", parts], dir, listModules(dir), { env });
  sh("bun", [path.join(DEMINIFY, "index.js"), "--merge", parts], { env });
  return parts;
}

// How a named tree's modules use each other: for each file, how many importers name each of its
// top-level bindings (static imports and re-exports, through the file's export list).
function importerWeights(root) {
  const files = listModules(root);
  const local = new Map(); // rel -> Map(exported name -> local name)
  const uses = new Map(); // rel -> Map(exported name -> importers)
  const parts = (list) => list.split(",").map((x) => x.trim().split(/\s+as\s+/)).filter(([a]) => a);
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    const mine = new Map();
    const use = (spec, names) => {
      const to = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (!uses.has(to)) uses.set(to, new Map());
      for (const n of names) uses.get(to).set(n, (uses.get(to).get(n) ?? 0) + 1);
    };
    for (const m of text.matchAll(/^export \{([^}]*)\}(?:\s*from\s*"(\.\.?\/[^"]+)")?/gm)) {
      if (m[2]) use(m[2], parts(m[1]).map(([a]) => a));
      else for (const [a, b = a] of parts(m[1])) mine.set(b, a);
    }
    for (const m of text.matchAll(/^export (?:async )?(?:function\*?|const|let|var|class) ([\w$]+)/gm)) mine.set(m[1], m[1]);
    for (const m of text.matchAll(/^import \{([^}]*)\} from "(\.\.?\/[^"]+)"/gm)) use(m[2], parts(m[1]).map(([a]) => a));
    local.set(rel, mine);
  }
  const out = new Map(); // rel -> {byLocal: Map(local -> importers), total}
  for (const [rel, mine] of local) {
    const byLocal = new Map();
    let total = 0;
    for (const [exp, n] of uses.get(rel) ?? []) {
      const l = mine.get(exp);
      if (!l) continue;
      byLocal.set(l, (byLocal.get(l) ?? 0) + n);
      total += n;
    }
    out.set(rel, { byLocal, total });
  }
  return out;
}

// Where each new file goes. An old location goes to the new file that carries most of what made
// it that file: its code, and what its importers used. Upstream sometimes splits a chunk (2.1.301
// split React out of the file that held React and the clipboard code); the half with more bytes
// is not the one hundreds of modules import, so importers count, in proportion to how many there
// are (a file one module imports is placed by its code). Claims go by that score times the old
// file's size: a split goes to the half that carries the file, a merge to its largest origin
// (not to a small file it swallowed whole). New files go next to their closest relative.
export function placement(matches, sourceTrees, newRels, newTree, idxN) {
  newRels = [...newRels].sort(); // ties and name suffixes must not depend on directory order
  // import-only files of each source tree (their index has no statements)
  const oldEmptyByTree = sourceTrees.map((R, i) => {
    const rels = [];
    const walk = (d, rel = "") => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else if (e.name.endsWith(".json")) { const x = r.slice(0, -5); if (readJSON(path.join(d, e.name))?.stmts?.length === 0) rels.push(x); } } };
    walk(matches[i].idx);
    return [R, rels];
  });
  const loc = {}, taken = new Set();
  matches.forEach((m, i) => {
    const weights = importerWeights(sourceTrees[i]);
    const cand = [];
    for (const [nrel, f] of Object.entries(m.files)) {
      const used = new Map(); // old file -> importer uses of the top-level bindings this file took
      for (const [, rrel, , , , name, top] of f.binds ?? []) {
        const w = top ? weights.get(rrel)?.byLocal.get(name) : 0;
        if (w) used.set(rrel, (used.get(rrel) ?? 0) + w);
      }
      for (const [rrel, bytes, rsize] of f.rbytes ?? []) {
        const total = weights.get(rrel)?.total ?? 0;
        const a = 0.5 * Math.min(1, total / 8);
        const score = a * (total ? (used.get(rrel) ?? 0) / total : 0) + (1 - a) * (bytes / (rsize || 1));
        cand.push([score * (rsize || 1), score, nrel, rrel]);
      }
    }
    cand.sort((x, y) => y[0] - x[0] || y[1] - x[1]);
    for (const [, score, nrel, rrel] of cand) {
      if (loc[nrel] || taken.has(rrel) || score < 0.3) continue;
      loc[nrel] = rrel; taken.add(rrel);
    }
  });
  // Import-only and re-export-only files (no statements, so nothing to match) take the location
  // of the old such file they resemble most: the files they import, translated through the
  // placements so far, and the names they export. Best pairs first; each round's placements
  // translate the next round's imports.
  const seen = new Map();
  const signature = (root, rel) => {
    const k = `${root}\0${rel}`;
    if (seen.has(k)) return seen.get(k);
    let text = ""; try { text = fs.readFileSync(path.join(root, rel), "utf8"); } catch {}
    const files = [...text.matchAll(/(?:from|import)\s*"(\.\.?\/[^"]+)"/g)].map((m) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
    const names = [];
    for (const m of text.matchAll(/^export \{([^}]*)\}/gm)) for (const part of m[1].split(",")) { const x = part.trim().split(/\s+as\s+/).pop(); if (x) names.push(x); }
    const v = { files, names };
    seen.set(k, v);
    return v;
  };
  const oldSig = new Map(); // `${R}\0${rrel}` -> Set of "f:<file>" and "e:<export>"
  for (const [R, rels] of oldEmptyByTree) for (const rrel of rels) {
    const { files, names } = signature(R, rrel);
    oldSig.set(`${R}\0${rrel}`, new Set([...files.map((f) => `f:${f}`), ...names.map((e) => `e:${e}`)]));
  }
  const empty = (idx, rel) => readJSON(path.join(idx, rel + ".json"))?.stmts?.length === 0;
  const unplaced = newRels.filter((nrel) => /\.m?js$/.test(nrel) && empty(idxN, nrel));
  for (let round = 0; round < 4; round++) {
    const pairs = [];
    for (const nrel of unplaced) {
      if (loc[nrel]) continue;
      const { files, names } = signature(newTree, nrel);
      const mine = new Set([...files.map((r) => loc[r]).filter(Boolean).map((f) => `f:${f}`), ...names.map((e) => `e:${e}`)]);
      if (!mine.size) continue;
      for (const [R, rels] of oldEmptyByTree) for (const rrel of rels) {
        if (taken.has(rrel)) continue;
        const theirs = oldSig.get(`${R}\0${rrel}`);
        let i = 0; for (const x of theirs) if (mine.has(x)) i++;
        const j = i / (mine.size + theirs.size - i || 1);
        if (j > 0.5) pairs.push([j, nrel, rrel]);
      }
    }
    let got = 0;
    for (const [, nrel, rrel] of pairs.sort((a, b) => b[0] - a[0])) {
      if (loc[nrel] || taken.has(rrel)) continue;
      loc[nrel] = rrel; taken.add(rrel); got++;
    }
    if (!got) break;
  }
  // files that are not matched code (assets, the entry) keep a same-named file's location
  const byName = new Map();
  for (const R of sourceTrees) {
    const walk = (d, rel = "") => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else if (!byName.has(e.name)) byName.set(e.name, r); } };
    walk(R);
  }
  for (const nrel of newRels) {
    if (loc[nrel]) continue;
    const want = byName.get(path.posix.basename(nrel));
    if (want && !taken.has(want)) { loc[nrel] = want; taken.add(want); }
  }
  // A file whose location would be a bundler chunk name (a new file, or one an earlier release
  // left with its chunk name) is named after what it defines and exports: the export most of
  // the tree imports, in kebab case (AgentTranscriptFetchError -> agent-transcript-fetch-error.js),
  // never one it merely re-exports. One that defines nothing with a real name keeps the chunk
  // name. A new file goes where its code came from when a good part of it did (30%: a few shared
  // boilerplate statements put a new dialog in vendor/react), else to its neighbourhood: the
  // directory the modules it imports and is imported by ended up in, each counting by how
  // specific it is (React, imported by hundreds, says almost nothing). A renamed file the root or
  // new/ held goes to its neighbourhood too.
  const CHUNK = /^chunk-[a-z0-9]{8}\.m?js$/;
  const code = newRels.filter((r) => /\.m?js$/.test(r));
  const uses = new Map(), near = new Map(); // rel -> Map(export -> importers); rel -> related files
  const importerCount = new Map(); // rel -> modules that import it
  const relate = (a, b) => { if (!near.has(a)) near.set(a, []); near.get(a).push(b); };
  for (const rel of code) {
    let text = ""; try { text = fs.readFileSync(path.join(newTree, rel), "utf8"); } catch {}
    for (const m of text.matchAll(/^(?:import|export) \{([^}]*)\} from "(\.\.?\/[^"]+)"/gm)) {
      const to = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2]));
      if (!uses.has(to)) uses.set(to, new Map());
      for (const part of m[1].split(",")) { const n = part.trim().split(/\s+as\s+/)[0]; if (n) uses.get(to).set(n, (uses.get(to).get(n) ?? 0) + 1); }
    }
    for (const to of signature(newTree, rel).files) { relate(rel, to); relate(to, rel); importerCount.set(to, (importerCount.get(to) ?? 0) + 1); }
  }
  // Each related module votes for its directory and every directory above it; the answer is
  // found from the top down: the area with the most weight (ui/ over vendor/ for a dialog that
  // imports a dozen ui modules and React), then its child as long as that child holds at least
  // half of it.
  const neighbourhood = (rel) => {
    const score = new Map();
    for (const r of near.get(rel) ?? []) {
      const d = loc[r] && path.posix.dirname(loc[r]);
      if (!d || d === "." || d === "new") continue;
      const w = 1 / Math.log2(2 + (importerCount.get(r) ?? 0));
      const parts = d.split("/");
      for (let i = 1; i <= parts.length; i++) { const a = parts.slice(0, i).join("/"); score.set(a, (score.get(a) ?? 0) + w); }
    }
    const childrenOf = (dir) => [...score].filter(([d]) => (dir ? d.startsWith(dir + "/") && !d.slice(dir.length + 1).includes("/") : !d.includes("/")));
    let dir = "";
    for (;;) {
      const best = childrenOf(dir).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
      if (!best || (dir && best[1] < score.get(dir) * 0.5)) break;
      dir = best[0];
    }
    return dir || null;
  };
  // the names a module exports for bindings it declares itself (not imports passed on)
  const exported = (rel) => {
    let text = ""; try { text = fs.readFileSync(path.join(newTree, rel), "utf8"); } catch {}
    const imported = new Set();
    for (const m of text.matchAll(/^import \{([^}]*)\} from/gm)) for (const part of m[1].split(",")) { const l = part.trim().split(/\s+as\s+/).pop(); if (l) imported.add(l); }
    for (const m of text.matchAll(/^import (?:\* as )?([\w$]+)(?:,|\s+from)/gm)) imported.add(m[1]);
    const out = [];
    for (const m of text.matchAll(/^export \{([^}]*)\}(?!\s*from)/gm)) {
      for (const part of m[1].split(",")) { const [l, e = l] = part.trim().split(/\s+as\s+/); if (l && !imported.has(l)) out.push(e); }
    }
    for (const m of text.matchAll(/^export (?:async )?(?:function\*?|const|let|var|class) ([\w$]+)/gm)) out.push(m[1]);
    return out;
  };
  const kebab = (n) => n.replace(/\d+$/, "").replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-").toLowerCase().split("-").filter(Boolean).slice(0, 6).join("-");
  // too generic to name a file (a command module's `call`, a schema's `input`)
  const GENERIC = new Set("default call run main init load handler handle render setup start stop create get set value values data config options meta name type id index module exports schema input output result state props context".split(" "));
  const nameFor = (rel) => {
    const u = uses.get(rel) ?? new Map();
    const names = exported(rel).filter((n) => !GENERIC.has(n) && !/^[A-Za-z_$][\w$]{0,2}$/.test(n));
    if (!names.length) return null;
    const best = names.map((n, i) => [u.get(n) ?? 0, i, n]).sort((a, b) => b[0] - a[0] || a[1] - b[1])[0][2];
    const k = kebab(best);
    return k.length >= 3 ? k + path.posix.extname(rel) : null;
  };
  const unique = (dir, base) => {
    const at = (b) => (dir ? `${dir}/${b}` : b);
    let want = at(base);
    for (let i = 2; taken.has(want); i++) want = at(base.replace(/(\.[a-z]+)$/, `-${i}$1`));
    return want;
  };
  const renamed = [];
  for (const rel of code) {
    const l = loc[rel];
    if (!l || !CHUNK.test(path.posix.basename(l))) continue;
    const n = nameFor(rel);
    if (!n) continue;
    let dir = path.posix.dirname(l);
    if (dir === "." || dir === "new") dir = neighbourhood(rel) ?? dir;
    loc[rel] = unique(dir === "." ? "" : dir, n); taken.add(loc[rel]); renamed.push([l, loc[rel]]);
  }
  const fresh = [];
  for (const nrel of newRels) {
    if (loc[nrel]) continue;
    const isCode = /\.m?js$/.test(nrel);
    const f = matches.map((m) => m.files[nrel]).find((x) => x?.rel);
    let dir = f && f.cover >= 0.3 ? path.posix.dirname(f.rel) : null;
    if (dir == null && isCode) dir = neighbourhood(nrel) ?? (f ? path.posix.dirname(f.rel) : "new");
    dir ??= f ? path.posix.dirname(f.rel) : "assets";
    if (dir === ".") dir = "";
    const base = (isCode && CHUNK.test(path.posix.basename(nrel)) && nameFor(nrel)) || path.posix.basename(nrel);
    loc[nrel] = unique(dir, base); taken.add(loc[nrel]); fresh.push([nrel, loc[nrel]]);
  }
  return { loc, fresh, renamed };
}

// Write the names decided in <work>/names into the modules `mods` (apply.js), then rename each
// export after its local binding (exports.js). `parts` is the symbol index of the tree before
// renaming (symbolIndex); it is used up.
export async function applyNames(dir, work, env, parts, mods) {
  log("apply names");
  const failures = [];
  const applied = path.join(work, "index-parts-applied");
  fs.mkdirSync(applied, { recursive: true });
  await overFiles(path.join(DEMINIFY, "apply.js"), [], dir, mods, { env: { ...env, INDEX_PARTS: applied }, allowFail: true, onError: (r) => failures.push(...(r.stderr + r.stdout).split("\n").filter((l) => l.startsWith("FAIL"))) });
  if (failures.length) throw new Error(`apply failed for ${failures.length} module(s):\n${failures.slice(0, 5).join("\n")}`);
  log("rename exports");
  // the index after renaming: apply wrote the entries of the modules it rewrote, and every other
  // module is as the first index saw it
  sh("bun", [path.join(DEMINIFY, "index.js"), "--merge", parts, applied], { env });
  fs.rmSync(parts, { recursive: true, force: true });
  fs.rmSync(applied, { recursive: true, force: true });
  sh("bun", [path.join(DEMINIFY, "exports.js"), "--plan"], { env, inherit: true });
  await overFiles(path.join(DEMINIFY, "exports.js"), ["--files"], dir, listModules(dir), { env });
}

// Move every file to its location in `loc` ({file: location}; move.js rewrites the references)
// and record where each upstream chunk went in .chunks.json: the next release's matcher uses it
// to pair files whose chunk name (a content hash) did not change. Returns how many files moved.
export async function layout(dir, work, env, loc) {
  const moves = Object.fromEntries(Object.entries(loc).filter(([a, b]) => a !== b));
  const movesFile = path.join(work, "moves.json");
  writeJSON(movesFile, moves);
  sh("bun", [path.join(DEMINIFY, "move.js"), movesFile, "--check"], { env });
  await overFiles(path.join(DEMINIFY, "move.js"), [movesFile, "--refs"], dir, listModules(dir), { env });
  sh("bun", [path.join(DEMINIFY, "move.js"), movesFile, "--rename"], { env, inherit: true });
  writeJSON(path.join(dir, ".chunks.json"), Object.fromEntries(Object.entries(loc).filter(([a, b]) => a !== b && /^chunk-/.test(path.posix.basename(a))).map(([a, b]) => [b, path.posix.basename(a)]).sort()));
  return Object.keys(moves).length;
}

// llm: {model} also names, with name.js, the bindings carry-over leaves unnamed (only those: a
// rerun of the same carry reproduces exactly that set). Answers are cached in the store.
export async function carry(version, sources, { out = tree(version, "named"), llm = null } = {}) {
  const N = await pristine(version);
  const srcTrees = [];
  for (const s of sources) srcTrees.push(fs.existsSync(s) ? s : await commitTree(s));
  return cached(out, async (dir) => {
    const work = `${out}.meta`;
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    copyTree(N, dir);
    fs.rmSync(path.join(dir, ".complete"), { force: true });
    const idxN = await indexOf(N);
    const matches = [];
    for (const [i, R] of srcTrees.entries()) {
      const idxR = await indexOf(R);
      log(`match ${version} against ${path.relative(STORE, R)}`);
      const mf = path.join(work, `match-${i}.json`);
      sh("bun", [path.join(NAMES, "match.js"), idxR, idxN, mf, path.join(R, ".chunks.json")], { inherit: true });
      matches.push({ file: mf, idx: idxR, ...readJSON(mf) });
    }
    log("transfer names");
    sh("bun", [path.join(NAMES, "transfer.js"), idxN, path.join(work, "names"), path.join(work, "transfer.json"),
      ...matches.map((m) => `${m.file}=${m.idx}`)], { inherit: true });
    const env = { DEMINIFY_SRC: dir, DEMINIFY_WORK: work, INDEX_CHECKED: "1", DEMINIFY_LLM_CACHE: path.join(STORE, "llm-cache") };
    log("symbol index");
    const parts = await symbolIndex(dir, work, env);
    if (llm) {
      log(`name what carry-over left unnamed (${llm.model})`);
      const r = sh("bun", [path.join(DEMINIFY, "name.js"), "--model-t", llm.model, "--model-l", llm.model, "--concurrency", "8", "--max", "12"], { env, allowFail: true, inherit: true });
      if (r.status !== 0) throw new Error(`name.js failed (exit ${r.status})`);
    }
    const mods = listModules(dir).filter((m) => fs.existsSync(path.join(work, "names", m.replaceAll("/", "__") + ".json")));
    log("publish module-level names");
    await overFiles(path.join(NAMES, "publish.js"), [], dir, mods, { env });
    await applyNames(dir, work, env, parts, mods);
    log("layout");
    const all = [];
    const walk = (d, rel = "") => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else if (e.name !== ".complete") all.push(r); } };
    walk(dir);
    const { loc, fresh, renamed } = placement(matches, srcTrees, all, dir, idxN);
    writeJSON(path.join(work, "new-files.json"), fresh);
    writeJSON(path.join(work, "renamed-chunks.json"), renamed);
    const moved = await layout(dir, work, env, loc);
    log(`${version}: ${moved} files placed, ${fresh.length} new, ${renamed.length} chunk-named locations named after their exports`);
  });
}

if (import.meta.main) {
  const [cmd, version, ...rest] = process.argv.slice(2);
  if (cmd === "pristine") console.log(await pristine(version));
  else if (cmd === "tree") console.log(await commitTree(version));
  else if (cmd === "carry") console.log(await carry(version, rest));
  else { console.error("usage: names.js pristine <v> | tree <ref> | carry <v> <source>..."); process.exit(2); }
}
