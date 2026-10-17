// notes: what changed upstream between two releases, for /update's review dialog.
//
//   releaseNotes(from, to)   {from, to, versions, missing, summary, summaryError}
//
// The changelog is upstream's CHANGELOG.md (the one stock `/release-notes` reads), cached in the
// store for a few minutes. Each release in (from, to] keeps its bullets in upstream's order,
// classified by what they are (new, fixed, improved, changed) and set apart when they are only
// about another surface (VS Code, Windows, the web...): this fork runs in a Linux terminal. The
// text gets the fork's brand words, as the binary's own strings do.
//
// The summary is written by a model once per range of notes and cached by the prompt's hash, so
// opening the dialog again, or in another session, costs nothing. `bun fork latest --notes`
// writes it as soon as a release appears, so the dialog usually opens without waiting.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { at } from "../lib/store.js";
import { PHRASES, WORDS } from "../../../customize/rebrand.js";

export const CHANGELOG_URL = "https://raw.githubusercontent.com/anthropics/claude-code/refs/heads/main/CHANGELOG.md";
export const SUMMARY_MODEL = "claude-sonnet-5-5";
const FRESH_MS = 10 * 60_000;

const cmp = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };

// ---- the changelog ---------------------------------------------------------------------
// `want`: a version the cached copy must already hold, or it is fetched again (upstream publishes
// the notes around the release, so a copy from before it was cut lacks them)
// `dir`: where the changelog and summaries are kept (the store's notes/; tests pass their own)
export async function changelog({ want = null, fetchImpl = fetch, dir = at("notes") } = {}) {
  const file = path.join(dir, "CHANGELOG.md");
  let cached = null, age = Infinity;
  try { cached = fs.readFileSync(file, "utf8"); age = Date.now() - fs.statSync(file).mtimeMs; } catch {}
  const stale = age > FRESH_MS || (want && cached && !parseChangelog(cached).has(want) && age > 60_000);
  if (cached && !stale) return cached;
  try {
    const r = await fetchImpl(CHANGELOG_URL, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (!/^## \d+\.\d+\.\d+/m.test(text)) throw new Error("not a changelog");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
    return text;
  } catch (e) {
    if (cached) return cached; // offline: the last copy is better than nothing
    throw new Error(`couldn't fetch upstream's changelog: ${e.message}`);
  }
}

// "## 2.1.302" sections -> Map(version -> [bullet text]); the same reading as upstream's parser
// (every "- " line of a section, nested ones included), first section of a version wins
export function parseChangelog(markdown) {
  const out = new Map();
  for (const section of markdown.split(/^## /m).slice(1)) {
    const [head, ...lines] = section.split("\n");
    const version = /^(\d+\.\d+\.\d+)/.exec(head.trim())?.[1];
    if (!version || out.has(version)) continue;
    const notes = lines.map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()).filter(Boolean);
    if (notes.length) out.set(version, notes);
  }
  return out;
}

// ---- one note ------------------------------------------------------------------------
// Surfaces other than the terminal on Linux, as upstream tags them: "[VSCode] ...", "Windows: ..."
const ELSEWHERE = /^(?:\[(VS ?Code|IDE|JetBrains|Desktop|Claude Tag|Claude Code on the web|Cloud sessions|Code Review|SDK|Remote Control|Web)\]|(Windows|macOS|VS ?Code(?: Extension)?|IDE|JetBrains|Self-hosted runner|SDK|Agent SDK|Bedrock|Vertex|Foundry|Desktop):)\s*/i;
const KIND = [
  ["new", /^(?:Added|Add|New|Introduced)\b/],
  ["fixed", /^(?:Fixed|Fix|Bug ?fix)/],
  ["improved", /^(?:Improved|Improve|Reduced|Faster|Optimi[sz]ed|Sped up|Better)\b/],
  ["changed", /^(?:Changed|Change|Updated|Update|Renamed|Removed|Deprecated|Moved|Made|Reverted|Replaced|Disabled|Enabled|Switched)\b/],
];

export function brand(text) {
  let t = text;
  for (const [from, to] of PHRASES) t = t.replaceAll(from, to);
  for (const { re, to } of WORDS) t = t.replace(re, to);
  return t;
}

export function classify(raw) {
  const m = ELSEWHERE.exec(raw);
  const where = m ? brand(m[1] ?? m[2]).replace(/^VS ?Code(?: Extension)?$/i, "VS Code") : null;
  const body = m ? raw.slice(m[0].length) : raw;
  const kind = KIND.find(([, re]) => re.test(body))?.[0] ?? "other";
  return { text: brand(body), kind, where };
}

// ---- the summary ---------------------------------------------------------------------
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "highlights"],
  properties: {
    summary: { type: "string" },
    highlights: { type: "array", items: { type: "integer" }, maxItems: 6 },
  },
};

export function summaryPrompt(from, to, numbered) {
  return `You write the summary at the top of an update dialog in Meowcode, a terminal coding assistant (a fork of an upstream CLI that publishes these release notes). The reader uses it in a terminal on Linux; notes about VS Code, JetBrains, Windows, macOS, the desktop app or the web matter little to them.

Release notes from ${from} (installed) to ${to}, one per line, numbered:

${numbered}

Return JSON with:
- summary: 2 to 4 short sentences on what this reader will notice after updating. Name the concrete things: commands, settings, keys, behaviours. Plain words only. No hype or filler ("significant", "various", "enhanced", "seamless", "robust", "streamlined", "improvements to"), no "This release" or "This update", no "brings" or "introduces", no exclamation marks, no emoji, no dashes used as punctuation. If it is mostly small fixes, say that plainly and name the one or two that matter most.
- highlights: the numbers of up to 6 notes most worth this reader's attention, most important first.`;
}

const SUMMARY_TIMEOUT = 120_000;

// `claude -p` in an empty directory, no tools; prompt on stdin. Returns {summary, highlights}.
async function askModel(prompt, model, dir) {
  const jail = path.join(dir, "jail");
  fs.mkdirSync(jail, { recursive: true });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE") delete env[k];
  if (!Bun.which("claude")) throw new Error("the claude command isn't installed");
  const proc = Bun.spawn(["claude", "-p", "--model", model, "--effort", "low", "--tools", "", "--output-format", "json",
    "--json-schema", JSON.stringify(SCHEMA)], { cwd: jail, env, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), SUMMARY_TIMEOUT);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  let j = null;
  try { j = JSON.parse(out); } catch {}
  const answer = j && !j.is_error ? j.structured_output : null;
  if (!answer?.summary) throw new Error((j?.result ?? (err || out || "no answer")).trim().split("\n").pop().slice(0, 200));
  return { ...answer, cost: j.total_cost_usd ?? 0 };
}

export async function summarize(from, to, flat, { model = SUMMARY_MODEL, ask = askModel, dir = at("notes") } = {}) {
  const numbered = flat.map((n, i) => `${i + 1}. ${n.where ? `[${n.where}] ` : ""}${n.text}`).join("\n");
  const prompt = summaryPrompt(from, to, numbered);
  const h = crypto.createHash("sha256").update(model + "\0" + prompt).digest("hex");
  const file = path.join(dir, "summaries", `${h.slice(0, 16)}.json`);
  try { return { ...JSON.parse(fs.readFileSync(file, "utf8")), cached: true }; } catch {}
  const a = await ask(prompt, model, dir);
  const highlights = [...new Set((a.highlights ?? []).map((n) => n - 1).filter((i) => Number.isInteger(i) && i >= 0 && i < flat.length))].slice(0, 6);
  const out = { text: a.summary.trim(), highlights, model, at: new Date().toISOString(), cost: a.cost ?? 0 };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out) + "\n");
  return { ...out, cached: false };
}

// ---- the whole range ------------------------------------------------------------------
export async function releaseNotes(from, to, { summary = true, model, ask, fetchImpl, dir } = {}) {
  if (!from || !to) throw new Error("need both versions (installed and latest)");
  const all = parseChangelog(await changelog({ want: to, fetchImpl, dir }));
  const versions = [...all.keys()].filter((v) => cmp(v, from) > 0 && cmp(v, to) <= 0).sort((a, b) => cmp(b, a))
    .map((version) => ({ version, notes: all.get(version).map(classify) }));
  const missing = all.has(to) ? [] : [to];
  const out = { from, to, versions, missing, summary: null };
  const flat = versions.flatMap((v) => v.notes);
  if (summary && flat.length) {
    try {
      const s = await summarize(from, to, flat, { model, ask, dir });
      // highlights index the flat list; the dialog wants them per release
      const starts = []; let n = 0;
      for (const v of versions) { starts.push(n); n += v.notes.length; }
      const locate = (i) => { const k = starts.findLastIndex((s0) => s0 <= i); return [versions[k].version, i - starts[k]]; };
      out.summary = { text: s.text, highlights: s.highlights.map(locate), model: s.model, cached: s.cached };
    } catch (e) { out.summaryError = e.message; }
  }
  return out;
}

// for a terminal: the same content as the dialog, as text
export function formatNotes(n) {
  const lines = [`${n.from} -> ${n.to}`];
  if (n.summary) lines.push("", n.summary.text);
  else if (n.summaryError) lines.push("", `(no summary: ${n.summaryError})`);
  for (const v of n.versions) {
    lines.push("", `## ${v.version}`);
    for (const x of v.notes) lines.push(`- ${x.where ? `[${x.where}] ` : ""}${x.text}`);
  }
  if (n.missing.length) lines.push("", `${n.missing.join(", ")}: no release notes published yet`);
  return lines.join("\n");
}
