// Apply the rebrand rules to a src tree, and verify completeness.
//
//   bun apply.js <src-root>            apply every tier in place
//   bun apply.js --check <src-root>    assert nothing un-branded remains (a gate)
//
// The check is the guard this process lacked: a release that comes out under-rebranded
// (as 2.1.296 did, 801 "Claude Code" still present, and later every bare "Claude",
// `claude --resume` hint and clawd theme key) fails here instead of shipping.
import fs from "node:fs";
import path from "node:path";
import { openTree, replaceEverywhere, count } from "./patch.js";
import { HEADER, PHRASES, WORDS, RENAMES, FORBIDDEN } from "../../../customize/rebrand.js";
import { EXACT } from "../../../customize/rebrand-exact.js";
import { NODE_PATH } from "./run.js";

const { parse } = await import(path.join(NODE_PATH, "@babel/parser/lib/index.js"));
const PARSE_OPTS = {
  sourceType: "module", tokens: true, errorRecovery: true,
  allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, allowImportExportEverywhere: true,
  allowUndeclaredExports: true, plugins: ["jsx", "importAttributes", "explicitResourceManagement", "decorators", "importMeta", "topLevelAwait"],
};
// babel 8 labels template chunks "...`" / "...${" (span includes the delimiters); babel 7 "template"
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const TEXT_TOKENS = new Set(["string", "template", "...`", "...${", "jsxText"]);
// cheap prefilter: only parse files that contain a word any rule could hit
const PREFILTER = /Claude|Anthropic|claude/;

// Text spans [start, end) the WORDS tier may touch: string/template/JSX-text tokens and comments.
function textSpans(code) {
  const ast = parse(code, PARSE_OPTS);
  const spans = [];
  for (const t of ast.tokens) {
    const k = t.type?.label ?? t.type;
    if (TEXT_TOKENS.has(k)) spans.push([t.start, t.end, k]);
  }
  for (const c of ast.comments ?? []) spans.push([c.start, c.end, "comment"]);
  return spans.sort((a, b) => a[0] - b[0]);
}

// Inner text of a token (without quotes / template delimiters), for the "whole literal" exception.
const innerText = (raw, kind) => (kind === "string" ? raw.slice(1, -1) : raw.replace(/^[`}]/, "").replace(/(?:`|\$\{)$/, ""));

const EXACT_MAP = new Map(EXACT);
const exactUsed = new Set();

// Rewrite each text span: an EXACT literal is swapped whole (and is final); every other span
// gets the WORDS rules. Returns [newCode, replacements, leftovers].
// With dry=true nothing is rewritten and leftovers counts what a run would still change.
// pass: "exact" (EXACT only; runs first, on pristine text), "words" (WORDS only), "all" (check).
function rewriteWords(code, { dry = false, pass = "all" } = {}) {
  let spans;
  try { spans = textSpans(code); } catch (e) { return [code, 0, 0, e.message]; }
  let out = "", at = 0, n = 0;
  for (const [s, e, kind] of spans) {
    if (s < at) continue;
    const raw = code.slice(s, e);
    let text = raw;
    const exact = kind === "string" && pass !== "words" ? EXACT_MAP.get(raw) : undefined;
    if (pass === "exact" && exact === undefined) continue;
    if (exact !== undefined) {
      exactUsed.add(raw); n++;
      out += code.slice(at, s) + (dry ? raw : exact);
      at = e;
      continue;
    }
    const whole = innerText(raw, kind).trim();
    for (const { word, re, to } of WORDS) {
      // a literal that is exactly the word is a functional value (path segment, label key)
      if (whole === word) continue;
      re.lastIndex = 0;
      text = text.replace(re, () => { n++; return to; });
    }
    out += code.slice(at, s) + (dry ? raw : text);
    at = e;
  }
  out += code.slice(at);
  return [dry ? code : out, n, n];
}

function walkCode(root) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); continue; }
      if (!(/\.(m?js)$/.test(e.name) || e.name === "cli")) continue;
      try { UTF8.decode(fs.readFileSync(p)); } catch { continue; } // compressed vendor blobs named *.js
      out.push(p);
    }
  };
  walk(root);
  return out;
}

export function applyRebrand(srcRoot, { check = false, quiet = false } = {}) {
  const say = (...a) => { if (!quiet) console.log(...a); };
  const tree = openTree(srcRoot);
  const files = walkCode(srcRoot);
  const parseErrors = [];
  let wordHits = 0, wordLeft = 0, wordLeftFiles = [];

  if (!check) {
    // EXACT first: its keys are upstream's literal text, before any phrase rewrites it
    let exactHits = 0;
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      if (!PREFILTER.test(text)) continue;
      const [next, n, , err] = rewriteWords(text, { pass: "exact" });
      if (!err && n) { fs.writeFileSync(f, next); exactHits += n; }
    }
    say(`rebrand: ${EXACT.length} exact rules (${exactHits} literals replaced)`);
    // HEADER: strip upstream's legal line from each module's leading comment block
    let headers = 0;
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      const head = text.slice(0, 2000);
      let next = head;
      for (const re of HEADER) next = next.replace(re, () => { headers++; return ""; });
      if (next !== head) fs.writeFileSync(f, next + text.slice(2000));
    }
    // PHRASES
    let total = 0;
    for (const [from, to] of PHRASES) {
      total += count(tree, from);
      replaceEverywhere(tree, from, to);
    }
    // RENAMES: tree-wide, identifiers and strings alike
    let renamed = 0;
    for (const [from, to] of RENAMES) {
      renamed += count(tree, from);
      replaceEverywhere(tree, from, to);
    }
    say(`rebrand: ${headers} header line(s) removed, ${PHRASES.length} phrase rules (${total} replaced), ${renamed} rename(s)`);
  }

  // WORDS: token-aware; in check mode count what would still change
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    if (!PREFILTER.test(text)) continue;
    const [next, n, , err] = rewriteWords(text, { dry: check, pass: check ? "all" : "words" });
    if (err) { parseErrors.push(`${path.relative(srcRoot, f)}: ${err}`); continue; }
    if (check) { if (n) { wordLeft += n; wordLeftFiles.push(`${path.relative(srcRoot, f)} (${n})`); } continue; }
    if (n) { fs.writeFileSync(f, next); wordHits += n; }
  }
  if (!check) {
    say(`rebrand: ${WORDS.length} word rules (${wordHits} replaced in string/comment text)`);
    const unused = EXACT.filter(([from]) => !exactUsed.has(from));
    if (unused.length) say(`rebrand: ${unused.length} exact rule(s) matched nothing (upstream reworded them?):\n  ${unused.slice(0, 8).map(([f]) => f.slice(0, 100)).join("\n  ")}`);
  }
  if (parseErrors.length) say(`rebrand: ${parseErrors.length} file(s) not parsed, word tier skipped there:\n  ${parseErrors.slice(0, 5).join("\n  ")}`);

  const remaining = FORBIDDEN.map((f) => [f, count(tree, f)]).filter(([, n]) => n > 0);
  if (wordLeft) remaining.push([`bare brand word in text (${wordLeftFiles.slice(0, 5).join(", ")}${wordLeftFiles.length > 5 ? ", …" : ""})`, wordLeft]);
  if (remaining.length) {
    for (const [f, n] of remaining) say(`  ✗ ${n}× "${f}"`);
    say(`rebrand: ${remaining.length} forbidden term(s) remain`);
  } else {
    say("rebrand: no forbidden brand terms remain");
  }
  return { remaining, parseErrors };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const root = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!root) { console.error("usage: apply.js [--check] <src-root>"); process.exit(2); }
  const { remaining } = applyRebrand(path.resolve(root), { check });
  process.exit(remaining.length ? 1 : 0);
}
