// customize: named upstream tree + customize/ -> the fork's source tree.
//
//   rebrand (code: exact -> header -> phrases -> renames -> words) -> rebrand assets
//   -> add customize/added -> patches (each applied, then asserted)
//
// An overlay (lib/overlay.js), when there is one, adds its added files and patches as if they
// were in customize/; its patches run in number order with ours.
//
// Every patch runs even when one fails, so a release that moved one anchor reports exactly
// that patch. The result is checked: no brand terms in code or assets, every patch asserted.
// All steps share one tree (lib/patch.js openTree): the code is read once and held in memory.
//
//   bun tools/fork/stages/customize.js <named-tree> <out> [--result <file.json>]
//   bun tools/fork/stages/customize.js --check <tree>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { applyRebrand } from "../lib/rebrand.js";
import { rebrandAssets } from "../lib/assets.js";
import { openTree, parseModule, AnchorMissing } from "../lib/patch.js";
import { REPO, LOG_T0, sh, log, readJSON, writeJSON } from "../lib/run.js";
import { findOverlay, withStagedPatches, overlayError } from "../lib/overlay.js";


const CUSTOMIZE = path.join(REPO, "customize");
const ADDED = path.join(CUSTOMIZE, "added/src");
const require = createRequire(import.meta.url);

const PATCHES = path.join(CUSTOMIZE, "patches");

async function importPatches(dir, extra = {}) {
  const out = [];
  // read afresh each time: repair's gate customizes again in this process after the fix edits
  // the patches, and Bun would hand back the modules as first imported (a query string doesn't help)
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort()) {
    delete require.cache[path.join(dir, f)];
    out.push({ file: f, ...(await import(pathToFileURL(path.join(dir, f)).href)).default, ...extra });
  }
  return out;
}

// customize/patches and the overlay's (lib/overlay.js), in one number order; `use` gets the list
// while the overlay's patches are importable (they are copied under the repo for that). An overlay
// patch carries `overlay` (its directory). The same file name or id in both is an error.
export async function withPatches(use, { dir = PATCHES, overlay = dir === PATCHES ? findOverlay() : null } = {}) {
  const own = await importPatches(dir);
  if (!overlay?.patches.length) return await use(own);
  return await withStagedPatches(overlay, REPO, async (staged) => {
    let theirs;
    try { theirs = await importPatches(staged, { overlay: overlay.dir }); }
    catch (e) { throw overlayError(`overlay ${overlay.dir}: a patch does not load: ${e.message}`); }
    const clash = theirs.filter((p) => own.some((o) => o.file === p.file || o.id === p.id)).map((p) => `${p.file} (${p.id})`);
    if (clash.length) throw overlayError(`overlay ${overlay.dir}: patch(es) clash with customize/patches by file name or id: ${clash.join(", ")}`);
    return await use([...own, ...theirs].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)));
  });
}

export const loadPatches = (dir = PATCHES, opts = {}) => withPatches((list) => list, { dir, ...opts });

// customize/added/src, then the overlay's added/src; an overlay file may not replace one of ours
export function copyAdded(tree, { overlay = null, added = ADDED } = {}) {
  const copied = [];
  const rec = (base, rel) => {
    for (const e of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { rec(base, r); continue; }
      tree.write(r, fs.readFileSync(path.join(base, r), "utf8"));
      copied.push(r);
    }
  };
  rec(added, "");
  if (overlay?.added.length) {
    const clash = overlay.added.filter((r) => copied.includes(r));
    if (clash.length) throw overlayError(`overlay ${overlay.dir}: added file(s) clash with customize/added/src: ${clash.join(", ")}`);
    rec(path.join(overlay.dir, "added/src"), "");
  }
  return copied;
}

const asTree = (t) => (typeof t === "string" ? openTree(t) : t);

// The names a module exports (`export { a, b as c }`, `export function d`, ...).
function exportsOf(text) {
  const names = new Set();
  for (const m of text.matchAll(/^export \{([^}]*)\}/gm))
    for (const part of m[1].split(",")) { const p = part.trim(); if (p) names.add(p.split(/\s+as\s+/).pop()); }
  for (const m of text.matchAll(/^export (?:async )?(?:function\*?|const|let|var|class) ([\w$]+)/gm)) names.add(m[1]);
  return names;
}

// the exported names a module defines itself, not ones it imports and passes on (vendor/ink's
// renderer re-exports the theme hooks, for one)
function ownExportsOf(text) {
  const imported = new Set();
  for (const m of text.matchAll(/^import \{([^}]*)\} from/gm))
    for (const part of m[1].split(",")) { const p = part.trim(); if (p) imported.add(p.split(/\s+as\s+/).pop()); }
  const names = new Set();
  for (const m of text.matchAll(/^export \{([^}]*)\}(?! from)/gm))
    for (const part of m[1].split(",")) {
      const p = part.trim();
      if (!p) continue;
      const [local, as = local] = p.split(/\s+as\s+/);
      if (!imported.has(local)) names.add(as);
    }
  for (const m of text.matchAll(/^export (?:async )?(?:function\*?|const|let|var|class) ([\w$]+)/gm)) names.add(m[1]);
  return names;
}

// The tree files `text` (the module at `rel`) imports every one of `want` from, by relative import.
function importSources(text, rel, want) {
  const out = [];
  for (const m of text.matchAll(/^import \{([^}]*)\} from "(\.\.?\/[^"]+)";$/gm)) {
    const names = m[1].split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    if (want.every((w) => names.includes(w))) out.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2])));
  }
  return out;
}

// Added files import carried modules by path, and carry decides the paths: a release can move a
// module (2.1.301 split React out of the file that was vendor/react/react.js). An import whose
// path is missing or doesn't export what it asks for is pointed at the one module that does,
// preferring the one that defines the names over modules that only pass them on; none or several
// is an error here, not a bundler failure later.
export function resolveAddedImports(tree, files) {
  const fixed = [], problems = [];
  let index = null; // rel -> export names, built only if some import needs it
  for (const rel of files.filter((f) => /\.m?js$/.test(f))) {
    let text = tree.read(rel);
    const next = text.replace(/^(import \{([^}]*)\} from ")(\.\.?\/[^"]+)(";)$/gm, (line, head, list, spec, tail) => {
      const want = list.split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean);
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      const has = (r) => { const t = tree.exists(r) ? tree.read(r) : null; return t != null && want.every((w) => exportsOf(t).has(w)); };
      if (has(target)) return line;
      index ??= new Map(tree.files().map((f) => [f, exportsOf(tree.read(f))]));
      let hits = [...index].filter(([f, names]) => !files.includes(f) && want.every((w) => names.has(w))).map(([f]) => f);
      if (hits.length > 1) {
        const own = hits.filter((f) => { const names = ownExportsOf(tree.read(f)); return want.every((w) => names.has(w)); });
        if (own.length === 1) hits = own;
        // several define the names (the carry can leave another function under the same name): the
        // one the modules passing the names on import them from (2.1.337's session store re-exports
        // currentSessionId from the module that defines it; a plugin module defines its own)
        else if (own.length > 1) {
          const sources = new Set(hits.filter((f) => !own.includes(f)).flatMap((f) => importSources(tree.read(f), f, want)));
          const named = own.filter((f) => sources.has(f));
          if (named.length === 1) hits = named;
        }
      }
      // still several: the one whose file name still ends in the name the import asks for (a move
      // changes the directory, the naming pass can give an unrelated function the same name)
      if (hits.length > 1) {
        const base = path.posix.basename(spec);
        const sameName = hits.filter((f) => path.posix.basename(f).endsWith(base));
        if (sameName.length === 1) hits = sameName;
      }
      if (hits.length !== 1) { problems.push(`${rel}: ${hits.length} modules export ${want.join(", ")} (${spec} doesn't)${hits.length ? `: ${hits.join(", ")}` : ""}`); return line; }
      let to = path.posix.relative(path.posix.dirname(rel), hits[0]);
      if (!to.startsWith(".")) to = `./${to}`;
      fixed.push(`${rel}: ${spec} -> ${to}`);
      return head + to + tail;
    });
    if (next !== text) tree.write(rel, next);
  }
  if (problems.length) throw new Error(`customize: imports of added files don't resolve:\n  ${problems.join("\n  ")}`);
  return fixed;
}

// `overlay`: lib/overlay.js's findOverlay() result, null for none, found afresh when left out;
// `dir`: the patches (tests pass their own)
export async function runPatches(target, { check = false, written, overlay, dir = PATCHES } = {}) {
  const tree = asTree(target);
  const results = [];
  await withPatches(async (patches) => {
    for (const p of patches) {
      const from = p.overlay ? { overlay: p.overlay } : {};
      try {
        if (!check) await p.apply(tree);
        await p.assert?.(tree);
        results.push({ id: p.id, ok: true, description: p.description, ...from });
      } catch (e) {
        results.push({ id: p.id, ok: false, why: e instanceof AnchorMissing ? `anchor missing: ${e.message}` : e.message, ...from });
      }
    }
  }, overlay === undefined ? { dir } : { dir, overlay });
  for (const f of tree.written) written?.add(f);
  return results;
}

// a failed patch as the gate reports it; an overlay patch is named with its overlay, and not as
// `patch <id>:`, the form repair reads the ids it may fix from
const problemOf = (p) => (p.overlay ? `overlay patch ${p.id} (${p.overlay}): ${p.why}` : `patch ${p.id}: ${p.why}`);

// the gate: what verify and `fork diff` rely on (`settled`: see applyRebrand)
export async function checkTree(target, { settled = null, overlay, dir = PATCHES } = {}) {
  const tree = asTree(target);
  const brand = await applyRebrand(tree, { check: true, quiet: true, settled });
  const assets = rebrandAssets(tree.root, { check: true });
  const patches = await runPatches(tree, { check: true, overlay, dir });
  const problems = [
    ...brand.remaining.map(([f, n]) => `brand: ${n}x ${f}`),
    ...assets.left.map((a) => `asset brand: ${a}`),
    ...patches.filter((p) => !p.ok).map(problemOf),
  ];
  return { ok: problems.length === 0, problems, patches, overlayFailed: patches.some((p) => !p.ok && p.overlay) };
}

// The newest model of each family the release's code names ("claude-opus-5-5"), as
// Map(family -> {id, name}), in the guide's family order. An id without a minor version
// (claude-opus-6) is named without one, as a release would be.
const FAMILIES = ["haiku", "sonnet", "opus", "fable"];
export function releaseModels(tree) {
  const newest = new Map();
  for (const f of tree.grepFiles('"claude-'))
    for (const [, family, major, minor] of tree.read(f).matchAll(/"claude-(haiku|sonnet|opus|fable)-(\d)(?:-(\d))?"/g)) {
      const v = [Number(major), Number(minor ?? 0), minor !== undefined], had = newest.get(family);
      if (!had || v[0] > had[0] || (v[0] === had[0] && v[1] > had[1])) newest.set(family, v);
    }
  const out = new Map();
  for (const f of FAMILIES.filter((x) => newest.has(x))) {
    const [major, minor, hasMinor] = newest.get(f);
    const version = hasMinor ? `${major}.${minor}` : `${major}`;
    out.set(f, { id: `claude-${f}-${version.replace(".", "-")}`, name: `Claude ${f[0].toUpperCase()}${f.slice(1)} ${version}` });
  }
  return out;
}

// The subagent guide's model entries (added/src/meow-subagent-models.js) are generated from
// Anthropic's docs by `bun fork guide`, which `bun fork update` runs. A release whose code knows
// a newer model of a family than they describe (by its quoted id, "claude-opus-5-5") is reported
// by name, so they get regenerated rather than going stale unnoticed. A warning, not a failure:
// the guide still describes models that exist.
export const staleGuideModels = (tree, modelsText) =>
  [...releaseModels(tree).values()].filter((m) => !modelsText.includes(`"${m.id}"`)).map((m) => m.name);

export async function customize(named, out) {
  if (fs.existsSync(out)) fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (sh("cp", ["-a", "--reflink=auto", named, out], { allowFail: true }).status !== 0) fs.cpSync(named, out, { recursive: true });
  fs.rmSync(path.join(out, ".complete"), { force: true });
  const overlay = findOverlay();
  if (overlay) log(`overlay: ${overlay.dir} (${overlay.patches.length} patch(es), ${overlay.added.length} added file(s))`);
  const tree = openTree(out);
  const { settled } = await applyRebrand(tree, { quiet: false });
  const a = rebrandAssets(out, { tree });
  log(`assets: ${a.edits} edits in ${a.files} files`);
  const added = copyAdded(tree, { overlay });
  log(`added ${added.length} file(s): ${added.join(", ")}`);
  let moved;
  try { moved = resolveAddedImports(tree, added); }
  catch (e) {
    // an overlay file's import is the overlay's to fix
    if (overlay?.added.some((r) => e.message.includes(`\n  ${r}: `))) throw overlayError(`${e.message}\ncustomize: an added file of the overlay at ${overlay.dir} is among them`);
    throw e;
  }
  for (const f of moved) log(`  import moved upstream: ${f}`);
  tree.written.clear();
  const written = new Set();
  const results = await runPatches(tree, { written, overlay });
  for (const r of results) log(`  ${r.ok ? "✓" : "✗"} ${r.id}${r.overlay ? " (overlay)" : ""}${r.ok ? "" : ` — ${r.why}`}`);
  // a patch that leaves a module unparseable must fail here, not in the bundler or at runtime
  const broken = [];
  // largest last: those parses stay cached for the gate's patch asserts below
  for (const f of [...written].sort((x, y) => tree.read(x).length - tree.read(y).length)) {
    try { await parseModule(tree, f, { strict: true }); }
    catch (e) { broken.push(`${f}: ${e.message}`); }
  }
  if (broken.length) throw new Error(`customize: patches left ${broken.length} module(s) unparseable:\n  ${broken.join("\n  ")}`);
  const gate = await checkTree(tree, { settled, overlay });
  if (!gate.ok) {
    const failure = Object.assign(new Error(`customize: ${gate.problems.length} problem(s):\n  ${gate.problems.slice(0, 12).join("\n  ")}`), { gate });
    if (gate.overlayFailed) Object.assign(failure, { overlay: true, message: `${failure.message}\ncustomize: a patch of the overlay at ${overlay.dir} failed; fix it there (repair does not touch the overlay)` });
    throw failure;
  }
  log(`customize: ${results.length} patches applied${overlay ? ` (${results.filter((r) => r.overlay).length} from the overlay)` : ""}, brand clean (code + assets)`);
  const stale = staleGuideModels(tree, fs.readFileSync(path.join(ADDED, "meow-subagent-models.js"), "utf8"));
  if (stale.length) log(`subagent guide: this release knows ${stale.join(", ")}, which the guide doesn't describe yet: run \`bun fork guide\` (customize/added/src/meow-subagent-models.js)`);
  // what the fork depends on finding: the upstream files patches edited, and the ones the added
  // files import (the drill moves exactly these)
  const imported = added.flatMap((f) => [...tree.read(f).matchAll(/^import [^"]*"(\.\.?\/[^"]+)";$/gm)].map((m) => path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]))));
  const touched = [...new Set([...written, ...imported])].filter((f) => !added.includes(f) && tree.exists(f)).sort();
  return { results, touched };
}

// A child that ends when its parent does. The child is the parent's only to kill: a SIGTERM or
// SIGKILL sent to the build's pid alone (`kill <pid>`, a pid-targeted cancel) would otherwise
// leave a customize of several GB running, still writing the tree a rerun of the same id then
// customizes again. `parent` is the pid it was started by: once this process's parent is another
// (the dead parent's children go to init or a subreaper), it exits, checked at once and every
// `everyMs` (the timer does not keep the process alive). Ctrl-C reaches the whole group anyway.
export function exitWithParent(parent, { everyMs = 250, exit = () => process.exit(1) } = {}) {
  const gone = () => process.ppid !== parent;
  if (gone()) return exit();
  const timer = setInterval(() => {
    if (gone()) {
      clearInterval(timer);
      exit();
    }
  }, everyMs);
  timer.unref?.();
  return timer;
}

// The child's command. It runs the interpreter this process runs on, by its own path, not
// whatever `bun` is first on PATH: through a shim that is not exec'd (a shell wrapper around the
// real binary) the child's parent would be the shim's shell, not this process, and the parent
// check would end it at once.
export function customizeArgv(named, out, result) {
  return [process.execPath, import.meta.filename, named, out, "--result", result];
}

// customize() in a child process. Its rebrand workers, ASTs and in-memory tree peak at several
// GB, and a process that ran it keeps 3-4 GB of RSS afterwards (the parse cache, and pages the
// heap does not hand back), right through build and verify, where the test suite adds its own
// peak. A child gives all of it back when it exits. Its log lines pass through on this process's
// clock; the result, or the failure's message, comes back in a JSON file. Each child loads the
// patches afresh, so repair's gate sees the patches as the fix left them.
export async function customizeApart(named, out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const result = path.join(path.dirname(out), `.customize-${process.pid}.json`);
  fs.rmSync(result, { force: true });
  const child = Bun.spawn(customizeArgv(named, out, result), {
    cwd: REPO, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, MEOWCODE_FORK_LOG_T0: String(LOG_T0), MEOWCODE_FORK_PARENT: String(process.pid) },
  });
  const code = await child.exited;
  const r = readJSON(result);
  fs.rmSync(result, { force: true });
  if (r?.ok) return { results: r.results, touched: r.touched };
  throw Object.assign(new Error(r?.error ?? `customize: the child process ended (${child.signalCode ?? `exit ${code}`}) without a result`), r?.overlay ? { overlay: true } : {});
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--check") {
    const g = await checkTree(path.resolve(args[1]));
    console.log(g.ok ? "clean" : g.problems.join("\n"));
    process.exit(g.ok ? 0 : 1);
  }
  // started by customizeApart: end with that process
  if (process.env.MEOWCODE_FORK_PARENT) exitWithParent(Number(process.env.MEOWCODE_FORK_PARENT));
  const at = args.indexOf("--result");
  const result = at >= 0 ? path.resolve(args.splice(at, 2)[1]) : null;
  const [named, out] = args;
  if (!named || !out) { console.error("usage: customize.js <named-tree> <out> [--result <file.json>] | --check <tree>"); process.exit(2); }
  try {
    const r = await customize(path.resolve(named), path.resolve(out));
    if (result) writeJSON(result, { ok: true, ...r });
  } catch (e) {
    if (result) writeJSON(result, { ok: false, error: e.message, overlay: e.overlay === true });
    else console.error(e.message);
    process.exit(1);
  }
}
