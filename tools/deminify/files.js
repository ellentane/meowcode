// Phase 6: give the chunk files descriptive paths.
//
//   bun files.js propose      ask the LLM for a path per module -> work/paths.json
//   bun files.js apply        move files, rewrite every reference -> work/chunk-map.json
//
// A module's summary (its exports, top-level declarations and characteristic
// strings, after renaming) is what the LLM sees. Modules that locate files
// relative to themselves (import.meta.dirname / dir / url, __dirname) stay
// directly in src/ so those lookups keep resolving; they still get a
// descriptive file name. References to chunks are always import specifiers
// (absolute /.../src/chunk-x.js, or ./chunk-x.js from hand-written files), so
// applying is a textual path rewrite, checked afterwards by index.js.
import fs from "node:fs";
import path from "node:path";
import { listModules, parseFile, traverse, isImportMetaRequire, SRC, ROOT, WORK, readJSON, writeJSON } from "./lib.js";
import { ask, setConcurrency, stats } from "./llm.js";

const cmd = process.argv[2];
const mi = process.argv.indexOf("--model");
const MODEL = mi > 0 ? process.argv[mi + 1] : "codex:gpt-6-luna";
const PATHS = process.env.PATHS_FILE ?? path.join(WORK, "paths.json");
const chunks = listModules().map((f) => path.relative(SRC, f)).filter((m) => /^chunk-[a-z0-9]{8}\.js$/.test(m));
const SELF_LOCATING = /import\.meta\.(url|dir|dirname|path|filename|file)\b|__dirname|__filename/;

function summarize(mod) {
  const code = fs.readFileSync(path.join(SRC, mod), "utf8");
  const ast = parseFile(code, mod);
  const exports = [], decls = [], strings = new Map();
  traverse(ast, {
    ExportSpecifier(p) { exports.push(p.node.exported.name ?? p.node.exported.value); },
    Program(p) {
      for (const s of p.node.body) {
        if (s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") decls.push(s.id.name);
        if (s.type === "VariableDeclaration") for (const d of s.declarations) if (d.id.type === "Identifier") decls.push(d.id.name);
      }
    },
    StringLiteral(p) {
      const v = p.node.value;
      if (p.parent.type === "ImportDeclaration" || v.includes("/src/chunk-") || v.length < 4 || v.length > 80) return;
      strings.set(v, (strings.get(v) ?? 0) + 1);
    },
  });
  const topStrings = [...strings.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([s]) => JSON.stringify(s));
  return [
    `size: ${(code.length / 1024).toFixed(0)} KB`,
    `exports: ${exports.slice(0, 40).join(", ")}${exports.length > 40 ? ` (+${exports.length - 40})` : ""}`,
    `declarations: ${decls.slice(0, 50).join(", ")}${decls.length > 50 ? ` (+${decls.length - 50})` : ""}`,
    `strings: ${topStrings.join(", ")}`,
  ].join("\n");
}

const SCHEMA = {
  type: "object",
  properties: { files: { type: "array", items: { type: "object", properties: { id: { type: "string" }, path: { type: "string" } }, required: ["id", "path"], additionalProperties: false } } },
  required: ["files"],
  additionalProperties: false,
};

const GUIDE = `You are organising the modules of "Meowcode", a terminal coding-assistant CLI (Bun, React + Ink terminal UI, many bundled npm libraries), into a source tree. Each module below was a bundler chunk; its identifiers have been recovered. Propose a file path for each one.

Rules:
- Path relative to src/, lowercase kebab-case segments, ending in .js, at most 3 directories deep, e.g. "ui/components/permission-dialog.js".
- Use these top-level directories where they fit (add another only when none does):
  vendor/<npm-package>/  third-party library code (react, ink, zod, yaml, ajv, lodash, semver, undici, ...)
  ink/                   Meowcode's terminal renderer and layout engine
  ui/components/  ui/screens/  ui/hooks/  ui/theme/
  commands/              slash commands and CLI subcommands
  tools/                 the agent's tools (bash, edit, read, grep, web fetch, ...)
  services/api/  services/mcp/  services/auth/  services/telemetry/  services/<other>/
  agent/                 conversation loop, prompts, context, compaction, subagents
  plugins/  skills/  hooks/  config/  settings/  sessions/  git/  platform/  utils/  app/ (startup, entry, wiring)
- The file name says what the module is about (its main export or theme), not a generic word like "index", "misc" or "utils".
- Small modules that only hold a few constants or one helper still get a specific name.
- Answer every id exactly once.`;

if (cmd === "propose") {
  setConcurrency(12, 16);
  const out = readJSON(PATHS, {});
  const todo = chunks.filter((m) => !out[m]);
  const BATCH = 25;
  const batches = [];
  for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
  console.log(`propose: ${todo.length} modules in ${batches.length} calls`);
  await Promise.all(batches.map(async (batch, bi) => {
    const ids = batch.map((_, i) => `m${i}`);
    const prompt = `${GUIDE}\n\n` + batch.map((m, i) => `### ${ids[i]}\n${summarize(m)}`).join("\n\n");
    try {
      const res = await ask({
        prompt, schema: SCHEMA, model: MODEL, tag: `files#${bi}`,
        validate: (o) => { if ((o.files ?? []).filter((f) => ids.includes(f.id)).length < batch.length * 0.9) throw new Error("too few paths"); },
      });
      for (const f of res.files) {
        const i = ids.indexOf(f.id);
        if (i >= 0) out[batch[i]] = f.path;
      }
      writeJSON(PATHS, out);
    } catch (e) {
      console.error(`batch ${bi}: ${e.message}`);
    }
  }));
  writeJSON(PATHS, out);
  console.log(`propose: ${Object.keys(out).length}/${chunks.length} have paths; agy/codex calls ${stats.calls}`);
} else if (cmd === "refine") {
  // 1. fold variant vendor package dirs together; 2. give colliding proposals distinct names
  const out = readJSON(PATHS, {});
  const VENDOR = [[/^vendor\/aws-sdk-([^/]+)\//, "vendor/aws-sdk/$1/"], [/^vendor\/aws-credential-providers\//, "vendor/aws-sdk/credential-providers/"],
    [/^vendor\/opentelemetry-([^/]+)\//, "vendor/opentelemetry/$1/"], [/^vendor\/modelcontextprotocol-sdk\//, "vendor/mcp-sdk/"],
    [/^vendor\/smithy-([^/]+)\//, "vendor/smithy/$1/"]];
  for (const [m, p] of Object.entries(out)) {
    let q = p;
    for (const [re, to] of VENDOR) q = q.replace(re, to);
    out[m] = q;
  }
  const groups = {};
  for (const [m, p] of Object.entries(out)) (groups[p] ??= []).push(m);
  const dup = Object.entries(groups).filter(([, ms]) => ms.length > 1);
  setConcurrency(12, 16);
  const BATCH = 8;
  const calls = [];
  for (let i = 0; i < dup.length; i += BATCH) calls.push(dup.slice(i, i + BATCH));
  console.log(`refine: ${dup.length} colliding paths in ${calls.length} calls`);
  await Promise.all(calls.map(async (gs, ci) => {
    const ids = [];
    let body = "";
    for (const [p, ms] of gs) {
      body += `\n## All of these were proposed as ${p}; give each a distinct, more specific file name in the same directory\n`;
      for (const m of ms) { const id = `m${ids.length}`; ids.push([id, m]); body += `### ${id}\n${summarize(m)}\n`; }
    }
    try {
      const res = await ask({ prompt: `${GUIDE}\n${body}`, schema: SCHEMA, model: MODEL, tag: `refine#${ci}`,
        validate: (o) => { if ((o.files ?? []).length < ids.length * 0.9) throw new Error("too few paths"); } });
      for (const f of res.files) { const hit = ids.find(([id]) => id === f.id); if (hit) out[hit[1]] = f.path; }
    } catch (e) { console.error(`refine ${ci}: ${e.message}`); }
  }));
  writeJSON(PATHS, out);
  const c = {};
  for (const v of Object.values(out)) c[v] = (c[v] ?? 0) + 1;
  console.log(`refine: ${Object.values(c).filter((n) => n > 1).length} paths still shared (apply suffixes those)`);
} else if (cmd === "apply") {
  const proposed = readJSON(PATHS, {});
  const taken = new Set(fs.readdirSync(SRC)); // never collide with existing non-chunk files
  const map = {};
  for (const m of chunks) {
    let p = (proposed[m] ?? `misc/${m}`).toLowerCase()
      .replace(/\\/g, "/").replace(/^\/+|^src\//, "")
      .split("/").map((s) => s.replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "")).filter(Boolean).join("/");
    if (!p.endsWith(".js")) p += ".js";
    if (p.split("/").length > 4) p = p.split("/").slice(0, 3).join("/") + "/" + p.split("/").at(-1);
    if (SELF_LOCATING.test(fs.readFileSync(path.join(SRC, m), "utf8"))) p = path.basename(p); // stays in src/
    let q = p, i = 2;
    while (taken.has(q)) q = p.replace(/\.js$/, `-${i++}.js`);
    taken.add(q);
    map[m] = q;
  }
  // rewrite references in every text file of the program (and the docs/tests)
  const absOld = (m) => path.join(SRC, m);
  const re = /((?:\/[^"'`\s]*?)?\/src\/|\.\/)(chunk-[a-z0-9]{8}\.js)/g;
  const textFiles = [
    ...listModules(), path.join(SRC, "audio-capture.js"), path.join(SRC, "clipboard-napi.js"),
  ];
  let refs = 0;
  for (const f of new Set(textFiles)) {
    const code = fs.readFileSync(f, "utf8");
    const out = code.replace(re, (all, prefix, name) => {
      if (!map[name]) return all;
      if (prefix === "./" && path.dirname(f) !== SRC) return all; // relative refs only exist in src/-level files
      refs++;
      return prefix + map[name];
    });
    if (out !== code) fs.writeFileSync(f, out);
  }
  // moved files: re-resolve their relative specifiers (e.g. "./meow-mascot.js")
  let rel = 0;
  for (const [m, q] of Object.entries(map)) {
    const newDir = path.dirname(path.join(SRC, q));
    if (newDir === SRC) continue;
    const file = absOld(m);
    const code = fs.readFileSync(file, "utf8");
    if (!/["']\.\.?\//.test(code)) continue;
    const ast = parseFile(code, file);
    const ed = [];
    const fix = (lit) => {
      if (lit?.type !== "StringLiteral" || !/^\.\.?\//.test(lit.value)) return;
      const target = path.resolve(SRC, lit.value);
      const movedTo = map[path.relative(SRC, target)];
      let r = path.relative(newDir, movedTo ? path.join(SRC, movedTo) : target);
      if (!r.startsWith(".")) r = "./" + r;
      ed.push([lit.start, lit.end, JSON.stringify(r)]);
    };
    traverse(ast, {
      "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(p) { fix(p.node.source); },
      ImportExpression(p) { fix(p.node.source); },
      CallExpression(p) { if (p.node.callee.type === "Import" || isImportMetaRequire(p.node)) fix(p.node.arguments[0]); },
    });
    if (!ed.length) continue;
    let out = code;
    for (const [a, b, t] of ed.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + t + out.slice(b);
    fs.writeFileSync(file, out);
    rel += ed.length;
  }
  console.log(`files: re-resolved ${rel} relative specifiers in moved files`);
  for (const [m, q] of Object.entries(map)) {
    const to = path.join(SRC, q);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(absOld(m), to);
  }
  writeJSON(path.join(ROOT, "tools/deminify/chunk-map.json"), map);
  console.log(`files: moved ${Object.keys(map).length} chunks, rewrote ${refs} references`);
} else {
  console.error("usage: bun files.js propose|refine|apply");
  process.exit(2);
}
