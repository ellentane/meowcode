// The conversation briefing: the parent conversation condensed into one block of text for a
// subagent that inherits context but can't be a true fork (a different model, so no shared cache).
// User and assistant text stay whole; thinking is dropped; a tool call is one line; a tool result
// keeps its head and tail; images and attachments are named, not embedded. What the harness put in
// the conversation for the model and not the human (system and progress messages, reminders,
// hook output, meta user messages such as skill bodies) is left out without a marker: a session
// holds hundreds of them. Over budget, the first turn and the latest turns stay and the middle
// becomes one marker. Also here: which of the three contexts a launch gets (fresh, a true fork,
// or this briefing). Pure: no I/O.
// ASCII only, because it is patched into a bundled module: the arrow and ellipsis are escapes.
import { modelFamily } from "./meow-subagent-guide.js";

const ARROW = "\u2192";
const ELLIPSIS = "\u2026";
const HEADER =
  "A condensed briefing of the conversation that launched you. Tool output in it is shortened; reread anything you need exactly.";
const LEFT_OUT = "[message left out]";
const KEEP = 1000;         // characters kept at each end of a tool result
const INPUT_MAX = 80;      // characters of a tool call's first string input
const DEFAULT_BUDGET = 40000;
// A teammate's spawn prompt is its first message, but upstream also stores it (the task, the
// teammate's config, its mailbox file), so a teammate's briefing is held to much less.
export const TEAMMATE_BRIEFING_TOKENS = 8000;

const estimateTokens = (chars) => Math.ceil(chars / 4);

function cut(text, max) {
  return text.length > max ? text.slice(0, max) + ELLIPSIS : text;
}

function cutResult(text) {
  if (text.length <= 2 * KEEP) return text;
  const n = text.length - 2 * KEEP;
  return `${text.slice(0, KEEP)}\n[${ELLIPSIS} ${n} characters cut ${ELLIPSIS}]\n${text.slice(-KEEP)}`;
}

// A non-text block as the one line it becomes, or null when it is not an image/attachment.
function mediaLine(block) {
  if (block.type === "image") return "[image]";
  if (block.type === "document" || block.type === "attachment") {
    const name = block.name ?? block.title ?? block.source?.name ?? block.source?.title;
    return typeof name === "string" && name ? `[attachment: ${name}]` : "[attachment]";
  }
  return null;
}

// the attachments (top-level attachment messages) that carry a file or document the human gave;
// every other kind is a reminder, hook output or similar, written for the model
const FILE_ATTACHMENTS = new Set(["file", "already_read_file", "compact_file_reference", "pdf_reference", "directory",
  "at_mention_reference", "selected_lines_in_ide", "selected_lines_in_diff"]);

function attachmentLine(attachment) {
  if (!attachment || typeof attachment !== "object") return null;
  if (attachment.type === "image") return "[image]";
  if (!FILE_ATTACHMENTS.has(attachment.type)) return null;
  const mentions = Array.isArray(attachment.mentions) ? attachment.mentions.filter((m) => typeof m === "string").join(", ") : undefined;
  const name = [attachment.displayPath, attachment.filename, attachment.path, mentions, attachment.name, attachment.title].find((v) => typeof v === "string" && v);
  return `[attachment: ${name ?? attachment.type}]`;
}

// one line: a multi-line command or script is folded onto it
function toolCallLine(block) {
  const input = block.input && typeof block.input === "object" ? block.input : {};
  const first = Object.values(input).find((v) => typeof v === "string");
  const name = typeof block.name === "string" ? block.name : "tool";
  return first === undefined ? `${ARROW} ${name}` : `${ARROW} ${name} ${cut(first.replace(/\s+/g, " ").trim(), INPUT_MAX)}`;
}

function toolResultText(content) {
  if (typeof content === "string") return cutResult(content);
  if (!Array.isArray(content)) return "";
  const lines = [];
  const texts = [];
  const flush = () => {
    if (texts.length) lines.push(cutResult(texts.join("\n"))), (texts.length = 0);
  };
  for (const b of content) {
    if (b && b.type === "text" && typeof b.text === "string") texts.push(b.text);
    else if (b && typeof b === "object") {
      flush();
      lines.push(mediaLine(b) ?? LEFT_OUT);
    }
  }
  flush();
  return lines.join("\n");
}

// What the user typed while a turn ran reaches the conversation as a queued_command attachment
// inside that turn. It is the user's own when it is not a task notification, not meta and has a
// human origin or none (upstream's isHumanQueuedCommand); its text is the prompt's, or its text
// blocks'. Anything else queued (task notifications, a teammate's message) is left out.
function queuedUserText(attachment) {
  if (attachment?.type !== "queued_command") return null;
  const { commandMode, isMeta, origin, prompt } = attachment;
  if (commandMode === "task-notification" || isMeta === true || (origin !== undefined && origin?.kind !== "human")) return null;
  const text = typeof prompt === "string" ? prompt : Array.isArray(prompt) ? prompt.flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n") : "";
  return text.trim() ? text : null;
}

// A user message the harness wrote for the model (a reminder, a skill body); a compaction summary
// is one too in some versions, and stays.
const isMetaUser = (msg) => msg.type === "user" && msg.isMeta === true && msg.isCompactSummary !== true;

// One message as labelled sections. A user message with tool results gives one "Tool result"
// section per result and a "User" section for the text around them. A top-level attachment
// is the user's queued words, or one line when it names a file; other messages that are not
// user or assistant are none.
function sections(msg) {
  if (!msg || typeof msg !== "object") return [];
  const role = msg.type;
  if (role === "attachment") {
    const queued = queuedUserText(msg.attachment);
    if (queued !== null) return [`User (while the turn ran):\n${queued}`];
    const line = attachmentLine(msg.attachment);
    return line ? [line] : [];
  }
  if (role !== "user" && role !== "assistant") return [];
  if (isMetaUser(msg)) return [];
  const content = msg.message?.content;
  if (typeof content === "string") return [`${role === "user" ? "User" : "Assistant"}:\n${content}`];
  if (!Array.isArray(content)) return [LEFT_OUT];

  const out = [];
  let lines = [];
  const label = role === "user" ? "User" : "Assistant";
  const flush = () => {
    if (lines.length) out.push(`${label}:\n${lines.join("\n")}`), (lines = []);
  };
  for (const b of content) {
    if (!b || typeof b !== "object") lines.push(LEFT_OUT);
    else if (b.type === "text" && typeof b.text === "string") lines.push(b.text);
    else if (b.type === "thinking" || b.type === "redacted_thinking") continue;
    else if (b.type === "tool_use") lines.push(toolCallLine(b));
    else if (b.type === "tool_result") {
      flush();
      out.push(`Tool result:\n${toolResultText(b.content)}`);
    } else lines.push(mediaLine(b) ?? LEFT_OUT);
  }
  flush();
  return out;
}

// A user message starts a turn when it carries something the human wrote: a string, or any block
// other than a tool result. (A compaction summary is a user message with text, so it starts one;
// a meta message does not.)
function startsTurn(msg) {
  if (!msg || msg.type !== "user" || isMetaUser(msg)) return false;
  const content = msg.message?.content;
  if (typeof content === "string") return true;
  return Array.isArray(content) && content.some((b) => b && b.type !== "tool_result");
}

// Turns are {sections, humanIdx}: humanIdx is the section holding what the human (or the
// compaction summary) wrote. Messages before the first turn-starting one join the first turn.
function splitTurns(messages) {
  const turns = [];
  let lead = [];
  for (const msg of messages) {
    const secs = sections(msg);
    if (startsTurn(msg)) {
      const turn = { sections: [...lead, ...secs], humanIdx: lead.length };
      const user = secs.findIndex((x) => x.startsWith("User:"));
      if (user > 0) turn.humanIdx += user;
      turns.push(turn);
      lead = [];
    } else if (turns.length === 0) lead.push(...secs);
    else turns[turns.length - 1].sections.push(...secs);
  }
  if (lead.length) turns.push({ sections: lead, humanIdx: 0 }); // nothing starts a turn
  return turns;
}

const OPEN = `<parent_conversation>\n${HEADER}\n\n`;
const CLOSE = "\n</parent_conversation>";
const SEP = "\n\n";
const FIRST_SHARE = 0.25;  // of the room, the most the first turn may take when the briefing is over budget
const HUMAN_SHARE = 0.5;   // of the room left for the latest turn, the most its human message may take
const MARKER_ROOM = 300;   // characters held back for the markers

const earlierMarker = (n) => `[${ELLIPSIS} ${n} earlier turns left out ${ELLIPSIS}]`;
const stepsMarker = (n) => `[${ELLIPSIS} ${n} earlier steps left out ${ELLIPSIS}]`;
const headOf = (text, max) =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max))}\n[${ELLIPSIS} ${text.length - Math.max(0, max)} characters left out ${ELLIPSIS}]`;

// The latest turn when it does not fit whole: its human message, then as many of its most recent
// sections as fit, behind a marker.
function fitLatest(turn, room) {
  const human = headOf(turn.sections[turn.humanIdx], Math.floor(room * HUMAN_SHARE));
  const rest = turn.sections.slice(turn.humanIdx + 1);
  const leftover = room - human.length - SEP.length - stepsMarker(rest.length).length - SEP.length;
  const tail = [];
  let used = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    if (used + rest[i].length + SEP.length > leftover) break;
    used += rest[i].length + SEP.length;
    tail.unshift(rest[i]);
  }
  const skipped = rest.length - tail.length;
  return [human, ...(skipped ? [stepsMarker(skipped)] : []), ...tail];
}

export function renderBriefing(messages, { budgetTokens = DEFAULT_BUDGET } = {}) {
  const turns = splitTurns(Array.isArray(messages) ? messages : []);
  const joined = turns.map((t) => t.sections.join(SEP));
  const wrap = (items) => OPEN + items.join(SEP) + CLOSE;
  const maxChars = budgetTokens * 4; // tokens = ceil(chars / 4), so this many characters fit
  const done = (text, dropped) => {
    if (text.length > maxChars) text = text.slice(0, Math.max(0, maxChars)); // a budget below the wrapper itself
    return { text, tokens: estimateTokens(text.length), droppedTurns: dropped };
  };

  const whole = wrap(joined);
  if (whole.length <= maxChars) return done(whole, 0);

  const room = maxChars - OPEN.length - CLOSE.length - MARKER_ROOM;
  const firstCap = turns.length === 1 ? room : Math.floor(room * FIRST_SHARE);
  const first = headOf(joined[0], firstCap);
  if (turns.length === 1) return done(wrap([first]), 0);

  // the latest turns that fit whole beside the first turn
  let left = room - first.length - SEP.length;
  let keep = 0;
  for (let k = 1; k < turns.length; k++) {
    const cost = joined[turns.length - k].length + SEP.length;
    if (cost > left) break;
    left -= cost;
    keep = k;
  }
  if (keep > 0) {
    const dropped = turns.length - 1 - keep;
    const items = [first, ...(dropped ? [earlierMarker(dropped)] : []), ...joined.slice(turns.length - keep)];
    return done(wrap(items), dropped);
  }
  // not even the latest turn fits whole
  const dropped = turns.length - 2;
  const items = [first, ...(dropped ? [earlierMarker(dropped)] : []), ...fitLatest(turns[turns.length - 1], left)];
  return done(wrap(items), dropped);
}

// A conversation that itself started from a briefing: some user message opens with one.
export function hasBriefing(messages) {
  if (!Array.isArray(messages)) return false;
  const opens = (text) => typeof text === "string" && text.startsWith(OPEN);
  return messages.some((msg) => {
    if (!msg || msg.type !== "user") return false;
    const content = msg.message?.content;
    return opens(content) || (Array.isArray(content) && content.some((b) => b && b.type === "text" && opens(b.text)));
  });
}

const FORKABLE = new Set(["fork", "general-purpose"]);
export const REMOTE_REFUSAL = "inherit_context is not available for remote agents";
// upstream's own words for it (getForkUnavailableReason); the launch leaves the refusal to upstream
export const FORK_IN_FORK_REFUSAL = "Fork is not available inside a forked worker. Complete your task directly using your tools.";

// Same model for the prompt cache's purposes: the same family (a capped model is a bare alias,
// the parent's a full id), or, for models of no known family, the same id.
function sameModel(model, parentModel) {
  const a = modelFamily(model);
  const b = modelFamily(parentModel);
  if (a || b) return a === b;
  const id = (m) => (typeof m === "string" ? m.toLowerCase().replace(/\[1m\]$/, "") : m);
  return id(model) === id(parentModel);
}

// The context a launch gets. A true fork (the parent's system prompt, messages and tools, so the
// prompt cache holds) needs the general-purpose agent on the parent's model; any other launch
// that asks for the conversation gets the briefing. `subagent_type: "fork"` asks for it too. A
// caller that itself inherited the conversation (a fork, or briefed) passes it on only as a
// briefing, so forks never nest; an explicit fork from inside a fork is refused, as upstream
// refuses it (`forkInFork` marks that refusal, which the launch leaves to upstream's own check).
export function chooseContextPath({ inheritContext, subagentType, model, parentModel, isolation, callerInherited, callerIsFork } = {}) {
  const type = subagentType ?? "general-purpose";
  if (inheritContext !== true && type !== "fork") return "fresh";
  if (isolation === "remote") return { refuse: REMOTE_REFUSAL };
  if (type === "fork" && callerIsFork) return { refuse: FORK_IN_FORK_REFUSAL, forkInFork: true };
  if (callerInherited || callerIsFork) return "briefing";
  return FORKABLE.has(type) && sameModel(model, parentModel) ? "fork" : "briefing";
}
