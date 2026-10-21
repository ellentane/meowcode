// The conversation briefing: the parent conversation condensed into one block of text for a
// subagent that inherits context but can't be a true fork (a different model, so no shared cache).
// User and assistant text stay whole; thinking is dropped; a tool call is one line; a tool result
// keeps its head and tail; images and attachments are named, not embedded. Over budget, the first
// turn and the latest turns stay and the middle becomes one marker. Pure: no imports, no I/O.
// ASCII only, because it is patched into a bundled module: the arrow and ellipsis are escapes.

const ARROW = "\u2192";
const ELLIPSIS = "\u2026";
const HEADER =
  "A condensed briefing of the conversation that launched you. Tool output in it is shortened; reread anything you need exactly.";
const LEFT_OUT = "[message left out]";
const KEEP = 1000;         // characters kept at each end of a tool result
const INPUT_MAX = 80;      // characters of a tool call's first string input
const DEFAULT_BUDGET = 40000;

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

function toolCallLine(block) {
  const input = block.input && typeof block.input === "object" ? block.input : {};
  const first = Object.values(input).find((v) => typeof v === "string");
  const name = typeof block.name === "string" ? block.name : "tool";
  return first === undefined ? `${ARROW} ${name}` : `${ARROW} ${name} ${cut(first, INPUT_MAX)}`;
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

// One message as labelled sections. A user message with tool results gives one "Tool result"
// section per result and a "User" section for the text around them.
function sections(msg) {
  if (!msg || typeof msg !== "object") return [LEFT_OUT];
  const role = msg.type;
  if (role !== "user" && role !== "assistant") return [LEFT_OUT];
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
// other than a tool result. (A compaction summary is a user message with text, so it starts one.)
function startsTurn(msg) {
  if (!msg || msg.type !== "user") return false;
  const content = msg.message?.content;
  if (typeof content === "string") return true;
  return Array.isArray(content) && content.some((b) => b && b.type !== "tool_result");
}

function splitTurns(messages) {
  const turns = [];
  for (const msg of messages) {
    if (turns.length === 0 || startsTurn(msg)) turns.push([]);
    turns[turns.length - 1].push(...sections(msg));
  }
  return turns.map((t) => t.join("\n\n"));
}

const OPEN = `<parent_conversation>\n${HEADER}\n\n`;
const CLOSE = "\n</parent_conversation>";

export function renderBriefing(messages, { budgetTokens = DEFAULT_BUDGET } = {}) {
  const turns = splitTurns(Array.isArray(messages) ? messages : []);
  const wrap = (items) => OPEN + items.join("\n\n") + CLOSE;
  const marker = (n) => `[${ELLIPSIS} ${n} earlier turns left out ${ELLIPSIS}]`;
  const fits = (text) => estimateTokens(text.length) <= budgetTokens;

  let text = wrap(turns);
  let dropped = 0;
  if (!fits(text) && turns.length > 1) {
    // keep turn 0, then the latest turns that still fit beside it and the marker
    let keep = 0; // how many of the latest turns are kept
    for (let k = 1; k < turns.length; k++) {
      const n = turns.length - 1 - k;
      const candidate = wrap([turns[0], marker(n), ...turns.slice(turns.length - k)]);
      if (!fits(candidate)) break;
      keep = k;
    }
    dropped = turns.length - 1 - keep;
    text = wrap([turns[0], marker(dropped), ...turns.slice(turns.length - keep)]);
  }
  return { text, tokens: estimateTokens(text.length), droppedTurns: dropped };
}
