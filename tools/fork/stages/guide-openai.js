// guide-openai: the OpenAI side of the subagent guide. A GPT model's facts come from its page on
// developers.openai.com (parseOpenAIPage), its advice is condensed by a model from the sections of
// OpenAI's GPT-6 guide that foreign-models.json names (adviceSource, openaiAdvicePrompt), and the
// result is held to the same limits as the Claude entries (foreignEntryProblems). Fetching and
// writing are the caller's: this module reads text and returns text.
import fs from "node:fs";
import path from "node:path";
import { REPO } from "../lib/run.js";
import { LIMITS, PLAIN } from "./guide.js";
import { MODEL_DOCS } from "../../../customize/added/src/meow-subagent-models.js";

export const FOREIGN_MODELS_FILE = path.join(REPO, "tools/fork/foreign-models.json");

// The models of one provider, each with the page and the advice source it is read from: the
// provider's, unless the model names its own ({id} is filled in).
export function readForeignModels(provider = "openai", file = FOREIGN_MODELS_FILE) {
  const p = JSON.parse(fs.readFileSync(file, "utf8"))[provider];
  if (!p) throw new Error(`${file} has no provider ${provider}`);
  const fill = (s, id) => s.replaceAll("{id}", id);
  return p.models.map((m) => {
    const advice = m.advice ?? p.advice;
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
// The lines of a markdown text with whether each is a heading: a "#" line inside a code fence
// is code, not a heading.
function headings(md) {
  let fence = null;
  return md.split("\n").map((line) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) fence = fence === null ? f[1][0] : fence === f[1][0] ? null : fence;
    const h = fence === null && !f ? /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line) : null;
    return { line, heading: h ? h[1] : null };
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
    const text = t.split("\n").filter((l) => !FURNITURE.test(l.trim())).join("\n").replace(/\n{3,}/g, "\n\n").trim();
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

export function foreignEntryProblems(entry, { claude = MODEL_DOCS } = {}) {
  const out = [];
  const families = new Set(claude.map((m) => m.family));
  const names = new Set(claude.map((m) => m.name.replace(/^Claude\s+/, "")));
  // "GPT-6.1 Sol" in the entry "GPT-6.1 Sol" (or "GPT-6.1" there, at a word's end); "GPT-6" isn't
  const own = (s) => entry.name === s || entry.name?.startsWith(`${s} `);
  const prose = (what, text) => {
    for (const [re, why] of PLAIN) if (re.test(text)) out.push(`${what} has ${why}`);
    for (const [, fam] of text.matchAll(FAMILY_WORDS)) if (!families.has(fam.toLowerCase())) out.push(`${what} names ${fam}, which isn't in the lineup`);
    for (const [, fam, ver] of text.matchAll(CLAUDE_NAMED)) if (!names.has(`${fam} ${ver}`)) out.push(`${what} names ${fam} ${ver}, which isn't in the lineup`);
    for (const [gpt] of text.matchAll(GPT_NAMED)) if (!own(gpt)) out.push(`${what} names ${gpt}, which isn't in the lineup`);
    for (const [id] of text.matchAll(GPT_IDS)) if (id !== entry.id) out.push(`${what} names ${id}, which isn't in the lineup`);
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
