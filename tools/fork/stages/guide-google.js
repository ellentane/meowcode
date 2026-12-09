// guide-google: the Google side of the subagent guide. A Gemini model's facts come from its page on
// aistudio.google.com (parseGooglePage), its advice is condensed by a model from the sections of
// Google's thinking page that foreign-models.json names (googleAdvicePrompt), and the result is held
// to the same limits as the Claude entries (googleEntryProblems). The generation itself is
// guide-openai.js's, given GOOGLE_SOURCE.
import { refreshForeignFacts, foreignEntryProblems } from "./guide-openai.js";
import { LIMITS } from "./guide.js";
import { MODEL_DOCS } from "../../../customize/added/src/meow-subagent-models.js";

// the docs site's template tags: {% badge ... /%}, {% icon ... /%}, {% id="x" %}
const TAGS = /\{%[\s\S]*?%\}/g;
const LEVELS = ["low", "medium", "high", "xhigh"];
const number = (s) => (s == null ? null : Number(s.replaceAll(",", "")));

// The page's lead paragraph as a short description, in the page's own words: the "Name (`id`) " opening
// and its verb left off ("brings ...", "is our ..."), the first sentence only, its ", featuring ..." tail
// and then trailing clauses cut at a comma until it fits the guide's limit. When the cut drops the
// list's ", and X" (or ", or X"), the list that is kept ends "A and B" instead of "A, B" (if that still
// fits). The description never ends on a conjunction, a preposition or an article. null when nothing is
// left or no comma allows it to fit.
const DANGLING = /[\s,;:]+(?:and|or|but|with|for|to|of|in|on|at|by|from|across|as|than|the|a|an)$/i;
function describe(paragraph, name, id) {
  let t = paragraph.replace(`${name} (\`${id}\`)`, "").replace(/\s+/g, " ").trim();
  t = t.replace(/^(?:is|brings|offers|delivers|provides)\s+/, "");
  t = /^(.*?[a-z0-9)])\.(?:\s|$)/.exec(t)?.[1] ?? t.replace(/\.$/, "");
  t = t.replace(/,\s+featuring\b.*$/, "");
  let dropped = "";
  while (t.length > LIMITS.descriptionChars) {
    const cut = t.lastIndexOf(", ", LIMITS.descriptionChars);
    if (cut <= 0) return null;
    dropped = t.slice(cut);
    t = t.slice(0, cut);
  }
  const conj = /^,\s+(and|or)\s/.exec(dropped)?.[1];
  const last = t.lastIndexOf(", ");
  if (conj && last > 0) {
    const joined = `${t.slice(0, last)} ${conj} ${t.slice(last + 2)}`;
    if (joined.length <= LIMITS.descriptionChars) t = joined;
  }
  while (DANGLING.test(t)) t = t.replace(DANGLING, "");
  return t ? t[0].toUpperCase() + t.slice(1) : null;
}

// What a Gemini model's page says about it, as written there (null when it isn't a model page: no
// title or no "Model code"); a line the page lacks gives null (no levels, no modalities):
//   name         the H1; description the lead paragraph, shortened by describe
//   context      "Context window (unified input and output token limit) 1,048,576": one window, so
//                maxInput is null; maxOutput is the first figure ("65,536 (default synchronous) / up to ...")
//   modalities   "**Inputs** Text, Image, ..., and [Documents](...) (PDF, ...)", as lower-case words
//   effort       the Thinking badge "Supported (low, medium, high)", kept to low, medium, high, xhigh;
//                the page states no default, so defaultEffort is null
export function parseGooglePage(md) {
  // the levels sit in a tag's label, so they are read before the tags are stripped
  const badge = /\[\*\*Thinking\*\*\]\([^)]*\)\s*\{%\s*badge\b[^%]*?label=Supported\s*\(([^)]*)\)/.exec(md)?.[1];
  const text = md.replace(TAGS, "");
  const name = /^# (.+?)\s*$/m.exec(text)?.[1] ?? null;
  const id = /Model code\s*\n+\s*\*\s*`([^`]+)`/.exec(text)?.[1] ?? null;
  if (!name || !id) return null;
  const lead = text.slice(text.search(/^# .+$/m)).split("\n").slice(1).join("\n").split(/\n\s*\n/).map((p) => p.trim())
    .find((p) => p.startsWith(`${name} (\`${id}\`)`));
  const inputs = /\*\*Inputs\*\*\s*(.+?)\s*$/m.exec(text)?.[1];
  const kinds = inputs?.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\([^)]*\)/g, "").replace(/\band\b/g, ",");
  return {
    id, name,
    description: lead ? describe(lead, name, id) : null,
    contextWindow: number(/\*\*Context window[^*]*\*\*\s*([\d,]+)/.exec(text)?.[1]),
    maxInput: null,
    maxOutput: number(/\*\*Max output\*\*\s*([\d,]+)/.exec(text)?.[1]),
    effortLevels: badge ? badge.split(",").map((s) => s.trim()).filter((l) => LEVELS.includes(l)) : [],
    defaultEffort: null,
    modalities: kinds ? kinds.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : [],
    knowledgeCutoff: null,
  };
}

// ---- the advice --------------------------------------------------------------------------
// Google's thinking page condensed for one Gemini model; the wording of the four fields is the same
// as the GPT prompt's (see openaiAdvicePrompt). The lineup is the Claude families plus this model as
// gemini, and no other Gemini model.
export function googleAdvicePrompt(model, { claude = MODEL_DOCS, source } = {}) {
  const roster = [
    ...claude.map((m) => `- ${m.family}: ${m.name} (${m.id}). ${m.description ? `${m.description}. ` : ""}Price per million tokens, input / output: ${m.price}.`),
    `- gemini: ${model.name} (${model.id}).${model.description ? ` ${model.description}` : ""}`,
  ].join("\n");
  const levels = model.effortLevels?.length ? ` Its thinking levels are ${model.effortLevels.join(", ")}.` : "";
  return `You condense Google's documentation on Gemini thinking levels for one Gemini model into short notes for a coding agent. The agent launches subagents and picks each one's model, by family (${claude.map((m) => m.family).join(", ")} or gemini), and its effort level (low, medium, high or xhigh; max is not available to subagents). Your notes go into the agent's tool description, under the model's name and one-line description, which it already sees.

The lineup of models the agent can pick from:

${roster}

The model to write about: ${model.name} (gemini).${levels} The documentation covers several Gemini models; use only what applies to this one, and name no other Gemini model. Where the documentation compares models, say what this one is for and not for in terms of the lineup above.

The sections of the documentation:

<guide>
${source}
</guide>

Return JSON with four fields. Each is one or two plain sentences, at most 40 words, and says only what the documentation or the lineup above supports:
- useFor: the kinds of subagent work to give this model.
- notFor: work to give another model of the lineup instead, naming which (a Claude family: ${claude.map((m) => m.family).join(", ")}).
- failureModes: what tends to go wrong with this model as a subagent, and what the launching agent can do about it: a line to put in the brief, or an effort to pick.
- effort: which effort level suits which kind of task, from low to xhigh.

Write for the agent choosing a subagent, not for someone calling the API. That agent controls only the model, the effort and what the brief says, so leave out API parameters, max_output_tokens, thought signatures, thought summaries, streaming, tools to add and system prompt edits. The harness already gives subagents today's date, and the agent is already told not to ask for written-out reasoning: don't repeat either. Give no figures the source doesn't. Start each field in lower case, as a continuation of its label (the label is printed before it, like "Use for:"), for example "code search and inventories, reading and summarizing files, ..." or "low for one-shot lookups, medium for ...". No hype or filler ("significant", "robust", "seamless", "powerful", "various"), no exclamation marks, no dashes used as punctuation.`;
}

// ---- what may be written -------------------------------------------------------------------
// foreignEntryProblems' checks (guide-openai.js) for a Gemini entry: the entry's own name or id is
// allowed, any other Gemini name or id is a problem.
const GEMINI_NAMED = /\bGemini\s+\d+(?:\.\d+)?(?:\s+[A-Z][a-z]+)?/g;
const GEMINI_IDS = /\bgemini-\d(?:[\w.-]*\w)?/g;
const GEMINI_NAMES = [
  [GEMINI_NAMED, (m, entry) => entry.name === m || entry.name?.startsWith(`${m} `)],   // "Gemini 4" in "Gemini 4 Neon"
  [GEMINI_IDS, (m, entry) => m === entry.id],
];
export const googleEntryProblems = (entry, { claude = MODEL_DOCS } = {}) => foreignEntryProblems(entry, { claude, vendor: GEMINI_NAMES });

// ---- the source ----------------------------------------------------------------------------
export const GOOGLE_SOURCE = { provider: "google", parse: parseGooglePage, prompt: googleAdvicePrompt, problems: googleEntryProblems, subject: "gemini" };

export const refreshGoogleFacts = (opts = {}) => refreshForeignFacts({ ...opts, source: GOOGLE_SOURCE });
