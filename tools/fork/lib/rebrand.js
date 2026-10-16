// Apply the rebrand rules to a src tree, and verify completeness.
//
//   bun apply.js <src-root>            apply every tier in place
//   bun apply.js --check <src-root>    assert nothing un-branded remains (a gate)
//
// The check is the guard this process lacked: a release that comes out under-rebranded
// (as 2.1.296 did, 801 "Claude Code" still present, and later every bare "Claude",
// `claude --resume` hint and clawd theme key) fails here instead of shipping.
import os from "node:os";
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
// a module can hold an EXACT literal only if it contains one of the keys verbatim: one regex
// finds the few that do, instead of tokenizing every module for it
const EXACT_ANY = new RegExp(EXACT.map(([k]) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));

// Rewrite each text span: an EXACT literal is swapped whole (and is final); every other span
// gets the WORDS rules. Returns {text, n, err, used}: n replacements (with dry=true nothing is
// rewritten and n counts what a run would still change), used the EXACT keys that matched.
// pass: "exact" (EXACT only; runs first, on pristine text), "words" (WORDS only), "all" (check).
export function rewriteWords(code, { dry = false, pass = "all" } = {}) {
  let spans;
  try { spans = textSpans(code); } catch (e) { return { text: code, n: 0, err: e.message, used: [] }; }
  let out = "", at = 0, n = 0;
  const used = [];
  for (const [s, e, kind] of spans) {
    if (s < at) continue;
    const raw = code.slice(s, e);
    let text = raw;
    const exact = kind === "string" && pass !== "words" ? EXACT_MAP.get(raw) : undefined;
    if (pass === "exact" && exact === undefined) continue;
    if (exact !== undefined) {
      used.push(raw); n++;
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
  return { text: dry ? code : out, n, err: null, used };
}

// Tokenizing is the slow part (babel; ~3 s for the 10 MB engine alone): files go to a pool of
// workers, largest first. A small batch (tests, a handful of files) runs inline, and so does
// whatever is left if a worker fails or goes quiet: workers only make this faster, the result
// is the same either way.
const WORKER_QUIET_MS = 120_000;
async function rewriteMany(items, opts) {
  const out = new Map();
  const bytes = items.reduce((a, [, t]) => a + t.length, 0);
  const n = Math.min(8, Math.max(1, os.availableParallelism() - 1), items.length);
  if (bytes >= 4_000_000 && n >= 2) {
    const queue = [...items].sort((a, b) => b[1].length - a[1].length);
    const workers = Array.from({ length: n }, () => new Worker(new URL("./rebrand-worker.js", import.meta.url)));
    const timers = workers.map(() => null);
    try {
      await Promise.all(workers.map((w, i) => new Promise((done, fail) => {
        let rel = null;
        const quiet = () => { clearTimeout(timers[i]); timers[i] = setTimeout(() => fail(new Error(`no answer in ${WORKER_QUIET_MS / 1000}s${rel ? ` (${rel})` : ""}`)), WORKER_QUIET_MS); };
        const next = () => {
          const item = queue.shift();
          if (!item) { clearTimeout(timers[i]); return done(); }
          rel = item[0];
          quiet();
          w.postMessage({ text: item[1], opts });
        };
        // work goes out only after the worker's "ready": a message sent while it is still
        // loading is dropped
        w.onmessage = (e) => { if (e.data?.ready) return next(); out.set(rel, e.data); next(); };
        w.onerror = (e) => fail(new Error(e.message));
        quiet();
      })));
    } catch (e) {
      console.error(`rebrand: worker pool stopped (${e.message}); finishing inline`);
    } finally {
      for (const t of timers) clearTimeout(t);
      for (const w of workers) w.terminate();
    }
  }
  for (const [rel, text] of items) if (!out.has(rel)) out.set(rel, rewriteWords(text, opts));
  return out;
}

// `target`: a src root, or a tree from openTree (customize shares one across its steps).
// After an apply, `settled` maps each module the word tier went through to its text then: the
// word tier is idempotent, so a check (pass `settled` back) skips those still unchanged and
// tokenizes only what was written since (patches, added files).
export async function applyRebrand(target, { check = false, quiet = false, settled = null } = {}) {
  const say = (...a) => { if (!quiet) console.log(...a); };
  const tree = typeof target === "string" ? openTree(target) : target;
  const files = tree.files();
  const parseErrors = [];
  let wordHits = 0, wordLeft = 0, wordLeftFiles = [];

  if (!check) {
    // EXACT first: its keys are upstream's literal text, before any phrase rewrites it
    let exactHits = 0;
    const exactUsed = new Set();
    const exact = await rewriteMany(files.filter((f) => EXACT_ANY.test(tree.read(f))).map((f) => [f, tree.read(f)]), { pass: "exact" });
    for (const [f, r] of exact) {
      for (const k of r.used) exactUsed.add(k);
      if (!r.err && r.n) { tree.write(f, r.text); exactHits += r.n; }
    }
    say(`rebrand: ${EXACT.length} exact rules (${exactHits} literals replaced)`);
    const unused = EXACT.filter(([from]) => !exactUsed.has(from));
    if (unused.length) say(`rebrand: ${unused.length} exact rule(s) matched nothing (upstream reworded them?):\n  ${unused.slice(0, 8).map(([f]) => f.slice(0, 100)).join("\n  ")}`);
    // HEADER: strip upstream's legal line from each module's leading comment block
    let headers = 0;
    for (const f of files) {
      const text = tree.read(f);
      const head = text.slice(0, 2000);
      let next = head;
      for (const re of HEADER) next = next.replace(re, () => { headers++; return ""; });
      if (next !== head) tree.write(f, next + text.slice(2000));
    }
    // PHRASES, then RENAMES (tree-wide, identifiers and strings alike), each rule over the tree
    let total = 0, renamed = 0;
    for (const [from, to] of PHRASES) total += replaceEverywhere(tree, from, to);
    for (const [from, to] of RENAMES) renamed += replaceEverywhere(tree, from, to);
    say(`rebrand: ${headers} header line(s) removed, ${PHRASES.length} phrase rules (${total} replaced), ${renamed} rename(s)`);
  }

  // WORDS: token-aware; in check mode count what would still change
  const done = check ? null : new Map();
  const todo = files.filter((f) => PREFILTER.test(tree.read(f)) && settled?.get(f) !== tree.read(f));
  const words = await rewriteMany(todo.map((f) => [f, tree.read(f)]), { dry: check, pass: check ? "all" : "words" });
  for (const f of todo) {
    const { text, n, err } = words.get(f);
    if (err) { parseErrors.push(`${f}: ${err}`); continue; }
    if (check) { if (n) { wordLeft += n; wordLeftFiles.push(`${f} (${n})`); } continue; }
    if (n) { tree.write(f, text); wordHits += n; }
    done.set(f, tree.read(f));
  }
  if (!check) {
    say(`rebrand: ${WORDS.length} word rules (${wordHits} replaced in string/comment text)`);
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
  return { remaining, parseErrors, settled: done };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const root = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!root) { console.error("usage: apply.js [--check] <src-root>"); process.exit(2); }
  const { remaining } = await applyRebrand(path.resolve(root), { check });
  process.exit(remaining.length ? 1 : 0);
}
