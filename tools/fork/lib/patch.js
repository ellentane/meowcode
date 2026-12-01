// Helpers for anchored overlay patches. Each helper locates its target by content
// (a binding name, a string constant, an import) rather than by line number, so a
// patch keeps working when upstream re-minifies names around it or moves the file.
// Every helper throws a clear Error when its anchor is missing — that is the signal
// the runner turns into "patch <id> no longer applies", a precise human task.
import fs from "node:fs";
import path from "node:path";

export class AnchorMissing extends Error {}

// strict decoder: some vendor "*.min.js" are compressed blobs; a lossy read + write would corrupt them
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// ---- tree: a src root, its code held in memory -------------------------------
// Every code file (.js/.mjs/cli that is UTF-8 text) is read once, on first use; writes go to disk
// and to memory, so a search never rereads the tree. Everything that edits a tree it opened goes
// through `write` (the rebrand, added files, patches), or the copy in memory goes stale.
const isCodeName = (name) => /\.(m?js)$/.test(name) || name === "cli";
export function openTree(root) {
  const written = new Set(); // files written since the last written.clear(): the customize gate re-parses them
  let code = null; // rel -> text, in directory-walk order
  const load = () => {
    if (code) return code;
    code = new Map();
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); continue; }
        if (!isCodeName(e.name)) continue;
        try { code.set(path.relative(root, p), UTF8.decode(fs.readFileSync(p))); } catch {} // binary (e.g. zstd *.min.js): never touch
      }
    };
    walk(root);
    return code;
  };
  const read = (rel) => load().get(rel) ?? fs.readFileSync(path.join(root, rel), "utf8");
  const write = (rel, text) => {
    written.add(rel);
    // Bun reads `// @bun` modules as Latin-1: a raw non-ASCII character would turn into mojibake
    if (text.startsWith("// @bun") && /[^\x00-\x7f]/.test(text)) {
      const at = text.search(/[^\x00-\x7f]/);
      throw new Error(`${rel}: refusing to write non-ASCII into a @bun module (${JSON.stringify(text.slice(Math.max(0, at - 30), at + 10))}); use \\u escapes`);
    }
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
    if (isCodeName(path.basename(rel))) load().set(rel, text);
  };
  const exists = (rel) => load().has(rel) || fs.existsSync(path.join(root, rel));
  // code files whose text contains `needle` (literal)
  const grepFiles = (needle) => {
    const out = [];
    for (const [rel, text] of load()) if (text.includes(needle)) out.push(rel);
    return out;
  };
  const files = () => [...load().keys()];
  return { root, read, write, exists, grepFiles, files, written };
}

// ---- finding the file to edit -------------------------------------------------
// The file a patch edits, by what it contains: `hint` (where it was last release) when it still
// contains `needle`, else the one file that does. The carry decides where files live, and
// upstream moves and splits them; a patch that names only a path breaks on that, one that names
// content does not. The needle must be in the file both before and after the patch.
export function fileWith(tree, needle, hint = null) {
  if (hint && tree.exists(hint) && tree.read(hint).includes(needle)) return hint;
  const files = tree.grepFiles(needle);
  if (files.length !== 1) throw new AnchorMissing(`${files.length} files contain ${JSON.stringify(needle)}${hint ? ` (last release: ${hint})` : ""}${files.length ? `: ${files.slice(0, 4).join(", ")}` : ""}`);
  return files[0];
}

// The module specifier that imports tree file `to` from tree file `from` ("../../meow-mascot.js"):
// computed, never written by hand, so a moved file still imports what it should.
export function specifier(from, to) {
  const r = path.posix.relative(path.posix.dirname(from), to);
  return r.startsWith(".") ? r : `./${r}`;
}

// ---- function-body replacement ----------------------------------------------
// Replace the body of `function <name>(...) { ... }` wholesale. Matches the
// balanced braces so it is robust to whatever upstream put inside. `signature`
// is the new header (e.g. "function Mascot(props)"); `body` is the lines inside.
export function replaceFunction(text, name, signature, body) {
  const start = findFunctionStart(text, name);
  if (start < 0) throw new AnchorMissing(`function ${name} not found`);
  const open = text.indexOf("{", start);
  const end = matchBrace(text, open);
  if (end < 0) throw new AnchorMissing(`function ${name} body is unbalanced`);
  const indented = body.split("\n").map((l) => (l ? "  " + l : l)).join("\n");
  return text.slice(0, start) + `${signature} {\n${indented}\n}` + text.slice(end + 1);
}

function findFunctionStart(text, name) {
  const re = new RegExp(`(^|\\n)(async\\s+)?function\\s+${escapeRe(name)}\\s*\\(`);
  const m = re.exec(text);
  if (!m) return -1;
  return m.index + (m[1] ? m[1].length : 0);
}

function matchBrace(text, open) {
  let depth = 0, inStr = null, esc = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// ---- string-constant value replacement --------------------------------------
// Set the value of `<kw> <NAME> = "...";` (kw = var/let/const) to a new JS string
// literal, wherever that assignment lives in the tree.
export function setStringConst(tree, name, value) {
  const files = tree.grepFiles(`${name} =`);
  let hits = 0;
  const re = new RegExp(`((?:var|let|const)\\s+${escapeRe(name)}\\s*=\\s*)(['"\`])(?:\\\\.|(?!\\2).)*\\2`);
  for (const f of files) {
    const text = tree.read(f);
    if (!re.test(text)) continue;
    tree.write(f, text.replace(re, `$1${JSON.stringify(value)}`));
    hits++;
  }
  if (hits === 0) throw new AnchorMissing(`string const ${name} not found`);
  return hits;
}

// ---- array-constant value replacement ---------------------------------------
// `var NAME = [ ...literals/identifiers... ]`, matched element by element so a "]" inside a
// string ("[?]") can't end the match early. `file` restricts it to one module (several modules
// may declare a const of the same name).
const ARRAY = String.raw`\[(?:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[\w$.]+)\s*,?)*\s*\]`;
export function setArrayConst(tree, name, literal, file = null) {
  const files = file ? [file] : tree.grepFiles(`${name} =`);
  let hits = 0;
  const re = new RegExp(`((?:var|let|const)\\s+${escapeRe(name)}\\s*=\\s*)${ARRAY}`);
  for (const f of files) {
    const text = tree.read(f);
    if (!re.test(text)) continue;
    tree.write(f, text.replace(re, (m, head) => head + literal));
    hits++;
  }
  if (hits === 0) throw new AnchorMissing(`array const ${name} not found${file ? ` in ${file}` : ""}`);
  return hits;
}

// ---- object-literal property values -----------------------------------------
// In `var <NAME> = { ... };` set each `key: "<string>"` property to a new string value.
// Returns the keys it could not find (upstream dropped them) so the caller decides
// whether that is fatal; throws if the object itself is gone.
function objectSpan(text, name) {
  const m = new RegExp(`(?:var|let|const)\\s+${escapeRe(name)}\\s*=\\s*\\{`).exec(text);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const end = matchBrace(text, open);
  return end < 0 ? null : [open, end];
}

export function setObjectStrings(tree, name, props) {
  const file = tree.grepFiles(`${name} =`).find((f) => objectSpan(tree.read(f), name));
  if (!file) throw new AnchorMissing(`object ${name} not found`);
  const text = tree.read(file);
  const [open, end] = objectSpan(text, name);
  let body = text.slice(open, end + 1);
  const missing = [];
  for (const [key, value] of Object.entries(props)) {
    const re = new RegExp(`(\\n\\s*${escapeRe(key)}:\\s*)"(?:\\\\.|[^"\\\\])*"`);
    if (!re.test(body)) { missing.push(key); continue; }
    body = body.replace(re, `$1${JSON.stringify(value)}`);
  }
  tree.write(file, text.slice(0, open) + body + text.slice(end + 1));
  return { file, missing };
}

// The keys of `props` still present in object `name` whose value differs from ours (for asserts).
export function objectStringsDiffer(tree, name, props) {
  const file = tree.grepFiles(`${name} =`).find((f) => objectSpan(tree.read(f), name));
  if (!file) throw new AnchorMissing(`object ${name} not found`);
  const text = tree.read(file);
  const [open, end] = objectSpan(text, name);
  const body = text.slice(open, end + 1);
  return Object.entries(props)
    .filter(([key]) => new RegExp(`\\n\\s*${escapeRe(key)}:`).test(body))
    .filter(([key, value]) => !body.includes(`${key}: ${JSON.stringify(value)}`))
    .map(([key]) => key);
}

// ---- exact snippet swaps ------------------------------------------------------
// Each pair is [old, new] text (a short snippet with enough context to be unique).
// Idempotent: a snippet whose `new` form is already present counts as applied, but only
// when that form is distinctive (>= 16 chars); a short one like `"` proves nothing, so a
// short snippet whose `old` text is gone is reported rather than silently passed.
// `file` limits the search to one module; otherwise the whole tree is searched.
// Returns the pairs whose `old` text is nowhere to be found (upstream changed that line).
export function swapSnippets(tree, pairs, file) {
  const missing = [];
  for (const [from, to] of pairs) {
    const files = file ? [file].filter((f) => tree.read(f).includes(from)) : tree.grepFiles(from);
    if (files.length) { for (const f of files) tree.write(f, tree.read(f).split(from).join(to)); continue; }
    const done = to.trim().length >= 16 && (file ? tree.read(file).includes(to) : tree.grepFiles(to).length > 0);
    if (!done) missing.push([from, to]);
  }
  return missing;
}

// Set `var <NAME> = <literal>;` (a single-line declaration) to a new literal.
export function setVarLine(tree, file, name, literal) {
  const text = tree.read(file);
  const re = new RegExp(`^((?:var|let|const)\\s+${escapeRe(name)}\\s*=\\s*).*;$`, "m");
  if (!re.test(text)) throw new AnchorMissing(`${file}: ${name} declaration not found`);
  tree.write(file, text.replace(re, (_, head) => `${head}${literal};`));
}

// ---- literal substring replacement (string-safe: callers pass space-bearing text)
// returns the number of occurrences replaced
export function replaceEverywhere(tree, from, to) {
  let n = 0;
  for (const f of tree.grepFiles(from)) {
    const parts = tree.read(f).split(from);
    n += parts.length - 1;
    tree.write(f, parts.join(to));
  }
  return n;
}

// ---- ensure an import is present at the top of a file -----------------------
export function ensureImport(tree, file, statement) {
  const text = tree.read(file);
  if (text.includes(statement)) return;
  const firstImport = text.search(/^import\s/m);
  if (firstImport < 0) throw new AnchorMissing(`${file} has no import to anchor to`);
  tree.write(file, text.slice(0, firstImport) + statement + "\n" + text.slice(firstImport));
}

// ---- insert a block right after a named function ----------------------------
export function insertAfterFunction(tree, file, name, block) {
  const text = tree.read(file);
  const start = findFunctionStart(text, name);
  if (start < 0) throw new AnchorMissing(`${file}: function ${name} not found`);
  const open = text.indexOf("{", start);
  const end = matchBrace(text, open);
  if (end < 0) throw new AnchorMissing(`${file}: function ${name} body unbalanced`);
  tree.write(file, text.slice(0, end + 1) + "\n" + block + text.slice(end + 1));
}

export function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
export const count = (tree, needle) => tree.grepFiles(needle).reduce((n, f) => n + tree.read(f).split(needle).length - 1, 0);

// ---- structural anchors -------------------------------------------------------
// The innermost function declaration whose source contains `needle` (a literal that names what
// the function does), so a patch survives upstream renaming or moving it. Throws AnchorMissing
// unless exactly one function in the tree contains it.
let babelParse;
const PARSE = { sourceType: "module", errorRecovery: true, allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, plugins: ["jsx", "importAttributes", "explicitResourceManagement", "topLevelAwait"] };
// The last few parses, by file and exact text: patches look up several anchors in the same
// multi-MB module, assert them, and the customize gate parses what they wrote; each would
// otherwise parse it again.
const parsed = [];
// forget those parses (an engine AST is ~470 MB): a test process that is done with a tree drops
// them, so they don't carry into the next test file
export const dropParses = () => { parsed.length = 0; };
// a module's AST; strict: throw its first syntax error instead of recovering
export async function parseModule(tree, file, { strict = false } = {}) {
  babelParse ??= (await import(path.join(path.resolve(import.meta.dirname, "../../deminify/node_modules"), "@babel/parser/lib/index.js"))).parse;
  const key = path.join(tree.root, file), text = tree.read(file);
  let hit = parsed.find((p) => p.key === key && p.text === text);
  if (!hit) {
    hit = { key, text, ast: babelParse(text, PARSE) };
    parsed.unshift(hit);
    parsed.length = Math.min(parsed.length, 4);
  }
  if (strict && hit.ast.errors?.length) throw hit.ast.errors[0];
  return hit.ast;
}
export async function functionContaining(tree, needle) {
  const hits = [];
  for (const file of tree.grepFiles(needle)) {
    const text = tree.read(file);
    const ast = await parseModule(tree, file);
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
      let best = null;
      const visit = (node) => {
        if (!node || typeof node.type !== "string" || node.start > at || node.end < at) return;
        if (node.type === "FunctionDeclaration") best = node;
        for (const k of Object.keys(node)) {
          const v = node[k];
          if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v.type === "string" && k !== "loc") visit(v);
        }
      };
      visit(ast.program);
      if (best && !hits.some((h) => h.file === file && h.start === best.start))
        hits.push({ file, name: best.id?.name, start: best.start, end: best.end, bodyStart: best.body.start + 1, bodyEnd: best.body.end - 1 });
    }
  }
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} functions contain ${JSON.stringify(needle)}${hits.length ? `: ${hits.map((h) => `${h.file}:${h.name}`).join(", ")}` : ""}`);
  return hits[0];
}
