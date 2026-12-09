// guide-openai: the OpenAI side of the subagent guide, and the generation every foreign provider
// shares. A GPT model's facts come from its page on
// developers.openai.com (parseOpenAIPage), its advice is condensed by a model from the sections of
// OpenAI's GPT-6 guide that foreign-models.json names (adviceSource, openaiAdvicePrompt), and the
// result is held to the same limits as the Claude entries (foreignEntryProblems).
//
// A provider is a ForeignSource: { provider, parse(md), prompt(model, { claude, source }), problems(entry,
// { claude }), subject }. OPENAI_SOURCE is this file's; guide-google.js has Google's. The generation
// (readForeignDocs, generateForeign, refreshForeignFacts) takes the source and writes the one generated
// facts module, customize/added/src/meow-models-facts.js: the registry's DOCS_FACTS and the subagent
// guide's FOREIGN_DOCS. As the Claude guide's file it is committed, records a hash of what it was
// made from, and is kept as it is when the docs or the model fail. A failure costs one model, never
// the file: that model keeps its committed facts and entry. A run for one provider rewrites that
// provider's rows and hash only.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { REPO, log } from "../lib/run.js";
import { at } from "../lib/store.js";
import { cachedAsk } from "../lib/ask.js";
import { getDoc } from "../lib/docs.js";
import { brand } from "./notes.js";
import { LIMITS, PLAIN, ADVICE_MODEL, ADVICE_SCHEMA, isAdvice, ASK_TIMEOUT, BUDGET, MIN_ASK, brandLeft, testWriteRefusal } from "./guide.js";
import { MODEL_DOCS } from "../../../customize/added/src/meow-subagent-models.js";

export const FOREIGN_MODELS_FILE = path.join(REPO, "tools/fork/foreign-models.json");

// The models of one provider, each with the page and the advice source it is read from: the
// provider's, unless the model names its own ({id} is filled in).
export function readForeignModels(provider = "openai", file = FOREIGN_MODELS_FILE) {
  const p = JSON.parse(fs.readFileSync(file, "utf8"))[provider];
  if (!p) throw new Error(`${file} has no provider ${provider}`);
  if (!Array.isArray(p.models)) throw new Error(`${file}: provider ${provider} has no models`);
  const fill = (s, id) => s.replaceAll("{id}", id);
  return p.models.map((m) => {
    const advice = m.advice ?? p.advice;
    const missing = typeof (m.page ?? p.page) !== "string" ? "page" : typeof advice?.url !== "string" || !Array.isArray(advice.sections) ? "advice" : null;
    if (missing) throw new Error(`${file}: provider ${provider}, model ${m.id ?? "(no id)"} has no ${missing}`);
    return {
      provider, alias: p.alias, plan: p.plan, id: m.id,
      page: fill(m.page ?? p.page, m.id),
      advice: { url: fill(advice.url, m.id), sections: [...advice.sections] },
    };
  });
}

// ---- a model's page --------------------------------------------------------------------
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// "Apr 30, 2026" -> "April 2026"
export function knowledgeCutoffOf(text) {
  const m = /\b([A-Z][a-z]{2}) \d{1,2}, (\d{4})\b/.exec(text);
  const month = m && MONTHS.find((n) => n.startsWith(m[1]));
  return month ? `${month} ${m[2]}` : null;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const number = (s) => (s == null ? null : Number(s.replaceAll(",", "")));

// What a GPT model's page says about it, as written there (null when it isn't a model page: no
// title or no "Model ID"); a line the page lacks gives null (no levels, no modalities):
//   name         the H1; description the blockquote under it (not the docs-index note)
//   effort       the sentence "`reasoning.effort` supports `low`, `medium` (default), ..."
//   modalities   "Input modalities: text, image", as lower-case words; the output line isn't kept
export function parseOpenAIPage(md) {
  const name = /^# (.+?)\s*$/m.exec(md)?.[1] ?? null;
  const id = /^Model ID: `([^`]+)`/m.exec(md)?.[1] ?? null;
  if (!name || !id) return null;
  const description = md.split("\n").filter((l) => l.startsWith("> ")).map((l) => l.slice(2).trim())
    .find((l) => !l.startsWith("For the complete documentation index")) ?? null;
  const sentence = /`reasoning\.effort`\s+supports\s+([^.]*)\./.exec(md)?.[1] ?? "";
  const levels = [...sentence.matchAll(/`([a-z]+)`(\s*\(default\))?/g)].filter((m) => EFFORTS.includes(m[1]));
  const input = /^- Input modalities: (.+?)\s*$/m.exec(md)?.[1];
  const cutoff = /^- (.+?) knowledge cutoff\s*$/m.exec(md)?.[1];
  return {
    id, name, description,
    contextWindow: number(/^- ([\d,]+) context window/m.exec(md)?.[1]),
    maxInput: number(/^- Maximum input tokens: ([\d,]+)/m.exec(md)?.[1]),
    maxOutput: number(/^- ([\d,]+) max output tokens/m.exec(md)?.[1]),
    effortLevels: levels.map((m) => m[1]),
    defaultEffort: levels.find((m) => m[2])?.[1] ?? null,
    modalities: input ? input.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : [],
    knowledgeCutoff: cutoff ? knowledgeCutoffOf(cutoff) : null,
  };
}

// ---- the guide's sections --------------------------------------------------------------
// a docs site's template tags ({% id="x" %}, {% tabs %}), which a heading or a section may carry
const TAGS = /\{%[\s\S]*?%\}/g;
// a line without its tags; one that was only tags is empty (a line with no tag is left as it is)
const untagged = (line) => { const t = line.replace(TAGS, ""); return t === line ? line : t.trim() === "" ? "" : t; };

// The lines of a markdown text with whether each is a heading: a "#" line inside a code fence
// is code, not a heading.
function headings(md) {
  let fence = null;
  return md.split("\n").map((line) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) fence = fence === null ? f[1][0] : fence === f[1][0] ? null : fence;
    const h = fence === null && !f ? /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line) : null;
    return { line, heading: h ? h[1].replace(TAGS, "").trim() : null };
  });
}

// the text under `heading`, trimmed, up to the next heading of any level; null without it
export function sectionText(md, heading) {
  const lines = headings(md);
  const from = lines.findIndex((l) => l.heading === heading);
  if (from < 0) return null;
  let to = lines.findIndex((l, i) => i > from && l.heading !== null);
  if (to < 0) to = lines.length;
  return lines.slice(from + 1, to).map((l) => l.line).join("\n").trim();
}

// page furniture inside a section: the docs-index note and the anchor tags
const FURNITURE = /^(?:> For the complete documentation index\b.*|<a id="[^"]*"[^>]*><\/a>)$/;

// each found section as "## <heading>\n<text>", joined by a blank line; null when none is found
export function adviceSource(md, sections) {
  const parts = [];
  for (const h of sections) {
    const t = sectionText(md, h);
    if (t === null) continue;
    const text = t.split("\n").filter((l) => !FURNITURE.test(l.trim())).map(untagged).join("\n").replace(/\n{3,}/g, "\n\n").trim();
    parts.push(`## ${h}\n${text}`);
  }
  return parts.length ? parts.join("\n\n") : null;
}

// ---- the advice --------------------------------------------------------------------------
// OpenAI's guide condensed for one GPT model; the wording of the four fields is advicePrompt's
// (guide.js). The lineup is the Claude families plus this model as gpt, and no other GPT model.
export function openaiAdvicePrompt(model, { claude = MODEL_DOCS, source } = {}) {
  const roster = [
    ...claude.map((m) => `- ${m.family}: ${m.name} (${m.id}). ${m.description ? `${m.description}. ` : ""}Price per million tokens, input / output: ${m.price}.`),
    `- gpt: ${model.name} (${model.id}).${model.description ? ` ${model.description}` : ""}`,
  ].join("\n");
  return `You condense OpenAI's GPT-6 guide for one GPT model into short notes for a coding agent. The agent launches subagents and picks each one's model, by family (${claude.map((m) => m.family).join(", ")} or gpt), and its effort level (low, medium, high or xhigh; max is not available to subagents). Your notes go into the agent's tool description, under the model's name and one-line description, which it already sees.

The lineup of models the agent can pick from:

${roster}

The model to write about: ${model.name} (gpt). The guide covers several GPT models; use only what applies to this one, and name no other GPT model. Where the guide compares models, say what this one is for and not for in terms of the lineup above.

The sections of the guide:

<guide>
${source}
</guide>

Return JSON with four fields. Each is one or two plain sentences, at most 40 words, and says only what the guide or the lineup above supports:
- useFor: the kinds of subagent work to give this model.
- notFor: work to give another model of the lineup instead, naming which (a Claude family: ${claude.map((m) => m.family).join(", ")}).
- failureModes: what tends to go wrong with this model as a subagent, and what the launching agent can do about it: a line to put in the brief, or an effort to pick.
- effort: which effort level suits which kind of task, from low to xhigh.

Write for the agent choosing a subagent, not for someone calling the API. That agent controls only the model, the effort and what the brief says, so leave out API parameters, beta headers, max_tokens, prefix checks, prompt caching, refusal handling, tools to add and system prompt edits. The harness already gives subagents today's date, and the agent is already told not to ask for written-out reasoning: don't repeat either. Give no figures the source doesn't. Start each field in lower case, as a continuation of its label (the label is printed before it, like "Use for:"), for example "code search and inventories, reading and summarizing files, ..." or "low for one-shot lookups, medium for ...". No hype or filler ("significant", "robust", "seamless", "powerful", "various"), no exclamation marks, no dashes used as punctuation.`;
}

// ---- what may be written -------------------------------------------------------------------
// entryProblems' checks (guide.js) for a GPT entry: the same limits and plain-prose rules. A
// Claude family word or name is allowed when it is in the lineup given; the entry's own name is
// allowed; any other GPT name is a problem.
const FAMILY_WORDS = /\b(haiku|sonnet|opus|fable|mythos)\b/gi;
const CLAUDE_NAMED = /\b(?:Claude\s+)?(Haiku|Sonnet|Opus|Fable|Mythos)\s+(\d+(?:\.\d+)?)\b/g;
const GPT_NAMED = /\bGPT-\d+(?:\.\d+)?(?:\s+[A-Z][a-z]+)?/g;
const GPT_IDS = /\bgpt-\d(?:[\w.-]*\w)?/g;

// `vendor`: the provider's own model names, [[pattern of a name or an id, whether it is the entry's own]].
// The entry's own name is allowed; any other is a problem.
const OPENAI_NAMES = [
  [GPT_NAMED, (m, entry) => entry.name === m || entry.name?.startsWith(`${m} `)],   // "GPT-6.1" in "GPT-6.1 Sol"; "GPT-6" isn't
  [GPT_IDS, (m, entry) => m === entry.id],
];
export function foreignEntryProblems(entry, { claude = MODEL_DOCS, vendor = OPENAI_NAMES } = {}) {
  const out = [];
  const families = new Set(claude.map((m) => m.family));
  const names = new Set(claude.map((m) => m.name.replace(/^Claude\s+/, "")));
  const prose = (what, text) => {
    for (const [re, why] of PLAIN) if (re.test(text)) out.push(`${what} has ${why}`);
    for (const [, fam] of text.matchAll(FAMILY_WORDS)) if (!families.has(fam.toLowerCase())) out.push(`${what} names ${fam}, which isn't in the lineup`);
    for (const [, fam, ver] of text.matchAll(CLAUDE_NAMED)) if (!names.has(`${fam} ${ver}`)) out.push(`${what} names ${fam} ${ver}, which isn't in the lineup`);
    for (const [re, own] of vendor) for (const [named] of text.matchAll(re)) if (!own(named, entry)) out.push(`${what} names ${named}, which isn't in the lineup`);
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

// ---- the sources -------------------------------------------------------------------------------
// ForeignSource = { provider, parse(md) -> facts | null, prompt(model, { claude, source }) -> string,
// problems(entry, { claude }) -> string[], subject }: what one provider's generation needs of it.
// `subject` is the provider's short name in the logs and in a commit's subject ("gpt").
export const OPENAI_SOURCE = { provider: "openai", parse: parseOpenAIPage, prompt: openaiAdvicePrompt, problems: foreignEntryProblems, subject: "gpt" };

// ---- the generation --------------------------------------------------------------------------
export const FACTS_MODULE = path.join(REPO, "customize/added/src/meow-models-facts.js");
// bump when the prompt or what the module holds changes, so the next update regenerates
export const FACTS_FORMAT = 1;

// The pages of `list` (readForeignModels): each model's page facts and its advice source, the text
// of its guide's sections (null when that failed). One fetch per advice URL. A model whose page
// can't be read or isn't its model's page is left out of `models` and listed in `failed`; one
// whose advice source failed is in both, the reason starting "advice: ".
export async function readForeignDocs(list, { fetchImpl = fetch, parse = parseOpenAIPage } = {}) {
  const models = [], failed = [], guides = new Map();
  for (const m of list) {
    let facts;
    try {
      facts = parse(await getDoc(m.page, fetchImpl));
      if (!facts) throw new Error(`${m.page} is not a model page`);
      if (facts.id !== m.id) throw new Error(`${m.page} names ${facts.id}, not ${m.id}`);
    } catch (e) {
      failed.push({ id: m.id, why: e.message });
      continue;
    }
    if (!guides.has(m.advice.url)) {
      try { guides.set(m.advice.url, { md: await getDoc(m.advice.url, fetchImpl) }); }
      catch (e) { guides.set(m.advice.url, { why: e.message }); }
    }
    const g = guides.get(m.advice.url);
    const source = g.md === undefined ? null : adviceSource(g.md, m.advice.sections);
    if (source === null) failed.push({ id: m.id, why: `advice: ${g.why ?? `${m.advice.url} has none of the sections ${m.advice.sections.join(", ")}`}` });
    models.push({ ...facts, provider: m.provider, alias: m.alias, plan: m.plan, page: m.page, source });
  }
  return { models, failed };
}

// A model's DOCS_FACTS row: the page's facts, a field the page lacks (null, []) left out.
const FACT_FIELDS = ["contextWindow", "maxInput", "maxOutput", "effortLevels", "defaultEffort", "modalities", "knowledgeCutoff"];
const absent = (v) => v == null || (Array.isArray(v) && v.length === 0);
function factsRow(m) {
  const row = { provider: m.provider, displayName: m.name };
  for (const k of FACT_FIELDS) if (!absent(m[k])) row[k] = m[k];
  return row;
}

// What the module is made from, as one hash: the format, the advice model, each model's facts
// and prompt, and the Claude lineup's ids (the prompt names them). A page that failed is in the
// inputs (docs.failed), so it counts until the page reads again. `retry`: the ids whose model step
// failed (a throw, a time-out, an incomplete answer), which the same inputs may not repeat; folded
// in, they make the recorded hash one no later run's inputs can match, so the next update asks
// again. The prompt hashed is the source's own (`source.prompt`), so a provider's hash moves with its
// prompt and with nothing else's. A permanent miss (a page that isn't there, a guide without the sections, an entry that
// fails its checks) is not folded in: asking again would give it again.
export function foreignInputsHash(docs, claude = MODEL_DOCS, retry = [], source = OPENAI_SOURCE) {
  const h = crypto.createHash("sha256").update(`${FACTS_FORMAT}\0${ADVICE_MODEL}\0${claude.map((d) => d.id).join(",")}\0`);
  for (const m of docs.models) {
    h.update(JSON.stringify({ ...factsRow(m), id: m.id, alias: m.alias, plan: m.plan, description: m.description, page: m.page })).update("\0")
      .update(m.source === null ? "" : source.prompt(m, { claude, source: m.source })).update("\0");
  }
  for (const f of docs.failed) h.update(`${f.id}\0`);
  for (const id of retry) h.update(`retry\0${id}\0`);
  return h.digest("hex").slice(0, 16);
}

// The facts and guide entries for `list`, model by model. `committed` is the current module's
// { DOCS_FACTS, FOREIGN_DOCS }: a model whose page failed, or whose entry fails its checks, keeps
// its committed facts and entry (left out when it has none); one whose advice failed keeps its
// committed advice (null when none). Each is listed in `kept` with the reason; the ids whose model
// step failed are also in `retry`.
export async function generateForeign(list, { fetchImpl = fetch, ask, dir = at("guide"), deadline = Infinity, committed = { DOCS_FACTS: {}, FOREIGN_DOCS: [] }, claude = MODEL_DOCS, docs: given, source: vendor = OPENAI_SOURCE } = {}) {
  const docs = given ?? await readForeignDocs(list, { fetchImpl, parse: vendor.parse });
  const read = new Map(docs.models.map((m) => [m.id, m]));
  const why = new Map(docs.failed.map((f) => [f.id, f.why]));
  const oldEntry = (id) => committed.FOREIGN_DOCS.find((d) => d.id === id) ?? null;
  const facts = {}, entries = [], kept = [], retry = [];
  let cost = 0;
  const keepCommitted = (id) => {
    if (Object.hasOwn(committed.DOCS_FACTS, id)) facts[id] = committed.DOCS_FACTS[id];
    if (oldEntry(id)) entries.push(oldEntry(id));
  };
  for (const { id } of list) {
    const m = read.get(id);
    if (!m) { kept.push({ id, why: why.get(id) }); keepCommitted(id); continue; }
    let advice = null;
    if (m.source !== null) {
      try {
        const left = deadline - Date.now();
        if (left < MIN_ASK) throw new Error("the guide step ran out of time");
        const r = await cachedAsk(vendor.prompt(m, { claude, source: m.source }), { model: ADVICE_MODEL, dir, ask, schema: ADVICE_SCHEMA, effort: "medium", timeout: Math.min(ASK_TIMEOUT, left), check: isAdvice });
        if (!isAdvice(r.answer)) throw new Error("the advice came back incomplete");
        if (!r.cached) cost += r.cost;
        // in the fork's words, as generate (guide.js) does; model names are left as they are
        advice = Object.fromEntries(Object.entries(r.answer).map(([k, v]) => [k, brand(v.replace(/\s+/g, " ").trim())]));
      } catch (e) {
        why.set(id, `advice: ${e.message}`);
        retry.push(id);
      }
    }
    if (advice === null) {
      advice = oldEntry(id)?.advice ?? null;
      if (why.has(id)) kept.push({ id, why: why.get(id) });
    }
    const entry = { provider: m.provider, alias: m.alias, id, name: m.name, plan: m.plan, description: m.description, page: m.page.replace(/\.md$/, ""), advice };
    const problems = vendor.problems(entry, { claude });
    if (problems.length) {
      if (kept.at(-1)?.id === id) kept.pop();
      kept.push({ id, why: problems.join("; ") });
      keepCommitted(id);
      continue;
    }
    facts[id] = factsRow(m);
    entries.push(entry);
  }
  return { facts, docs: entries, inputs: foreignInputsHash(docs, claude, retry, vendor), cost, kept, retry };
}

// JSON with every character past ASCII escaped: the module is an added source, which is ASCII.
const asciiJSON = (v) => JSON.stringify(v, null, 2).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// `inputs`: { [provider]: "<16 hex>" }, one hash per provider (a string is OpenAI's, as 1c wrote it)
export function renderFactsModule({ facts, docs, inputs }) {
  const hashes = typeof inputs === "string" ? { openai: inputs } : inputs;
  return `// Generated by \`bun fork guide\` (tools/fork/stages/guide-openai.js) from the vendors' docs; don't edit it, regenerate it.
// DOCS_FACTS: each model's facts as its page states them (absent fields left out; modalities is the list of input
// kinds). FOREIGN_DOCS: the subagent guide's entries, advice condensed from the vendor's prompting guide (null when it
// has none).
export const FOREIGN_DOCS_INPUTS = ${JSON.stringify(hashes)};
export const DOCS_FACTS = ${asciiJSON(facts)};
export const FOREIGN_DOCS = ${asciiJSON(docs)};
`;
}

// the inputs hashes a generated module records, { [provider]: hash } (a string, which a module 1c
// wrote holds, is OpenAI's); {} when there are none or they can't be read
export function recordedInputsMap(text) {
  const raw = /^export const FOREIGN_DOCS_INPUTS = (.+);$/m.exec(text ?? "")?.[1];
  let v;
  try { v = raw === undefined ? undefined : JSON.parse(raw); } catch { return {}; }
  if (typeof v === "string") return /^[0-9a-f]+$/.test(v) ? { openai: v } : {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([, h]) => typeof h === "string" && /^[0-9a-f]+$/.test(h)));
}
// one provider's recorded inputs hash, or null
export const recordedForeignInputs = (text, provider = "openai") => recordedInputsMap(text)[provider] ?? null;

// The committed values, read from the module's text (an import() would be cached for the process,
// and a second refresh would see the first one's values). A constant the text lacks is empty (1a's
// module has DOCS_FACTS only); null when neither is there or one isn't readable.
export function parseFactsModule(text) {
  const value = (name) => {
    const head = `\nexport const ${name} = `;
    const at = `\n${text ?? ""}`.indexOf(head);
    if (at < 0) return undefined;
    const from = at + head.length - 1, to = (text ?? "").indexOf(";\n", from);
    try { return JSON.parse((text ?? "").slice(from, to < 0 ? undefined : to)); } catch { return null; }
  };
  const facts = value("DOCS_FACTS"), docs = value("FOREIGN_DOCS");
  if (facts === null || docs === null || (facts === undefined && docs === undefined)) return null;
  const ok = (facts === undefined || (typeof facts === "object" && !Array.isArray(facts))) && (docs === undefined || Array.isArray(docs));
  return ok ? { DOCS_FACTS: facts ?? {}, FOREIGN_DOCS: docs ?? [] } : null;
}

// The providers foreign-models.json names, in its order, then any other the module holds (in the order
// it has them): the order every provider's rows and hash go in, so a module written one provider at a
// time is the one a from-scratch run writes.
function providerOrder(present, file = FOREIGN_MODELS_FILE) {
  let named = [];
  try { named = Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))); } catch {}
  const here = [...new Set(present)];
  return [...named.filter((p) => here.includes(p)), ...here.filter((p) => !named.includes(p))];
}

const inputsInOrder = (map) => Object.fromEntries(providerOrder(Object.keys(map)).map((p) => [p, map[p]]));

// The module holds every provider's rows; this source writes only its own provider's and keeps the
// others' committed rows as they are (spec section 13: each provider's source writes the one module, keeping the
// rest). Providers go in providerOrder's order.
function mergeProvider(committed, provider, facts, docs) {
  const order = providerOrder([...Object.values(committed.DOCS_FACTS).map((r) => r?.provider), ...committed.FOREIGN_DOCS.map((d) => d?.provider), provider]);
  const outFacts = {}, outDocs = [];
  for (const p of order) {
    if (p === provider) { Object.assign(outFacts, facts); outDocs.push(...docs); continue; }
    for (const [id, row] of Object.entries(committed.DOCS_FACTS)) if (row?.provider === p) outFacts[id] = row;
    outDocs.push(...committed.FOREIGN_DOCS.filter((d) => d?.provider === p));
  }
  return { facts: outFacts, docs: outDocs };
}

// Regenerate `file` for the provider's models (foreign-models.json, or `listOverride`). `force`:
// regenerate even when the inputs are unchanged (the advice still comes from the cache). Never
// throws: a failure leaves the file as it was.
//   -> {status: "written" | "unchanged" | "failed", why?, cost, kept?, file}
export async function refreshForeignFacts({ file = FACTS_MODULE, force = false, fetchImpl = fetch, ask, dir = at("guide"), budget = BUDGET, claude = MODEL_DOCS, listOverride, source: vendor = OPENAI_SOURCE } = {}) {
  const refused = testWriteRefusal(file);
  if (refused) return { status: "failed", why: refused, cost: 0, file };
  try {
    const deadline = Date.now() + budget;
    const list = listOverride ?? readForeignModels(vendor.provider);
    if (!list.length) throw new Error("foreign-models.json names no model");
    const provider = vendor.provider;
    const stray = list.find((m) => m.provider !== provider);
    if (stray) throw new Error(`${stray.id} is ${stray.provider}'s, not ${provider}'s`);
    const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    // a module that is there but can't be read holds rows this source can't keep (another
    // provider's): leave it as it is rather than write it without them
    const committed = old === null ? { DOCS_FACTS: {}, FOREIGN_DOCS: [] } : parseFactsModule(old);
    if (!committed) throw new Error(`${file} can't be read as a facts module`);
    const docs = await readForeignDocs(list, { fetchImpl, parse: vendor.parse });
    if (!docs.models.length) throw new Error(`no model's page could be read (${docs.failed[0]?.why})`);
    if (!force && old && recordedForeignInputs(old, provider) === foreignInputsHash(docs, claude, [], vendor)) return { status: "unchanged", cost: 0, file };
    const r = await generateForeign(list, { ask, dir, deadline, committed, claude, docs, source: vendor });
    for (const k of r.kept) {
      const what = k.why.startsWith("advice: ") ? (r.docs.find((d) => d.id === k.id)?.advice ? "kept its committed advice" : "no advice")
        : Object.hasOwn(r.facts, k.id) ? "kept its committed entry" : "left out";
      log(`${vendor.subject} docs facts: ${k.id}: ${what} (${k.why})`);
    }
    const merged = mergeProvider(committed, provider, r.facts, r.docs);
    const text = renderFactsModule({ ...merged, inputs: inputsInOrder({ ...recordedInputsMap(old), [provider]: r.inputs }) });
    const left = brandLeft(text);
    if (left.length) throw new Error(`the facts would fail customize's brand gate: ${left.join(", ")}`);
    // The same rows under another hash: a stale recorded hash is rewritten (else every update would
    // regenerate), unless a model step failed this run, whose hash is meant to differ next time and
    // would then make a commit of every update.
    const body = (t) => t?.replace(/^export const FOREIGN_DOCS_INPUTS = .*$/m, "");
    if (body(text) === body(old) && (r.retry.length || recordedForeignInputs(old, provider) === r.inputs)) return { status: "unchanged", cost: r.cost, kept: r.kept, file };
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
    return { status: "written", cost: r.cost, kept: r.kept, file };
  } catch (e) {
    return { status: "failed", why: e.message, cost: 0, file };
  }
}
