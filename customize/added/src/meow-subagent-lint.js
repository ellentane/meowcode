// The subagent prompt check: a model-written Agent prompt that breaks the prompting guide is sent
// back to it before anything launches. Four rules (too short, no deliverable, pressure emphasis,
// written-out reasoning) are errors; a few habits that do nothing on current models are notes.
// Text the model only quotes (code fences, `backtick spans`, XML-tagged blocks such as
// <pasted_content>, and lines starting with ">") is not read by the last three rules; the length
// rule measures the whole prompt. Pure: no imports, no I/O.

const DASH = "\u2014";

// ---- what is not read ---------------------------------------------------------------------
// Everything quoted is replaced by a space, so the words around it don't run together.
export function stripExempt(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")                                  // fences; an unclosed one runs to the end
    .replace(/<([A-Za-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>/g, " ")        // <tag ...>...</tag ...>
    .replace(/`[^`\n]*`/g, " ")                                             // `spans`
    .replace(/^[ \t]*>.*$/gm, " ");                                         // > quoted lines
}

// ---- rule 1: too short --------------------------------------------------------------------
const MIN_CHARS = 200, MIN_CHARS_INHERITED = 40;

// ---- rule 2: no deliverable ---------------------------------------------------------------
const LONG_ENOUGH = 600;
const DELIVERABLE = /\b(?:report|return|list|find|finding|summar|verdict|answer|fix|implement|write|writing|written|wrote|change|output)\w*|\bdone when\b/i;
// A prompt in another language has result words this list can't see, so the rule only applies to
// text that is clearly English: no Czech/Slovak/other Latin-extended letter anywhere in it (a
// Czech instruction with pasted English text is not English), no word that is plainly Czech
// written without diacritics, 20 words or more, and common English function words making up at
// least a fifth of the words.
const ENGLISH = new Set(("the and of in that is for it with this are you your will from have not each which when " +
  "then should what how all any if be can into").split(" "));
const ENGLISH_SHARE = 0.2;
const CZECH = new Set(("prosim prepis napis udelej vrat zjisti projdi najdi tento tohoto tuto podle jako ktery " +
  "vsechny nebo jsou bude abys muzes").split(" "));
function looksEnglish(text) {
  if (/[\u00C0-\u024F]/.test(text)) return false;
  const all = text.match(/\S+/g) ?? [];
  if (all.length < 20) return false;
  const words = text.toLowerCase().match(/[a-z']+/g) ?? [];
  if (words.some((w) => CZECH.has(w))) return false;
  return words.filter((w) => ENGLISH.has(w)).length / all.length >= ENGLISH_SHARE;
}

// ---- rule 3: pressure emphasis ------------------------------------------------------------
const PRESSURE = /\b(?:CRITICAL|IMPORTANT|MUST|NEVER|ALWAYS|MANDATORY|REQUIRED|ABSOLUTELY|DO NOT)\b/g;
// All-caps words that are names, not shouting. Words of 4 letters or fewer, and words with "_" or
// a digit, are never counted; neither is a word directly followed by a file extension (CHANGELOG.md).
const ACRONYMS = new Set(("README FIXME FALSE TRUE NULL UNDEFINED ERROR WARNING DEBUG INFO FATAL TRACE " +
  "ENOENT EACCES EEXIST EPERM ENOTDIR EISDIR EBUSY ENOTEMPTY EMFILE " +
  "ECONNRESET ECONNREFUSED ETIMEDOUT EADDRINUSE HTTPS STDIN STDOUT STDERR ASCII POSIX SIGINT SIGTERM SIGKILL " +
  "SIGHUP LICENSE CHANGELOG GITHUB OAUTH REGEX LINUX MACOS UNIX").split(" "));
const SHOUTED_WORDS = 3;
// Names, headings and log levels are written in capitals without shouting, so only prose counts:
// a line that is entirely uppercase is a heading, and a run of caps words joined only by spaces,
// commas, slashes or and/or/a/nebo (SEIKO PROSPEX, CERTINA / JUNGHANS) is one word.
const JOINER = /^(?:[ ,\/]|\s(?:and|or|a|nebo)\s)+$/;
function shoutedWords(text) {
  text = text.split("\n").filter((l) => !(/[A-Z]/.test(l) && !/[a-z]/.test(l))).join("\n");
  const out = [];
  let prevEnd = -1, group = null;
  for (const m of text.matchAll(/[A-Za-z0-9_]+/g)) {
    const w = m[0];
    const caps = w.length >= 2 && /^[A-Z][A-Z0-9_]*$/.test(w);
    if (!caps && group && /^(?:and|or|a|nebo)$/.test(w)) continue;   // a joiner keeps the run going
    if (!caps) { group = null; prevEnd = -1; continue; }
    const joined = group && JOINER.test(text.slice(prevEnd, m.index));
    if (!joined) group = { counted: false };
    prevEnd = m.index + w.length;
    // a word of 4 letters or fewer, with "_" or a digit, a known name, or one followed by a file extension isn't shouting
    if (group.counted || w.length < 5 || !/^[A-Z]+$/.test(w) || ACRONYMS.has(w)) continue;
    if (/^\.[a-z][a-z0-9]{0,4}\b/.test(text.slice(prevEnd))) continue;
    group.counted = true;
    out.push(w);
  }
  return out;
}

// ---- rule 4: written-out reasoning --------------------------------------------------------
const REASONING = /show your reasoning|explain your (?:thought|thinking) process|write out your (?:reasoning|chain of thought)|chain of thought|think out loud|show your work/i;

// ---- notes --------------------------------------------------------------------------------
const NOTES = [
  [/think step by step/i, "current models already reason before they answer; the instruction adds nothing"],
  [/\bbe (?:very |extra |really )?thorough\b/i, "current models are thorough already; effort sets how deep the agent goes"],
  [/think less/i, "asking a model to think less does nothing; lower the effort instead"],
  [/\bbe brief\b/i, "lower the effort instead; the agent then starts working quickly"],
];
const SONNET_NOTE = [/minimi[sz]e (?:the number of )?tool calls/i, "Sonnet takes it literally and under-explores; say what to find instead"];

const clip = (s, n = 80) => { s = s.replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 3) + "..." : s; };

// -> { errors: { rule, quote, fix }[], notes: string[] }
export function lintSubagentPrompt({ prompt, inheritContext, model } = {}) {
  const whole = String(prompt ?? "");
  const text = stripExempt(whole);
  const errors = [], notes = [];

  const min = inheritContext ? MIN_CHARS_INHERITED : MIN_CHARS;
  if (whole.trim().length < min) {
    errors.push({
      rule: "short",
      quote: clip(whole, 60),
      fix: inheritContext
        ? `say what to do and what to report back; ${min} characters is the least that does that`
        : `the agent starts with no context, so say the goal, what you know, and what to report back (at least ${min} characters)`,
    });
  }

  if (text.length < LONG_ENOUGH && looksEnglish(text) && !DELIVERABLE.test(text)) {
    errors.push({
      rule: "deliverable",
      quote: clip(text),
      fix: "state what the agent should hand back (findings with file:line, a diff, a verdict with evidence, an answer) and when it is done",
    });
  }

  const pressure = [...new Set(text.match(PRESSURE) ?? [])];
  const shouted = shoutedWords(text);
  if (pressure.length || shouted.length >= SHOUTED_WORDS || text.includes("!!")) {
    errors.push({
      rule: "pressure",
      quote: pressure.length ? pressure.join(", ") : shouted.length >= SHOUTED_WORDS ? [...new Set(shouted)].join(", ") : "!!",
      fix: "drop the capitals and exclamation marks and give the reason for the rule instead; current models follow instructions closely, and pressure makes them over-apply",
    });
  }

  const reasoning = text.match(REASONING);
  if (reasoning) {
    errors.push({
      rule: "reasoning",
      quote: reasoning[0],
      fix: "ask for a short explanation of the result instead; written-out reasoning in the reply can be refused on Opus and Sonnet",
    });
  }

  for (const [re, why] of [...NOTES, ...(/sonnet/i.test(String(model ?? "")) ? [SONNET_NOTE] : [])]) {
    const m = text.match(re);
    if (m) notes.push(`"${m[0]}": ${why}`);
  }
  return { errors, notes };
}

// ---- the check the Agent tool calls ---------------------------------------------------------
// description -> the rules that failed the last time for it. A model that fails the same rule
// twice in a row for the same task gets through the second time, with the problem as a note.
const lastFailed = new Map();
// callId -> the verdict it got. The engine may validate the same tool call more than once (it
// re-validates rewritten input), and the Agent tool reads the notes again at launch; neither is
// the model's second attempt, so a call is judged once and answered the same every time.
const judged = new Map();
const JUDGED_MAX = 200;
export const resetPromptCheckGuard = () => { lastFailed.clear(); judged.clear(); };

const line = (e) => `${e.rule}: "${e.quote}" ${DASH} ${e.fix}`;

// mode: "on" | "warn" | "off" -> { ok, message?, notes, outcome, rules }. `outcome` is what the
// subagent log records for the call: "passed", "warned" (warn mode let errors through as notes),
// "repeat" (launched with a rule that failed on the last call too), "bounced" or "off"; `rules`
// are the error rules behind it (none for passed and off).
export function checkSubagentPrompt({ callId, ...args } = {}) {
  if (callId === undefined) return judge(args);
  if (!judged.has(callId)) {
    judged.set(callId, judge(args));
    if (judged.size > JUDGED_MAX) judged.delete(judged.keys().next().value);
  }
  return judged.get(callId);
}

function judge({ prompt, inheritContext, model, description, mode = "on" } = {}) {
  if (mode === "off") return { ok: true, notes: [], outcome: "off", rules: [] };
  const { errors, notes } = lintSubagentPrompt({ prompt, inheritContext, model });
  if (!errors.length) {
    if (typeof description === "string") lastFailed.delete(description);
    return { ok: true, notes, outcome: "passed", rules: [] };
  }
  if (mode === "warn") return { ok: true, notes: [...errors.map(line), ...notes], outcome: "warned", rules: errors.map((e) => e.rule) };

  const before = typeof description === "string" ? lastFailed.get(description) : undefined;
  const repeated = errors.filter((e) => before?.has(e.rule));
  const blocking = errors.filter((e) => !before?.has(e.rule));
  if (!blocking.length) {
    // the same problem a second time in a row: let it launch
    lastFailed.delete(description);
    return { ok: true, notes: [...repeated.map((e) => `${line(e)} (flagged on the last call too; launched anyway)`), ...notes], outcome: "repeat", rules: repeated.map((e) => e.rule) };
  }
  if (typeof description === "string") lastFailed.set(description, new Set(errors.map((e) => e.rule)));
  return {
    ok: false,
    message: "The subagent prompt was not launched. Rewrite it and call Agent again:\n" + blocking.map((e) => `- ${line(e)}`).join("\n"),
    notes,
    outcome: "bounced",
    rules: blocking.map((e) => e.rule),
  };
}
