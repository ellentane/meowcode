// Phases 4-5: choose names with agy. Writes decisions only (work/names/*.json);
// apply.js turns them into code.
//
//   bun name.js [--only a.js,b.js] [--stage T|L|all] [--concurrency 12] [--max 20]
//
// Stage T (module level) runs in dependency order, leaves first, so a module
// is named after the modules it imports have been: their final export names
// are visible in its code. Stage L (locals) for a module starts as soon as
// its own stage T is done, with every module-level and imported name final.
//
// Views: the module is printed with the not-yet-named bindings replaced by
// unique placeholders _$N, cut into windows at line boundaries; each window
// asks for the placeholders whose defining occurrence falls inside it.
import fs from "node:fs";
import path from "node:path";
import { ModuleModel, isIdent } from "./model.js";
import { ask, stats, setConcurrency } from "./llm.js";
import { SRC, WORK, readJSON, writeJSON, asciiOnly, generate , assertIndexFresh } from "./lib.js";
import { finalTopNames, importDesired } from "./plan.js";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1]; };
const ONLY = opt("only", null)?.split(",");
const STAGE = opt("stage", "all");
const DRY = argv.includes("--dry");
setConcurrency(+opt("concurrency", 12), +opt("max", 20));
const MODEL_T = opt("model-t", "codex:gpt-6-luna");
const MODEL_L = opt("model-l", "codex:gpt-6-luna");
const WIN_T = 60_000, MAX_T = 150;
const WIN_L = +opt("win", 60_000), MAX_L = +opt("max-targets", 200);
// Merged pass (module-level + locals in one view) sends each byte of code
// once instead of twice; used for modules with neither stage done yet.
const MERGE = !argv.includes("--no-merge");
const WIN_N = +opt("win", 60_000), MAX_N = +opt("max-targets", 200);

const NAMES = path.join(WORK, "names");
const index = readJSON(path.join(WORK, "index.json"));
const M = index.modules;
assertIndexFresh(index);
const nfile = (mod) => path.join(NAMES, mod.replaceAll("/", "__") + ".json");
export const loadNames = (mod) => readJSON(nfile(mod), { top: {}, final: {}, locals: {}, done: {} });
const names = {};
const isMinified = (mod) => fs.readFileSync(path.join(SRC, mod), "utf8").startsWith("// @bun");
const mods = Object.keys(M).filter((m) => isMinified(m) && (!ONLY || ONLY.includes(m)));
for (const m of Object.keys(M)) names[m] = loadNames(m);
const save = (mod) => writeJSON(nfile(mod), names[mod]);
// keys whose names came over from the previous release (tools/upstream/transfer.js)
const carriedOf = (mod) => names[mod].carried ? new Set(names[mod].carried) : null;

const SCHEMA = {
  type: "object",
  properties: { names: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"], additionalProperties: false } } },
  required: ["names"],
  additionalProperties: false,
};

// importers per module, for the "exported, used by N modules" hint
const importers = {};
for (const [f, m] of Object.entries(M)) {
  for (const i of m.imports) (importers[i.from] ??= new Set()).add(f);
  for (const l of m.loads) if (l.from) (importers[l.from] ??= new Set()).add(f);
}

function kindOf(b) {
  const d = b.declNode;
  if (b.kind === "hoisted" || d?.type === "FunctionDeclaration") return "function";
  if (d?.type === "ClassDeclaration" || d?.type === "ClassExpression") return "class";
  if (b.kind === "param") return "param";
  if (d?.type === "VariableDeclarator") {
    const init = d.init?.type;
    if (!init) return b.kind + " (assigned later)";
    if (/Function/.test(init)) return b.kind + " = function";
    if (init === "ClassExpression") return "class";
    return b.kind;
  }
  if (d?.type === "CatchClause") return "caught error";
  return b.kind;
}

// Occurrence that best shows what a binding is.
function defOcc(b) {
  const decl = b.occ.find((o) => o.node === b.babel.identifier) ?? b.occ[0];
  if (b.declNode?.type === "VariableDeclarator" && !b.declNode.init) {
    const asg = b.occ.find((o) => o.parent?.type === "AssignmentExpression" && o.parentKey === "left");
    if (asg) return asg;
  }
  return decl;
}

// Print the module (minus import/export statements) with def markers and
// cut it into windows.
function buildWindows(model, targets, winSize, maxTargets) {
  const marks = new Map(); // placeholder -> occ node
  for (const { b, ph } of targets) { const o = defOcc(b); marks.set(ph, o.node); o.node.name = ph + "__DEF"; }
  const body = model.ast.program.body.filter((s) => !/^Import|^Export(Named|All)Declaration$/.test(s.type) || s.declaration);
  let text = body.map((s) => generate(s, { comments: false, jsescOption: { minimal: true } }).code).join("\n");
  for (const [ph, node] of marks) node.name = ph;
  text = asciiOnly(text);
  // strip markers, remembering where each def lands
  const defAt = new Map();
  let clean = "", last = 0;
  for (const mm of text.matchAll(/(_\$\d+)__DEF/g)) {
    clean += text.slice(last, mm.index) + mm[1];
    defAt.set(mm[1], clean.length);
    last = mm.index + mm[0].length;
  }
  clean += text.slice(last);
  const byPos = [...defAt.entries()].sort((a, b) => a[1] - b[1]);
  const windows = [];
  let start = 0, k = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + winSize);
    if (end < clean.length) { const nl = clean.lastIndexOf("\n", end); if (nl > start) end = nl + 1; }
    const ids = [];
    while (k < byPos.length && byPos[k][1] < end && ids.length < maxTargets) ids.push(byPos[k++][0]);
    if (ids.length === maxTargets && k < byPos.length && byPos[k][1] < end) {
      // too many targets: end this window just before the next one's line
      const nl = clean.lastIndexOf("\n", byPos[k][1]);
      if (nl > start) end = nl + 1;
    }
    if (ids.length) windows.push({ code: clean.slice(start, end), ids });
    start = end;
  }
  return windows;
}

const COMMON = `The code is one slice of one module of "Meowcode", a terminal coding-assistant CLI: Bun runtime, a React + Ink terminal UI (jsx()/createElement calls, React Compiler memo caches), Node APIs, and many bundled npm libraries. It was minified and has been reformatted; string literals, property names and comments are original.

Naming rules:
- Valid JavaScript identifier, ASCII only, at most 40 characters, not a reserved word or common global.
- camelCase for functions and variables, PascalCase for classes and React components (functions that return jsx()/createElement), UPPER_SNAKE_CASE only for module-level constants holding fixed primitives, regexes or static config tables.
- If the code is a recognisable npm library (react, ink, zod, yaml, lodash, ajv, semver, chalk, ...), use that library's real names where you know them.
- Ground names in the code: string literals, property names, event and telemetry names, error messages, parameters' usage.
- Be specific (loadUserSettings, not load). Never answer with placeholders, numbered names or temp/foo/data1.
- Answer every target exactly once, as {"id": "_$12", "name": "..."}.`;

function promptT(win, info) {
  return `You are recovering lost names in minified JavaScript.

${COMMON}

Identifiers of the form _$<number> are placeholders for MODULE-LEVEL declarations whose names were lost. Name each one listed in TARGETS. Other identifiers are either already-final names (imports from other modules; longer names) or minified local variables (1-3 letters, ignore them).

TARGETS (${win.ids.length}):
${win.ids.map((id) => `${id}: ${info.get(id)}`).join("\n")}

CODE:
\`\`\`js
${win.code}
\`\`\``;
}

function promptL(win, info) {
  return `You are recovering lost names in minified JavaScript.

${COMMON}
- Short conventional names are fine where idiomatic: i/j for loop counters, err for caught errors, a/b in sort comparators, $ for a React Compiler memo cache (the array returned by a call like c(12) and indexed $[0], $[1], ...).

Identifiers of the form _$<number> are placeholders for LOCAL variables, parameters and inner functions. All module-level and imported names are already final. Name each placeholder listed in TARGETS. Placeholders not in TARGETS are named elsewhere.

TARGETS (${win.ids.length}):
${win.ids.map((id) => `${id}: ${info.get(id)}`).join("\n")}

CODE:
\`\`\`js
${win.code}
\`\`\``;
}

function validator(ids) {
  const want = new Set(ids);
  return (out) => {
    if (!Array.isArray(out?.names)) throw new Error("no names array");
    const got = out.names.filter((n) => want.has(n.id) && isIdent(n.name) && n.name.length <= 48 && !/^_\$\d/.test(n.name));
    if (got.length < Math.ceil(want.size * 0.9)) throw new Error(`only ${got.length}/${want.size} usable names`);
  };
}

async function askWindows(mod, stage, windows, info, mk, model) {
  const result = new Map();
  if (DRY) {
    const sizes = windows.map((w) => mk(w, info).length);
    stats.dryBytes = (stats.dryBytes ?? 0) + sizes.reduce((a, x) => a + x, 0); stats.dryCalls = (stats.dryCalls ?? 0) + windows.length;
    console.log(`  dry ${stage} ${mod}: ${windows.length} windows, ${windows.reduce((a, w) => a + w.ids.length, 0)} targets, prompt KB ${sizes.map((x) => (x / 1024).toFixed(0)).join(",")}`);
    if (windows[0]) fs.writeFileSync(path.join(WORK, `sample-${stage}-${mod.replaceAll("/", "__")}.txt`), mk(windows[0], info));
    return result;
  }
  await Promise.all(windows.map(async (w, i) => {
    try {
      const out = await ask({ prompt: mk(w, info), schema: SCHEMA, model, validate: validator(w.ids), tag: `${stage}:${mod}#${i}`, acceptPartial: true });
      for (const n of out.names) if (w.ids.includes(n.id) && isIdent(n.name) && !/^_\$\d/.test(n.name)) result.set(n.id, n.name);
    } catch (e) {
      result.failed = (result.failed ?? 0) + 1;
      console.error(`  ${stage} ${mod}#${i}: ${e.message.slice(0, 160)} (will retry on next run)`);
    }
  }));
  return result;
}

// All targets of one stage. The validator accepts a window whose answer names 90% of its targets,
// and that answer is cached under the window's prompt, so asking the same window again changes
// nothing: whatever is left is asked again in new windows of only those targets (new prompts,
// fresh answers), up to three asks in all.
async function askAll(mod, stage, model, targets, info, mk, modelName, winSize, maxTargets) {
  const got = new Map();
  let todo = targets, failed = 0;
  for (let round = 0; round < 3 && todo.length; round++) {
    const res = await askWindows(mod, round ? `${stage}+${round}` : stage, buildWindows(model, todo, winSize, maxTargets), info, mk, modelName);
    for (const [k, v] of res) got.set(k, v);
    failed += res.failed ?? 0;
    if (res.failed) break;
    todo = todo.filter((t) => !got.has(t.ph));
  }
  got.failed = failed;
  return got;
}

// The names `mod` may see of other modules: all but those of import-cycle mates after it in the
// cycle's order (see scheduling), which may or may not be done when it runs.
const visibleTo = (mod) => new Proxy(names, {
  get: (o, dep) => (typeof dep === "string" && dep !== mod && sccOf[dep] === sccOf[mod] && !(rank[dep] < rank[mod]) ? { ...o[dep], final: {} } : o[dep]),
});

// Module with every import renamed to its dependency's final export name.
function modelWithImports(mod, renameTop) {
  const code = fs.readFileSync(path.join(SRC, mod), "utf8");
  const model = new ModuleModel(code, mod);
  if (renameTop) finalTopNames(model, names[mod].top, carriedOf(mod));
  for (const [b, desired] of importDesired(model, mod, visibleTo(mod), index, carriedOf(mod))) model.rename(b, desired);
  return model;
}

async function stageT(mod) {
  const model = modelWithImports(mod, false);
  const exp = new Set(Object.values(M[mod].exports));
  const users = importers[mod]?.size ?? 0;
  const targets = [];
  const info = new Map();
  let n = 0;
  for (const b of model.binds) {
    if (!b.top || b.kind === "module" || b.frozen || b.scope === null) continue;
    if (names[mod].top[b.orig]) continue;
    const ph = `_$${n++}`;
    model.setName(b, ph);
    targets.push({ b, ph });
    info.set(ph, kindOf(b) + (exp.has(b.orig) ? `, exported (module has ${users} importers)` : ""));
  }
  if (targets.length) {
    const got = await askAll(mod, "T", model, targets, info, promptT, MODEL_T, WIN_T, MAX_T);
    for (const { b, ph } of targets) if (got.has(ph)) names[mod].top[b.orig] = got.get(ph);
    if (got.failed) { save(mod); throw new Error(`${got.failed} window(s) failed; module stays pending`); }
  }
  // final (collision-resolved) module-level names, computed exactly as apply.js does
  const fresh = new ModuleModel(fs.readFileSync(path.join(SRC, mod), "utf8"), mod);
  names[mod].final = finalTopNames(fresh, names[mod].top, carriedOf(mod));
  if (DRY) return;
  names[mod].done.T = true;
  save(mod);
}

function promptN(win, info) {
  return `You are recovering lost names in minified JavaScript.

${COMMON}
- For locals, short conventional names are fine where idiomatic: i/j for loop counters, err for caught errors, a/b in sort comparators, $ for a React Compiler memo cache (the array returned by a call like c(12) and indexed $[0], $[1], ...).

Identifiers of the form _$<number> are placeholders whose names were lost: module-level declarations and local variables, parameters and inner functions; TARGETS gives the kind of each. Other identifiers are already-final names (imports from other modules). Name every placeholder listed in TARGETS. Placeholders not in TARGETS are named elsewhere.

TARGETS (${win.ids.length}):
${win.ids.map((id) => `${id}: ${info.get(id)}`).join("\n")}

CODE:
\`\`\`js
${win.code}
\`\`\``;
}

async function stageN(mod) {
  const model = modelWithImports(mod, false);
  const exp = new Set(Object.values(M[mod].exports));
  const users = importers[mod]?.size ?? 0;
  const targets = [];
  const info = new Map();
  let n = 0;
  for (const b of model.binds) {
    if (!b.top || b.kind === "module" || b.frozen || b.scope === null || names[mod].top[b.orig]) continue;
    const ph = `_$${n++}`;
    model.setName(b, ph);
    targets.push({ b, ph, top: true });
    info.set(ph, "module-level " + kindOf(b) + (exp.has(b.orig) ? `, exported (module has ${users} importers)` : ""));
  }
  for (const b of model.binds) {
    if (b.top || b.scope === null || b.frozen || names[mod].locals[b.key]) continue;
    const ph = `_$${n++}`;
    model.setName(b, ph);
    targets.push({ b, ph, top: false });
    info.set(ph, "local " + kindOf(b));
  }
  if (targets.length) {
    const got = await askAll(mod, "N", model, targets, info, promptN, MODEL_T, WIN_N, MAX_N);
    for (const { b, ph, top } of targets) {
      if (!got.has(ph)) continue;
      if (top) names[mod].top[b.orig] = got.get(ph);
      else names[mod].locals[b.key] = got.get(ph);
    }
    if (got.failed) { save(mod); throw new Error(`${got.failed} window(s) failed; module stays pending`); }
  }
  const fresh = new ModuleModel(fs.readFileSync(path.join(SRC, mod), "utf8"), mod);
  names[mod].final = finalTopNames(fresh, names[mod].top, carriedOf(mod));
  if (DRY) return;
  names[mod].done.T = names[mod].done.L = true;
  save(mod);
}

async function stageL(mod) {
  const model = modelWithImports(mod, true);
  const targets = [];
  const info = new Map();
  let n = 0;
  for (const b of model.binds) {
    if (b.top || b.scope === null || b.frozen) continue;
    if (names[mod].locals[b.key]) continue;
    const ph = `_$${n++}`;
    model.setName(b, ph);
    targets.push({ b, ph });
    info.set(ph, kindOf(b));
  }
  if (targets.length) {
    const got = await askAll(mod, "L", model, targets, info, promptL, MODEL_L, WIN_L, MAX_L);
    for (const { b, ph } of targets) if (got.has(ph)) names[mod].locals[b.key] = got.get(ph);
    if (got.failed) { save(mod); throw new Error(`${got.failed} window(s) failed; module stays pending`); }
  }
  if (DRY) return;
  names[mod].done.L = true;
  save(mod);
}

// ---- scheduling -------------------------------------------------------------
const deps = {};
for (const m of mods) {
  const d = new Set();
  for (const i of M[m].imports) if (M[i.from] && i.from !== m) d.add(i.from);
  for (const l of M[m].loads) if (l.from && M[l.from] && l.from !== m) d.add(l.from);
  deps[m] = [...d].filter((x) => mods.includes(x));
}
// Tarjan SCC (iterative)
const sccOf = {};
{
  let idx = 0; const st = [], on = new Set(), num = {}, low = {}; let c = 0;
  for (const root of mods) {
    if (num[root] !== undefined) continue;
    const work = [[root, 0]];
    while (work.length) {
      const [v, i] = work.at(-1);
      if (i === 0) { num[v] = low[v] = idx++; st.push(v); on.add(v); }
      if (i < deps[v].length) {
        work.at(-1)[1]++;
        const w = deps[v][i];
        if (num[w] === undefined) work.push([w, 0]);
        else if (on.has(w)) low[v] = Math.min(low[v], num[w]);
      } else {
        work.pop();
        if (work.length) { const u = work.at(-1)[0]; low[u] = Math.min(low[u], low[v]); }
        if (low[v] === num[v]) { let w; do { w = st.pop(); on.delete(w); sccOf[w] = c; } while (w !== v); c++; }
      }
    }
  }
}
// Inside an import cycle no order is right, and naming its modules concurrently made a module's
// prompt show a cycle-mate's new names or not depending on which finished first: a rerun asked
// different questions (and paid for them) and its names were not reproducible. Each cycle gets a
// fixed order (fewest imports inside the cycle first, then by path); a module waits for the
// cycle-mates it imports that come before it, and sees nothing of those after it (visibleTo).
const rank = {};
{
  const members = {};
  for (const m of mods) (members[sccOf[m]] ??= []).push(m);
  for (const list of Object.values(members)) {
    const left = new Set(list);
    for (let r = 0; left.size; r++) {
      let best = null, fewest = Infinity;
      for (const m of [...left].sort()) {
        const n = deps[m].filter((d) => d !== m && left.has(d)).length;
        if (n < fewest) { fewest = n; best = m; }
      }
      rank[best] = r;
      left.delete(best);
    }
  }
}
const blockers = (m) => deps[m].filter((d) => sccOf[d] !== sccOf[m] || rank[d] < rank[m]);
// longest chain of dependents above each module: schedule tall ones first
const dependents = {};
for (const m of mods) for (const d of blockers(m)) (dependents[d] ??= []).push(m);
const height = {};
const h = (m, seen = new Set()) => {
  if (height[m] !== undefined) return height[m];
  if (seen.has(m)) return 0;
  seen.add(m);
  height[m] = 1 + Math.max(0, ...(dependents[m] ?? []).map((x) => h(x, seen)));
  return height[m];
};
for (const m of mods) h(m);

const t0 = Date.now();
let doneT = 0, doneL = 0;
const tasks = new Set();
const pendingT = new Set(mods.filter((m) => !names[m].done.T));
const runningT = new Set();
const report = () => console.log(`[${((Date.now() - t0) / 60000).toFixed(1)}m] T ${doneT}/${mods.length} L ${doneL}/${mods.length}  llm: cost $${(stats.cost ?? 0).toFixed(2)} calls ${stats.calls} cached ${stats.cached} retries ${stats.retries} failed ${stats.failed} limit ${stats.limit} active ${stats.active}  tok in ${(stats.inTok / 1e6).toFixed(1)}M out ${(stats.outTok / 1e6).toFixed(2)}M`);
const timer = setInterval(report, 60_000);

function startL(m) {
  if (STAGE === "T" || names[m].done.L) { doneL++; return; }
  const p = stageL(m).catch((e) => console.error("L", m, e.stack)).finally(() => { doneL++; tasks.delete(p); });
  tasks.add(p);
}
for (const m of mods) if (names[m].done.T) { doneT++; startL(m); }

if (STAGE === "L") {
  for (const m of mods) if (!names[m].done.T) console.error("L needs T first:", m);
} else {
  await new Promise((resolveAll) => {
    const pump = () => {
      // keep enough modules in flight to fill the agy pool, but bounded for memory
      const ready = [...pendingT].filter((m) => blockers(m).every((d) => names[d].done.T || !pendingT.has(d) && !runningT.has(d)))
        .sort((a, b) => height[b] - height[a]);
      for (const m of ready) {
        if (runningT.size >= stats.limit * 2) break;
        pendingT.delete(m);
        runningT.add(m);
        const run = MERGE && !names[m].done.L ? stageN : stageT;
        const p = run(m).catch((e) => console.error("T", m, e.stack)).finally(() => {
          runningT.delete(m); doneT++; tasks.delete(p); startL(m); pump();
          if (!pendingT.size && !runningT.size) resolveAll();
        });
        tasks.add(p);
      }
      if (!pendingT.size && !runningT.size) resolveAll();
    };
    pump();
  });
}
while (tasks.size) await Promise.all([...tasks]);
clearInterval(timer);
report();
if (DRY) console.log(`dry: ${stats.dryCalls} calls, ${(stats.dryBytes / 1e6).toFixed(1)} MB of prompts`);
