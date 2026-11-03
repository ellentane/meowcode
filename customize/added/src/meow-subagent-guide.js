// Everything model-specific about launching a subagent, in one pure file (no imports) so a change
// of lineup edits only this: the model and effort a subagent may run at and the user's caps on
// them (clampSubagentChoice), the guide text spliced into the Agent tool description, the
// parameter one-liners, the model vendor's per-model paragraphs for the subagent's prompt, the
// guide for routing one's own effort, and the line the launch result carries. Patches import it
// by name.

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

export const MODEL_PARAM_TEXT = flow(`Choose by task, within the user's caps. haiku: lookups, reading, extraction, small
  specified edits. sonnet: multistep tool use and specified repo work. opus: judgment, hard
  coding, review, verification. fable: only when the user asks for it by name. Omit to use the
  agent type's default, else your own model. See Choosing a subagent.`);

export const EFFORT_PARAM_TEXT = flow(`Choose by task, up to xhigh (max is not available). low: lookups and short tool
  tasks. medium: most agentic work. high: work that must be right. xhigh: the hardest work,
  where the cost is clearly worth it. See Choosing a subagent.`);

// SendMessage's `effort` parameter (spec §6).
export const SEND_EFFORT_PARAM_TEXT = "Change the recipient's effort from its next turn. Local subagents and teammates you started only.";

// The section spliced into the Agent tool description (spec Appendix A, as written there; the
// source keeps the spec's line breaks so it can be compared with it, unwrap joins them).
// Scores are Artificial Analysis Intelligence Index / Terminal-Bench 4.0 / AutomationBench-AA and
// cost per index task, as of October 2026.
export const GUIDE_TEXT = unwrap(`### Choosing a subagent: context, model, effort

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
  paragraphs, or the agent must know what was already tried.

**Models.** Prices are input / output per million tokens. Scores by effort are Artificial
Analysis Intelligence Index / Terminal-Bench 4.0 / AutomationBench-AA, with cost per task.
Omitting \`model\` uses the agent type's default, else your own model.

- **haiku: Claude Haiku 5.5 ($0.10 / $0.50).** Built for subagent work. low 29 / 12.6 / 22.9
  ($0.02), medium 34 / 15.2 / 28.6 ($0.05), high 38 / 21.7 / 33.7 ($0.08), xhigh 41 / 29.3 /
  36.0 ($0.12). *Use for:* code search and inventories, reading and summarizing files,
  extraction, classification, short knowledge questions, small fully specified edits. For
  reasoning without many tool steps, Haiku at high or xhigh matches Sonnet at low or medium for
  about a quarter of the price: raise Haiku's effort before switching to Sonnet. *Not for:*
  long multistep tool use (its agentic score levels off near 36, below Sonnet at low) or
  judgment calls. *Failure modes:* at low it stops early, skips a search or skips a check; low
  to medium roughly halves early stopping and more than doubles output. Asking it to answer
  directly doesn't stop it thinking. *Effort:* low for one-shot lookups, medium for multistep
  or coding, high for strict instruction following, xhigh for its hardest reasoning.
- **sonnet: Claude Sonnet 5.5 ($2 / $10).** The everyday agent for tool-heavy work. low 36 /
  20.7 / 49.4 ($0.35), medium 41 / 29.8 / 54.9 ($0.48), high 47 / 43.9 / 59.4 ($0.88), xhigh 52
  / 57.1 / 65.5 ($2.01). *Use for:* multistep tool use and specified repository work:
  implementing a planned change, test-and-fix loops, migrations, reviews against stated
  criteria. Sonnet medium is the cheapest strong agent and beats Opus low on agentic work for
  less; Sonnet xhigh has the best agentic score of any option at about 40% less than Opus
  xhigh. *Not for:* hard reasoning or coding on loosely specified tasks: Opus high scores higher
  than Sonnet xhigh and costs less, and Opus medium beats Sonnet high by 8.6 points on
  Terminal-Bench. *Failure modes:* at low or medium it may stop to check in, and at low skip
  verification; from high up it adds unrequested tests, docs and review rounds; it takes
  "minimize tool calls" literally and under-explores; asking it to think less does nothing.
  *Effort:* medium for specified agentic work, high for longer or harder tasks, low for search
  and extraction loops, xhigh only for long tool-heavy autonomous runs.
- **opus: Claude Opus 5.5 ($4 / $20).** The model for judgment and hard coding. low 42 / 31.3
  / 52.9 ($0.55), medium 51 / 52.5 / 61.2 ($1.34), high 54 / 56.6 / 63.2 ($1.82), xhigh 56 /
  59.6 / 65.0 ($3.46). *Use for:* architecture, debugging with no lead, ambiguous or loosely
  specified tasks, research synthesis, code review where catching real bugs matters,
  independent verification, long autonomous coding. Its default medium matches the previous
  Opus at high; high is the best value for important work; xhigh adds about 2 points for about
  1.9× the cost. *Not for:* bulk reading or mechanical edits, which Haiku or Sonnet do for a
  fraction. *Failure modes:* it thinks more per turn than earlier Opus at the same setting, so
  lower effort rather than writing "be brief"; it starts working quickly, so on loosely
  specified tasks tell it to look through the relevant code first. *Effort:* medium by
  default, low for routine coding, high for work that must be right, xhigh only when the cost
  is clearly worth it.
- **fable: Claude Fable 5.1 ($10 / $50).** Only when the user asks for Fable by name. Opus
  scores higher at every effort for less: Opus medium beats Fable low, Opus high beats Fable
  xhigh at 30% of the cost.

**Effort.** Effort sets how deeply the agent thinks, how many tool calls it makes and how much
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
the agent starts.`);

// The guide's model and effort sections on their own, for the Workflow script reference (patch
// 60): scripts choose a model and effort per agent, for example a Haiku sweep and an Opus verifier.
export const MODEL_EFFORT_GUIDE_TEXT = GUIDE_TEXT.slice(GUIDE_TEXT.indexOf("**Models.**"), GUIDE_TEXT.indexOf("**Writing the prompt.**")).trim();

// The guide's effort material for choosing one's own effort (the Route tool's description): new
// text, not a quote, so it states the routing rules and keeps the per-model effort lines.
export const ROUTE_GUIDE_TEXT = `### Choosing your own effort

Effort sets how deeply you think, how many tool calls you make and how much you write. Each turn that starts with the user's message tells you the level it runs at. Choose from the task in front of you at the start of a turn, and again when the work changes partway, for example a hard debugging step followed by cleanup. Don't route for every tool call. Routing to the level already in force changes nothing. The level holds until the user's next message, which returns you to their setting. Give \`reason\` as one short sentence.

Most of the gain is in routing down: a lookup, a mechanical edit, a status check or a short answer rarely needs more than low or medium, even when the user's setting is high. Knowledge work levels off around medium; coding keeps improving with effort at a steeply rising cost. When a piece comes back weak, go up one level for that piece. Levels go up to \`xhigh\`.

By the model you run on:
- Haiku: low for one-shot lookups, medium for multistep or coding, high for strict instruction following, xhigh for its hardest reasoning.
- Sonnet: medium for specified agentic work, high for longer or harder tasks, low for search and extraction loops, xhigh only for long tool-heavy autonomous runs.
- Opus: medium by default, low for routine coding, high for work that must be right, xhigh only when the cost is clearly worth it.`;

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
