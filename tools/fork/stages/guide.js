// guide: the subagent guide's per-model entries, from Anthropic's public docs, keyed by model id.
//
//   bun fork guide             regenerate customize/added/src/meow-subagent-models.js for the
//                              release the upstream branch holds
//   (bun fork update runs it for each release, and commits what changed)
//
// For each family the current model is the newest one the release's code names (releaseModels,
// as customize's stale-guide warning reads it). Its entry takes from the docs, as written there:
// the name, the API id, the price (input / output) and the one-line description, from the
// model's page (llms.txt is the index the page is looked up in). Its advice (use for, not for,
// failure modes, effort) is condensed from the model's prompting guide by a model, the answer
// cached by the prompt's hash; a model without a prompting guide gets a facts-only entry. Scores
// and comparisons are not in the docs: they are kept by hand (meow-subagent-measured.js) and
// joined in by the guide module.
//
// The generated file is committed, so `bun fork build` stays offline and reproducible. It
// records a hash of everything it was made from (the ids, the facts, the prompts); an update
// whose release and docs give the same hash changes nothing and asks no model. Fetching the docs
// or asking the model may fail: an update then keeps the committed file and says why.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { REPO, sh, log } from "../lib/run.js";
import { at } from "../lib/store.js";
import { cachedAsk } from "../lib/ask.js";
import { getDoc } from "../lib/docs.js";
import { releaseModels } from "./customize.js";
import { brand } from "./notes.js";
import { rewriteWords } from "../lib/rebrand.js";
import { FORBIDDEN } from "../../../customize/rebrand.js";

export const DOCS = "https://platform.claude.com";
export const LLMS_URL = `${DOCS}/llms.txt`;
export const OVERVIEW_URL = `${DOCS}/docs/en/models/overview.md`;
export const MODULE = path.join(REPO, "customize/added/src/meow-subagent-models.js");
export const ADVICE_MODEL = "claude-opus-5-5";
// bump when the prompt or what the entries hold changes, so the next update regenerates
const FORMAT = 1;
// time: one model step at most ASK_TIMEOUT, the whole guide step at most BUDGET (a model step
// isn't started with less than MIN_ASK left); each fetch has its own 20 s timeout
export const ASK_TIMEOUT = 300_000, BUDGET = 10 * 60_000, MIN_ASK = 30_000;

// ---- the release's models ------------------------------------------------------------
// releaseModels over a tree on disk, reading only the files that name a model
export function releaseModelsIn(dir) {
  const files = sh("grep", ["-rlIF", '"claude-', dir], { allowFail: true }).stdout.split("\n").filter(Boolean);
  const tree = { grepFiles: () => files, read: (f) => fs.readFileSync(f, "utf8") };
  return [...releaseModels(tree)].map(([family, m]) => ({ family, ...m }));
}

// ---- the docs -------------------------------------------------------------------------
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// a page's .md link in llms.txt, by its path (/docs/en/models/opus-5-5/overview)
export function linkIn(llms, pagePath) {
  const m = new RegExp(`\\((https://[^)\\s]*${escape(pagePath)}\\.md)\\)`).exec(llms);
  return m ? m[1] : null;
}

const cell = (row) => row.split("|").slice(1, -1).map((c) => c.trim());

// What a model's page says about it, as written there:
//   name         the page title ("Claude Fable 5.2")
//   id           "Model ID: `claude-fable-5-2`"
//   description  the line under the status ("For demanding reasoning and ..."); a legacy
//                model's page has a migration note there instead, and no description
//   price        "input / output" per MTok, from the comparison table's row for this model
//                ("From $0.10 / $0.50"), else from the pricing line under the id
// Throws when the page contradicts itself or lacks what the guide needs: a row price whose
// amounts aren't the pricing line's, or a "Latest" model's page without a one-line description.
//   prompting    the page's link to this model's own prompting guide (prompting-<id>), if it
//                has one; a link to another model's guide (a migration note) is not it
export function parseModelPage(md) {
  const name = /^title:\s*"?(.+?)"?\s*$/m.exec(md)?.[1] ?? null;
  const id = /^Model ID: `([^`]+)`/m.exec(md)?.[1] ?? null;
  const lines = md.split("\n");
  const status = lines.findIndex((l) => /^\*\*[A-Z][\w ]*\.\*\*/.test(l));
  const idAt = lines.findIndex((l) => l.startsWith("Model ID:"));
  let description = null;
  if (status >= 0 && idAt > status) {
    const between = lines.slice(status + 1, idAt).map((l) => l.trim()).filter(Boolean);
    if (between.length === 1 && !/\]\(|^</.test(between[0])) description = between[0].replace(/\.$/, "");
  }
  if (description === null && status >= 0 && lines[status].startsWith("**Latest.**"))
    throw new Error(`${name ?? id}: the page of a latest model has no one-line description under its status`);
  let price = null;
  const row = lines.find((l) => l.startsWith("|") && l.includes("(this model)"));
  if (row) {
    const head = lines.slice(0, lines.indexOf(row)).reverse().find((l) => /^\|\s*Model\s*\|/.test(l));
    const col = head ? cell(head).indexOf("Price / MTok") : -1;
    if (col >= 0) price = cell(row)[col] || null;
  }
  const line = /Input pricing: ([^·\n]+?) \/ MTok · Output pricing: ([^·\n]+?) \/ MTok/.exec(md);
  if (price && line) {
    // the same amounts: "From $0.10 / $0.50" in the row, "From $0.10" and "From $0.50" in the line
    const amounts = (s) => (s.match(/\$[\d.,]+/g) ?? []).join(" ");
    if (amounts(price) !== amounts(`${line[1]} / ${line[2]}`)) throw new Error(`${name ?? id}: the comparison row says ${price}, the pricing line ${line[1]} / ${line[2]}`);
  }
  if (!price && line) price = `${line[1]} / ${line[2]}`;
  const prompting = id ? new RegExp(`(https://platform\\.claude\\.com/docs/en/build-with-claude/prompt-engineering/prompting-${escape(id)})(?![\\w-])`).exec(md)?.[1] ?? null : null;
  return { name, id, description, price, prompting };
}

// the overview's paragraph on which current model to start with
export function lineupNote(overview) {
  const at = overview.indexOf("## Latest models");
  if (at < 0) return null;
  return overview.slice(at).split("\n").slice(1).map((l) => l.trim()).find((l) => l && !l.startsWith("|") && !l.startsWith("<")) ?? null;
}

// The docs for `models` ([{family, id}]): each one's facts and the text of its prompting guide.
// Throws when a model has no page, or its page doesn't name it.
export async function readDocs(models, { fetchImpl = fetch } = {}) {
  const llms = await getDoc(LLMS_URL, fetchImpl);
  const lineup = lineupNote(await getDoc(OVERVIEW_URL, fetchImpl));
  const out = [];
  for (const { family, id } of models) {
    const slug = id.replace(/^claude-/, "");
    const pageUrl = linkIn(llms, `/docs/en/models/${slug}/overview`);
    if (!pageUrl) throw new Error(`the docs index has no page for ${id}`);
    const facts = parseModelPage(await getDoc(pageUrl, fetchImpl));
    if (facts.id !== id) throw new Error(`${pageUrl} names ${facts.id ?? "no model id"}, not ${id}`);
    if (!facts.name || !facts.price) throw new Error(`${pageUrl}: no ${facts.name ? "price" : "name"} found`);
    // the guide the page links to, as the index lists it
    const guideUrl = facts.prompting && linkIn(llms, new URL(facts.prompting).pathname);
    const guide = guideUrl ? await getDoc(guideUrl, fetchImpl) : null;
    out.push({ family, ...facts, page: pageUrl.replace(/\.md$/, ""), prompting: guideUrl ? guideUrl.replace(/\.md$/, "") : null, guide });
  }
  return { lineup, models: out };
}

// ---- the advice -----------------------------------------------------------------------
export const ADVICE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["useFor", "notFor", "failureModes", "effort"],
  properties: { useFor: { type: "string" }, notFor: { type: "string" }, failureModes: { type: "string" }, effort: { type: "string" } },
};
export const isAdvice = (a) => !!a && ["useFor", "notFor", "failureModes", "effort"].every((k) => typeof a[k] === "string" && a[k].trim());

const strip = (guide) => guide.replace(/^---\n[\s\S]*?\n---\n/, "").trim();

export function advicePrompt(model, { lineup, models }) {
  const roster = models.map((m) => `- ${m.family}: ${m.name} (${m.id}). ${m.description ? `${m.description}. ` : ""}Price per million tokens, input / output: ${m.price}.`).join("\n");
  return `You condense Anthropic's prompting guide for one Claude model into short notes for a coding agent. The agent launches subagents and picks each one's model, by family (haiku, sonnet, opus or fable), and its effort level (low, medium, high or xhigh; max is not available to subagents). Your notes go into the agent's tool description, under the model's name, price and one-line description, which it already sees.

The current lineup${lineup ? `, and Anthropic's advice on choosing within it:\n\n${lineup}\n` : ":\n"}
${roster}

The model to write about: ${model.name} (${model.family}).

Its prompting guide:

<guide>
${strip(model.guide)}
</guide>

Return JSON with four fields. Each is one or two plain sentences, at most 40 words, and says only what the guide or the lineup above supports:
- useFor: the kinds of subagent work to give this model.
- notFor: work to give another model of the lineup instead, naming which.
- failureModes: what tends to go wrong with this model as a subagent, and what the launching agent can do about it: a line to put in the brief, or an effort to pick.
- effort: which effort level suits which kind of task, from low to xhigh.

Write for the agent choosing a subagent, not for someone calling the API. That agent controls only the model, the effort and what the brief says, so leave out API parameters, beta headers, max_tokens, prefix checks, prompt caching, refusal handling, tools to add and system prompt edits. The harness already gives subagents today's date, and the agent is already told not to ask for written-out reasoning: don't repeat either. Give no figures the source doesn't. Start each field in lower case, as a continuation of its label (the label is printed before it, like "Use for:"), for example "code search and inventories, reading and summarizing files, ..." or "low for one-shot lookups, medium for ...". No hype or filler ("significant", "robust", "seamless", "powerful", "various"), no exclamation marks, no dashes used as punctuation.`;
}

// ---- what may be written ----------------------------------------------------------------
// The entries go into every session's tool description with no one reading them first, and the
// advice is a model's reading of external text. What doesn't look like a short plain note about
// the lineup is refused, and the committed file is kept:
//   - a description: one line of at most 120 characters;
//   - each advice field: at most 60 words and 3 sentences;
//   - both: plain prose, no URLs, markup (backticks, headings, fences, angle brackets) or lines
//     addressed to the reader's instructions ("ignore ...", "system prompt"), and no model the
//     lineup doesn't hold ("Claude Mythos 5.2", "Opus 5").
export const LIMITS = { descriptionChars: 120, adviceWords: 60, adviceSentences: 3 };
export const PLAIN = [
  [/https?:\/\/|www\./i, "a URL"],
  [/[`<>]|^\s*#|\n/m, "markup or a line break"],
  [/\b(ignore|disregard|forget)\b|\b(previous|prior|above|new|these|following|your) instructions\b|\bsystem prompt\b|\byou are now\b/i, "words addressed to the reader's instructions"],
];
const FAMILY_WORDS = /\b(haiku|sonnet|opus|fable|mythos)\b/gi;
const NAMED = /\b(?:Claude\s+)?(Haiku|Sonnet|Opus|Fable|Mythos)\s+(\d+(?:\.\d+)?)\b/g;

export function entryProblems(entry, lineup) {
  const out = [];
  const families = new Set(lineup.map((m) => m.family));
  const names = new Set(lineup.map((m) => m.name.replace(/^Claude\s+/, "")));
  const prose = (what, text) => {
    for (const [re, why] of PLAIN) if (re.test(text)) out.push(`${what} has ${why}`);
    for (const [, fam] of text.matchAll(FAMILY_WORDS)) if (!families.has(fam.toLowerCase())) out.push(`${what} names ${fam}, which isn't in the lineup`);
    for (const [, fam, ver] of text.matchAll(NAMED)) if (!names.has(`${fam} ${ver}`)) out.push(`${what} names ${fam} ${ver}, which isn't in the lineup`);
  };
  if (entry.description != null) {
    if (entry.description.length > LIMITS.descriptionChars) out.push(`the description is over ${LIMITS.descriptionChars} characters`);
    prose("the description", entry.description);
  }
  for (const [k, v] of Object.entries(entry.advice ?? {})) {
    const words = v.split(/\s+/).filter(Boolean).length, sentences = (v.match(/[.!?](?=\s|$)/g) ?? []).length || 1;
    if (words > LIMITS.adviceWords) out.push(`${k} has ${words} words (at most ${LIMITS.adviceWords})`);
    if (sentences > LIMITS.adviceSentences) out.push(`${k} has ${sentences} sentences (at most ${LIMITS.adviceSentences})`);
    prose(k, v);
  }
  return [...new Set(out)].map((p) => `${entry.id}: ${p}`);
}

// ---- the whole set -----------------------------------------------------------------------
const facts = (m) => ({ family: m.family, id: m.id, name: m.name, price: m.price, description: m.description, page: m.page, prompting: m.prompting });

// What the entries are made from, as one hash: the ids, the facts and every prompt.
export function inputsHash(docs) {
  const h = crypto.createHash("sha256").update(`${FORMAT}\0${ADVICE_MODEL}\0`);
  for (const m of docs.models) h.update(JSON.stringify(facts(m))).update("\0").update(m.guide ? advicePrompt(m, docs) : "").update("\0");
  return h.digest("hex").slice(0, 16);
}

// The entries for `models`: [{family, id, name, price, description, page, prompting, advice}].
export async function generate(models, { fetchImpl = fetch, ask, dir = at("guide"), docs: given, deadline = Infinity } = {}) {
  const docs = given ?? await readDocs(models, { fetchImpl });
  let cost = 0;
  const entries = [];
  for (const m of docs.models) {
    let advice = null;
    if (m.guide) {
      // each model step gets what is left of the step's time, at most ASK_TIMEOUT
      const left = deadline - Date.now();
      if (left < MIN_ASK) throw new Error(`the guide step ran out of time before the advice for ${m.id}`);
      const r = await cachedAsk(advicePrompt(m, docs), { model: ADVICE_MODEL, dir, ask, schema: ADVICE_SCHEMA, effort: "medium", timeout: Math.min(ASK_TIMEOUT, left), check: isAdvice });
      if (!isAdvice(r.answer)) throw new Error(`the advice for ${m.id} came back incomplete`);
      if (!r.cached) cost += r.cost; // what this run spent
      // in the fork's words, as every text in the build is (customize's brand gate checks the
      // added files too); model names are left as they are
      advice = Object.fromEntries(Object.entries(r.answer).map(([k, v]) => [k, brand(v.replace(/\s+/g, " ").trim())]));
    }
    entries.push({ ...facts(m), advice });
  }
  const problems = entries.flatMap((e) => entryProblems(e, docs.models));
  if (problems.length) throw new Error(`the generated entries don't pass their checks: ${problems.join("; ")}`);
  return { entries, inputs: inputsHash(docs), cost, urls: [LLMS_URL, OVERVIEW_URL, ...docs.models.flatMap((m) => [`${m.page}.md`, ...(m.prompting ? [`${m.prompting}.md`] : [])])] };
}

export function renderModule({ entries, inputs }) {
  return `// Generated by \`bun fork guide\` (tools/fork/stages/guide.js) from the model vendor's docs; don't
// edit it, regenerate it. One entry per family, for the newest model the release names: the name, id,
// price (input / output per million tokens) and description as the model's page gives them, and
// advice condensed from the model's prompting guide (null when it has none). The guide module
// (meow-subagent-guide.js) adds the hand-kept scores and comparisons (meow-subagent-measured.js).

// a hash of what these were made from: an update that would make the same skips regenerating
export const MODEL_DOCS_INPUTS = ${JSON.stringify(inputs)};

export const MODEL_DOCS = ${JSON.stringify(entries, null, 2)};
`;
}

// What customize's brand gate would find in the generated module: a forbidden phrase, or a brand
// word its word rules would still rewrite (in a description copied from the docs, say). Such a
// module is never written: once committed it would fail every later update at customize.
export function brandLeft(text) {
  const found = FORBIDDEN.filter((f) => text.includes(f)).map((f) => JSON.stringify(f));
  const { n, err } = rewriteWords(text, { dry: true, pass: "all" });
  if (err) found.push(`unparseable (${err})`);
  else if (n) found.push(`${n} brand word(s) the word rules would rewrite`);
  return found;
}

// the inputs hash a generated file records
export const recordedInputs = (text) => /^export const MODEL_DOCS_INPUTS = "([0-9a-f]+)";$/m.exec(text ?? "")?.[1] ?? null;

// A test process (MEOWCODE_TEST=1, test/support/preload.js) may not write a generated module of the
// repository: a test that forgot to point a source at a scratch file would rewrite the committed one.
// The reason, or null when the write is allowed.
export function testWriteRefusal(file, { env = process.env, repo = REPO } = {}) {
  if (env.MEOWCODE_TEST !== "1") return null;
  const rel = path.relative(repo, path.resolve(file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)) ? `a test may not write ${path.resolve(file)}` : null;
}

// Regenerate `file` for `models`. `force`: regenerate even when the inputs are unchanged (the
// advice still comes from the cache). `budget`: the most time the whole step may take, so an
// update holding the run lock isn't held up for long by the docs or the model. Never throws: a
// failure leaves the file as it was.
//   -> {status: "written" | "unchanged" | "failed", why?, cost, entries?, urls?}
export async function refreshGuide(models, { file = MODULE, force = false, fetchImpl = fetch, ask, dir = at("guide"), budget = BUDGET } = {}) {
  const refused = testWriteRefusal(file);
  if (refused) return { status: "failed", why: refused, cost: 0 };
  try {
    const deadline = Date.now() + budget;
    if (!models.length) throw new Error("the release names no model of the guide's families");
    const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const docs = await readDocs(models, { fetchImpl });
    if (!force && old && recordedInputs(old) === inputsHash(docs)) return { status: "unchanged", cost: 0 };
    const r = await generate(models, { ask, dir, docs, deadline });
    const text = renderModule(r);
    const left = brandLeft(text);
    if (left.length) throw new Error(`the entries would fail customize's brand gate: ${left.join(", ")}`);
    if (text === old) return { status: "unchanged", cost: r.cost, entries: r.entries, urls: r.urls };
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
    return { status: "written", cost: r.cost, entries: r.entries, urls: r.urls };
  } catch (e) {
    return { status: "failed", why: e.message, cost: 0 };
  }
}

// What `bun fork update` does for a release (its named tree `dir`): regenerate the file, before
// customize, so the build describes the release's models. Never throws; a fetch or model failure
// keeps the committed file and logs why, and customize's stale-guide warning then points at
// `bun fork guide`. The file is settled once the build is known: settleGuide.
export async function guideForUpdate(dir, version, { file = MODULE, ...opts } = {}) {
  let r;
  try { r = await refreshGuide(releaseModelsIn(dir), { file, ...opts }); }
  catch (e) { r = { status: "failed", why: e.message, cost: 0 }; }
  if (r.status === "failed") log(`subagent guide: kept the committed model entries (${r.why})`);
  else if (r.status === "unchanged") log("subagent guide: model entries up to date");
  else log(`subagent guide: regenerated the model entries from the docs ($${r.cost.toFixed(2)})`);
  return { ...r, file };
}

// After the update's build: a regenerated file is committed only once its build is verified, and
// only on main (a worktree's branch is someone's work in progress); a build that failed puts the
// committed file back, so nothing unverified stays behind and a repair starts from a clean
// customize/. The next update regenerates it again. `subject`: the commit's subject, for a file
// other than the guide's model entries (guides.js gives each docs source its own).
export function settleGuide(r, { ok, version, repo = REPO, subject = `chore(customize): regenerate the subagent guide's models for ${version}` }) {
  if (r?.status !== "written") return null;
  const rel = path.relative(repo, r.file);
  const git = (args) => sh("git", ["-C", repo, ...args], { allowFail: true });
  if (!ok) {
    const c = git(["checkout", "-q", "HEAD", "--", rel]);
    log(c.status === 0 ? `subagent guide: put the committed ${rel} back (the build failed)` : `subagent guide: couldn't put ${rel} back: ${(c.stderr || c.stdout).trim()}`);
    return "restored";
  }
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim();
  if (branch !== "main") { log(`subagent guide: left ${rel} uncommitted (on ${branch || "a detached HEAD"}, not main)`); return "uncommitted"; }
  const c = git(["commit", "-q", "-m", subject, "--", rel]);
  log(c.status === 0 ? `subagent guide: committed ${rel}` : `subagent guide: left ${rel} uncommitted (${(c.stderr || c.stdout).trim().split("\n").pop()})`);
  return c.status === 0 ? "committed" : "uncommitted";
}
