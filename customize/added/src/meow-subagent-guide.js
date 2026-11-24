// Everything model-specific about launching a subagent, in one file so a change of lineup
// edits only this and its two data modules: the model and effort a subagent may run at and the
// user's caps on them (clampSubagentChoice), the guide text spliced into the Agent tool
// description, the parameter one-liners, the model vendor's per-model paragraphs for the
// subagent's prompt, and the line the launch result carries. Patches import it by name.
//
// The guide's per-model entries come from meow-subagent-models.js, generated from the model
// vendor's docs by `bun fork guide` (keyed by model id), and meow-subagent-measured.js, our own
// scores and comparisons, kept by hand and tagged with the model ids they were measured on.
import { MODEL_DOCS } from "./meow-subagent-models.js";
import { MEASURED, SCORES_NOTE } from "./meow-subagent-measured.js";

export const EFFORTS = ["low", "medium", "high", "xhigh"];
// ordered: a cap lowers a model to the cap's model, so the order is the ranking
export const MODELS = ["haiku", "sonnet", "opus", "fable"];

// the family of an alias, a full id or a provider id (anthropic.claude-sonnet-5-5,
// claude-opus-5-5[1m], ...), or null for a model that isn't one of ours
export function modelFamily(model) {
  if (typeof model !== "string") return null;
  const m = model.toLowerCase();
  return MODELS.find((f) => m.includes(f)) ?? null;
}

// upstream's spellings of a level (EFFORT_LEVEL_ALIASES and its extra ones)
const ALIASES = { med: "medium", ultracode: "xhigh" };
const level = (effort) => {
  if (typeof effort !== "string") return effort;
  const l = effort.trim().toLowerCase();
  return ALIASES[l] ?? l;
};
// upstream reads an integer effort (or its string) as a number, and its normalizer
// (normalizeEffortLevel) turns any number into high: there are no thresholds to place one by
const isInteger = (effort) => Number.isInteger(effort) || (typeof effort === "string" && /^\s*-?\d+\s*$/.test(effort));

// Whether a value can be given as an effort (a Workflow script's `effort` option): one of EFFORTS,
// or `max`, which the clamp turns into `xhigh`, after `normalize` (upstream's parseEffortSetting:
// lower case, its aliases such as `med`; a number or a padded value does not come out a level).
// Only strings: a number is not one of the levels.
export function isEffortChoice(effort, normalize = (v) => v.toLowerCase()) {
  if (typeof effort !== "string") return false;
  const lvl = normalize(effort);
  return typeof lvl === "string" && (EFFORTS.includes(lvl) || lvl === "max");
}

// Applies `max` -> `xhigh` and the user's caps ({maxModel, maxEffort}, either may be unset) to a
// subagent's resolved choice. Values come back in the form they came in, except a capped model,
// which becomes the cap's alias. Never throws: an effort outside the levels goes to the nearest
// one (an integer to high, as upstream reads it; anything else to medium) before the caps; a
// model it can't place is left as it is; the notes (for the launch line) say what happened.
export function clampSubagentChoice({ model, effort } = {}, { maxModel, maxEffort } = {}) {
  const notes = [];
  let outModel = model;
  const family = modelFamily(model);
  const capFamily = modelFamily(maxModel);
  if (capFamily && typeof model === "string") {
    if (!family) notes.push("unknown model, not capped");
    else if (MODELS.indexOf(family) > MODELS.indexOf(capFamily)) {
      notes.push(`capped from ${family}`);
      outModel = capFamily;
    }
  }
  let outEffort = effort;
  const known = effort === undefined || effort === null || effort === "" || level(effort) === "max" || EFFORTS.includes(level(effort));
  if (!known) {
    outEffort = isInteger(effort) ? "high" : "medium";
    notes.push(`effort ${typeof effort === "string" ? effort.trim() : String(effort)} not recognised, using ${outEffort}`);
  }
  if (level(outEffort) === "max") {
    outEffort = "xhigh";
    notes.push("max is not available");
  }
  const capLevel = level(maxEffort);
  const at = EFFORTS.indexOf(level(outEffort));
  if (EFFORTS.includes(capLevel) && at > EFFORTS.indexOf(capLevel)) {
    notes.push(`effort capped from ${level(outEffort)}`);
    outEffort = capLevel;
  }
  return { model: outModel, effort: outEffort, notes };
}

// The vendor's recommended text, kept as written; a template literal only so the source can wrap
const flow = (s) => s.replace(/\s*\n\s*/g, " ");
// the same for text with paragraphs and list items: lines join within one, blank lines and
// "- " items start a new one
const unwrap = (s) =>
  s
    .split("\n")
    .reduce((out, line) => {
      if (line === "" || line.startsWith("- ") || out.at(-1) === undefined || out.at(-1) === "") out.push(line);
      else out[out.length - 1] += ` ${line.trim()}`;
      return out;
    }, [])
    .join("\n");
const KEEP_WORKING_HAIKU = flow(`Keep working until everything the user asked for is done, and only stop
  to ask when you can't go on without the user or before a risky step. When the work the user
  asked for is done and checked, stop and report. Don't add new features, docs, or refactors that
  weren't asked for. If you think one would help, mention it at the end instead of doing it.`);
const KEEP_WORKING_SONNET = flow(`Keep working until everything the user asked for is done, and only
  stop to ask when you can't go on without the user or before a risky step. When the work the
  user asked for is done and checked, stop and report. Don't add features, tests, files, docs or
  refactors that weren't asked for. If you think one would help, mention it at the end instead of
  doing it.`);
const VERIFICATION = flow(`When you change code that can be run, built, or type-checked, run a real check
  that exercises the change before reporting it done: the project's tests, type-checker, or
  build, or the changed command itself. A syntax-only check, or a check command that failed to
  start, does not count; if all that is missing is the project's declared dependencies, install
  them with its own package manager and lockfile (e.g. npm install, pip install -r
  requirements.txt), never via sudo or the system package manager, unless told not to. Only if
  no real check can run here, say which one you did not run and why instead of reporting the
  change as done.`);
const NO_EXTRA_REVIEW = flow(`When the work the user asked for is done and its checks pass, stop
  and report. Don't start extra rounds of review or hardening on your own, and don't launch
  reviewer sub-agents unless the user asked for a review. If you think a deeper review is worth
  doing, say so at the end.`);

const EDIT_TOOLS = ["Edit", "Write", "NotebookEdit"];
const WEB_TOOLS = ["WebSearch", "WebFetch"];

// The paragraphs a subagent's prompt gets for its (already clamped) model and effort, in order:
// keep working, verification, no extra review rounds, the date. `toolNames` is the subagent's
// tool pool; `today` is YYYY-MM-DD, rendered once at launch.
export function paragraphsFor({ model, effort, toolNames = [], today } = {}) {
  const family = modelFamily(model);
  const lvl = level(effort);
  const canEdit = EDIT_TOOLS.some((t) => toolNames.includes(t));
  const easy = lvl === "low" || lvl === "medium";
  const out = [];
  if (family === "haiku" && lvl === "low") out.push(KEEP_WORKING_HAIKU);
  if (family === "sonnet" && easy && canEdit) out.push(KEEP_WORKING_SONNET);
  if ((family === "haiku" || family === "sonnet") && easy && canEdit) out.push(VERIFICATION);
  if (family === "sonnet" && lvl === "xhigh") out.push(NO_EXTRA_REVIEW);
  if (WEB_TOOLS.some((t) => toolNames.includes(t))) out.push(`The current date is ${today}.`);
  return out;
}

// What a launch records (in the agent's sidecar) so that a resume can give the agent the same
// paragraphs again: a changed system prompt would cost the resumed agent its cache and, with
// preserved thinking, its earlier thinking. Only the tool names that decide a paragraph are kept,
// and the date is the launch's, not the resume's.
export function launchRecord({ model, effort, toolNames = [], today } = {}) {
  return {
    model,
    effort,
    toolNames: toolNames.filter((t) => EDIT_TOOLS.includes(t) || WEB_TOOLS.includes(t)),
    today,
  };
}

// The paragraphs a launch record gives (none for a missing or unreadable record).
export function resumeParagraphs(record) {
  if (!record || typeof record !== "object") return [];
  const { model, effort, toolNames, today } = record;
  return paragraphsFor({ model, effort, toolNames: Array.isArray(toolNames) ? toolNames : [], today });
}

// The paragraphs go to the subagent's system prompt (a string, or the array of sections the
// background launch builds) after everything else, as one block. None means no change at all.
export function promptWithParagraphs(prompt, paragraphs) {
  if (!paragraphs || paragraphs.length === 0) return prompt;
  const block = paragraphs.join("\n\n");
  if (Array.isArray(prompt)) return [...prompt, block];
  return typeof prompt === "string" && prompt !== "" ? `${prompt}\n\n${block}` : block;
}

// A fork keeps its parent's system prompt (the prompt cache), so its paragraphs go in front of
// the directive instead.
export function directiveWithParagraphs(directive, paragraphs) {
  if (!paragraphs || paragraphs.length === 0) return directive;
  return `${paragraphs.join("\n\n")}\n\n${directive}`;
}

export const EFFORT_PARAM_TEXT = flow(`Choose by task, up to xhigh (max is not available). low: lookups and short tool
  tasks. medium: most agentic work. high: work that must be right. xhigh: the hardest work,
  where the cost is clearly worth it. See Choosing a subagent.`);

// SendMessage's `effort` parameter (spec §6).
export const SEND_EFFORT_PARAM_TEXT = "Change the recipient's effort from its next turn. Local subagents and teammates you started only.";

// The Models section: one entry per family, from the generated docs entries (name, price,
// description, advice condensed from the model's prompting guide) and the hand-kept ones that
// still apply (scores, comparisons). `docs` and `measured` default to the two modules; tests
// pass their own.
const ADVICE = [["useFor", "Use for"], ["notFor", "Not for"], ["failureModes", "Failure modes"], ["effort", "Effort"]];
const sentence = (s) => { const t = String(s).trim(); return /[.!?:]$/.test(t) ? t : `${t}.`; };
const inOrder = (docs) => MODELS.map((f) => docs.find((d) => d.family === f)).filter(Boolean);

// the hand-kept entries that apply: every model id they name is the current one of its family
export function currentMeasured(docs = MODEL_DOCS, measured = MEASURED) {
  const current = new Set(docs.map((d) => d.id));
  return measured.filter((m) => Array.isArray(m.ids) && m.ids.length > 0 && m.ids.every((id) => current.has(id)));
}

// one model's entry; a model without advice (no prompting guide) gets its facts and whatever
// hand-kept entries apply
export function modelEntry(doc, kept = []) {
  const mine = (slot) => kept.filter((m) => m.family === doc.family && m.slot === slot).map((m) => sentence(m.text));
  const parts = [`- **${doc.family}: ${doc.name}${doc.price ? ` (${doc.price})` : ""}.**`];
  if (doc.description) parts.push(sentence(doc.description));
  parts.push(...mine("lead"), ...mine("scores"));
  for (const [slot, label] of ADVICE) {
    // a hand-kept entry with mode "replace" stands in for the generated text of its slot
    const replaced = kept.some((m) => m.family === doc.family && m.slot === slot && m.mode === "replace");
    const text = [...(doc.advice?.[slot] && !replaced ? [sentence(doc.advice[slot])] : []), ...mine(slot)];
    if (text.length) parts.push(`*${label}:* ${text.join(" ")}`);
  }
  return parts.join(" ");
}

export function modelsSection(docs = MODEL_DOCS, measured = MEASURED) {
  const kept = currentMeasured(docs, measured);
  const intro = [
    "**Models.** Prices are input / output per million tokens.",
    ...(kept.some((m) => m.slot === "scores") ? [SCORES_NOTE] : []),
    "Omitting `model` uses the agent type's default, else your own model.",
  ].join(" ");
  return [intro, "", ...inOrder(docs).map((d) => modelEntry(d, kept))].join("\n");
}

// the `model` parameter's one-liner: each family's hand-kept clause, else its docs description
const lowerFirst = (s) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
export function modelParamText(docs = MODEL_DOCS, measured = MEASURED) {
  const kept = currentMeasured(docs, measured);
  // a description reads on from "fable: " in lower case; a name stays as it is written
  const clause = (d) => kept.find((m) => m.family === d.family && m.slot === "param")?.text ?? (d.description ? lowerFirst(d.description) : d.name);
  const families = inOrder(docs).map((d) => `${d.family}: ${clause(d).replace(/\.$/, "")}.`);
  return ["Choose by task, within the user's caps.", ...families, "Omit to use the agent type's default, else your own model. See Choosing a subagent."].join(" ");
}

export const MODEL_PARAM_TEXT = modelParamText();

// The section spliced into the Agent tool description (spec Appendix A, as written there; the
// source keeps the spec's line breaks so it can be compared with it, unwrap joins them). The
// Models section is put together from the generated and hand-kept entries above.
const GUIDE_HEAD = `### Choosing a subagent: context, model, effort

You choose each subagent's context, model and effort. When the user, CLAUDE.md or a skill
names a model or effort, use that. The user's caps may lower your choice; the launch result
says what ran. Effort goes up to \`xhigh\`; \`max\` is not available.

**When to delegate.** Use subagents when work can run in parallel, needs isolated context
(reading a lot to return a little), is an independent workstream that doesn't share state with
yours, or needs an independent check. For simple tasks, sequential steps that depend on each
other, single-file edits, or work you can finish in a few tool calls, do it yourself. A
subagent starts with no prompt cache of its own and pays for everything it reads.

**Context (\`inherit_context\`).**
- *false* (default): the agent sees only your prompt. Use it when the task can be stated
  completely, and for verifiers and reviewers, whose value is that they haven't seen your
  reasoning.
- *true*: the agent starts with this conversation. A general-purpose agent on your own model is
  a true fork: same messages and tools, cache reused, cheap. Any other type or model gets a
  condensed briefing in which earlier file contents and command output are shortened, so name
  anything it must reread. Use it when restating the context would take more than a few
  paragraphs, or the agent must know what was already tried.`;

const GUIDE_TAIL = `**Effort.** Effort sets how deeply the agent thinks, how many tool calls it makes and how much
it writes. Knowledge work levels off around medium; coding keeps improving with effort at a
steeply rising cost. Judge cost per completed task: a cheap agent that must be re-run isn't
cheap. When a piece comes back weak, re-run that piece one level higher rather than starting
everything high; in Meow's measurements that matched running everything high at a little
over half the cost.

**Writing the prompt.** Write it as a brief for a capable colleague with none of your context:
if they would be confused, so will the agent.
- *The goal and why:* what the result is for, so the agent can make sensible trade-offs.
  Reasons beat rules: "the output is parsed by a script, so return only the JSON" works better
  than "ONLY JSON".
- *What you know:* relevant files, findings, what you ruled out, constraints with their
  reasons.
- *What done looks like:* the deliverable, its form (findings with file:line, a diff, a verdict
  with evidence) and its scope, including what not to touch.
- *How to check:* for code changes, a real check that runs the change. The harness adds
  Meow's verification and keep-working paragraphs where a model and effort need them, so
  don't repeat them.

Leave out step-by-step scripts unless the order really matters (state outcomes and
constraints; the agent's own plan is usually better); "CRITICAL", "you MUST" and all-caps
emphasis (current models follow instructions closely, and pressure makes them over-apply a rule
or hedge); "be thorough", "think step by step" and "think less" (current models already do the
first two, and effort controls depth); and requests to write out reasoning in the reply (on
Opus and Sonnet these trigger reasoning-extraction refusals; ask for a short explanation of the
result instead).

A prompt that is too short for an agent with no context, has no stated goal or deliverable,
uses pressure emphasis, or asks for written-out reasoning is returned to you to rewrite before
the agent starts.`;

export const GUIDE_TEXT = [unwrap(GUIDE_HEAD), modelsSection(), unwrap(GUIDE_TAIL)].join("\n\n");

// The guide's model and effort sections on their own, for the Workflow script reference (patch
// 60): scripts choose a model and effort per agent, for example a Haiku sweep and an Opus verifier.
export const MODEL_EFFORT_GUIDE_TEXT = GUIDE_TEXT.slice(GUIDE_TEXT.indexOf("**Models.**"), GUIDE_TEXT.indexOf("**Writing the prompt.**")).trim();

// "38k tokens": the briefing's size, to the nearest thousand (never shown as 0k)
const kTokens = (n) => `${Math.max(1, Math.round(n / 1000))}k tokens`;
// the clamp's notes, by what they are about
const isModelNote = (n) => n.startsWith("capped from ") || n === "unknown model, not capped";
const isEffortNote = (n) => n === "max is not available" || n.startsWith("effort ");

// The line the Agent tool's result carries, for example
// `model: sonnet (capped from opus) · effort: medium · context: briefing (38k tokens)`.
// Model notes sit after the model, effort notes after the effort; any other note (the prompt
// check's) goes in a segment of its own at the end, so it doesn't read as a note on the model.
// The token count shows for a briefing only. `context` is "fresh", "fork" or "briefing".
export function launchLine({ model, effort, context, briefingTokens, notes = [] } = {}) {
  const withNotes = (text, mine) => (mine.length ? `${text} (${mine.join(", ")})` : text);
  const modelNotes = notes.filter(isModelNote);
  const effortNotes = notes.filter((n) => !isModelNote(n) && isEffortNote(n));
  const otherNotes = notes.filter((n) => !isModelNote(n) && !isEffortNote(n));
  const ctx = context === "briefing" && briefingTokens != null ? `briefing (${kTokens(briefingTokens)})` : context;
  return [
    withNotes(`model: ${model ?? "inherited"}`, modelNotes),
    withNotes(`effort: ${effort ?? "default"}`, effortNotes),
    `context: ${ctx}`,
    ...(otherNotes.length ? [`notes: ${otherNotes.join("; ")}`] : []),
  ].join(" · ");
}
