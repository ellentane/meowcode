// The OpenAI translator (pure, no I/O): a Messages API request from the seam in, a Responses
// request for `POST <api base>/responses` out (Sign in with ChatGPT). ASCII only.
//
// Cache discipline (spec 6, "Cache discipline (OpenAI)"): the SIWC prompt cache is a prefix
// cache keyed by prompt_cache_key and enabled by the session-id header, so every earlier message
// must translate to the same bytes on every request. Everything here is a function of the
// message alone: fixed key order, no clock, no counters, no randomness, ids and signatures
// decoded the same way every time, a reasoning summary rebuilt from the block's own text. Only
// the newest items differ between two requests of one conversation. The two wire-only tail
// items (the fetch's follow-up and the "continue from:" fold below) come after every earlier
// item, so the next request still extends everything before them.
//
// ctx.cacheKey is already the salted hash of the session or agent id (meow-provider-cache-key.js);
// it is the session-id header and prompt_cache_key as given. Nothing here reads or derives the
// raw session id.

export const API_BASE = "https://api.openai.com/v1";
export const NAMESPACE = "meowcode";
export const SIGNATURE_PREFIX = "meow1:openai:";
export const OPENAI_HEADER_NAMES = Object.freeze(["accept", "authorization", "content-type", "session-id"]);

const TOOL_ID_PREFIX = "toolu_oa_";
const NAMESPACE_DESCRIPTION = "Meowcode tools.";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";

// A test base URL is honoured only when it points at this machine; anything else (another host,
// a typo, a non-http scheme) gives the fallback, so a stray variable can never send a token away.
export function loopbackOverride(value, fallback) {
  if (!isString(value)) return fallback;
  let url;
  try {
    url = new URL(value);
  } catch {
    return fallback;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !LOOPBACK_HOSTS.has(url.hostname)) return fallback;
  return value.replace(/\/+$/, "");
}

export const apiBase = () => loopbackOverride(process.env.MEOWCODE_OPENAI_API_BASE, API_BASE);

// OpenAI call id `c` <-> `toolu_oa_<base64url(c)>`. Any other id (a first-party `toolu_01...`,
// another provider's) is a call_id as it stands (live test #37: foreign ids are accepted).
export const encodeToolId = (callId) => TOOL_ID_PREFIX + Buffer.from(String(callId), "utf8").toString("base64url");

export function decodeToolId(id) {
  if (!isString(id) || !id.startsWith(TOOL_ID_PREFIX)) return id;
  const payload = id.slice(TOOL_ID_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return id;
  const callId = Buffer.from(payload, "base64url").toString("utf8");
  // Only an exact round trip counts, so an id that merely looks encoded is never rewritten.
  return callId && encodeToolId(callId) === id ? callId : id;
}

// A reasoning item travels in a thinking block's signature: the prefix, then standard base64 of
// JSON {id, encrypted_content} in that key order.
export const encodeSignature = ({ id, encrypted_content }) =>
  SIGNATURE_PREFIX + Buffer.from(JSON.stringify({ id, encrypted_content }), "utf8").toString("base64");

export function decodeSignature(sig) {
  if (!isString(sig) || !sig.startsWith(SIGNATURE_PREFIX)) return null;
  const payload = sig.slice(SIGNATURE_PREFIX.length);
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  let pair;
  try {
    pair = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (!isObject(pair) || !isString(pair.id) || !pair.id || !isString(pair.encrypted_content) || !pair.encrypted_content) return null;
  return { id: pair.id, encrypted_content: pair.encrypted_content };
}

// Controller ruling 10: OpenAI's replay-rejection codes are a guess (no rejection was seen in the
// live test, spec 6 "Replay recovery"). This is the one place that guess lives: Task 3's
// classifyError asks it whether a 400 is a replay rejection, and Task 7 logs the first
// replay_rejected failure of a process verbatim (status, code, type, param, message), so the
// first real one shows which code to add here.
export const REPLAY_REJECTION_CODES = Object.freeze(["invalid_encrypted_content"]);

export function isReplayRejection(error) {
  if (!isObject(error)) return false;
  if (REPLAY_REJECTION_CODES.includes(error.code)) return true;
  return [error.param, error.message].some((text) => isString(text) && text.includes("encrypted_content"));
}

// What the translator itself leaves out, named once in ctx.report.dropped.
function reportDropped(report, name) {
  const dropped = report?.dropped;
  if (Array.isArray(dropped)) { if (!dropped.includes(name)) dropped.push(name); }
  else if (dropped instanceof Set) dropped.add(name);
}

function jsonText(value) {
  try {
    return JSON.stringify(value ?? {}) ?? "{}";
  } catch {
    return "{}";
  }
}

const blocksOf = (content) => (isString(content) ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter(isObject) : []);
const textOf = (block) => (isString(block.text) ? block.text : "");
const base64Of = (block) => (isObject(block.source) && block.source.type === "base64" && isString(block.source.data) ? block.source : null);

// An image or PDF part, or null when it can't go (flag off: reported; no base64 source: the seam
// has already reported it).
function mediaPart(block, entry, report) {
  const source = base64Of(block);
  if (block.type === "image") {
    if (!entry?.imageInput) { reportDropped(report, "image:flag-off"); return null; }
    if (!source) return null;
    return { type: "input_image", image_url: `data:${source.media_type};base64,${source.data}`, detail: "auto" };
  }
  if (!entry?.pdfInput) { reportDropped(report, "document:flag-off"); return null; }
  if (!source) return null;
  return { type: "input_file", filename: "document.pdf", file_data: `data:application/pdf;base64,${source.data}` };
}

// A user message: one function_call_output per tool_result, then one user item with the tool
// results' images followed by the message's own text, image and document parts (when any).
function userItems(content, entry, report) {
  const outputs = [], parts = [], own = [];
  for (const block of blocksOf(content)) {
    if (block.type === "tool_result") {
      const results = blocksOf(block.content);
      const output = isString(block.content) ? block.content : results.filter((b) => b.type === "text").map(textOf).join("\n");
      outputs.push({ type: "function_call_output", call_id: String(decodeToolId(block.tool_use_id) ?? ""), output });
      for (const b of results) if (b.type === "image") { const part = mediaPart(b, entry, report); if (part) parts.push(part); }
    } else if (block.type === "text") {
      own.push({ type: "input_text", text: textOf(block) });
    } else if (block.type === "image" || block.type === "document") {
      const part = mediaPart(block, entry, report);
      if (part) own.push(part);
    }
  }
  parts.push(...own);
  return parts.length ? [...outputs, { role: "user", content: parts }] : outputs;
}

// An assistant message, in block order: reasoning items (thinking signed by this provider),
// one message per text block, one function_call per tool_use. Other thinking, redacted
// thinking and anything else are dropped.
function assistantItems(content, replay) {
  const items = [];
  for (const block of blocksOf(content)) {
    if (block.type === "thinking") {
      if (replay?.dropReasoning) continue;
      const pair = decodeSignature(block.signature);
      if (!pair) continue;
      const text = isString(block.thinking) ? block.thinking : "";
      items.push({ type: "reasoning", id: pair.id, summary: text ? [{ type: "summary_text", text }] : [], encrypted_content: pair.encrypted_content });
    } else if (block.type === "text") {
      items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: textOf(block) }] });
    } else if (block.type === "tool_use") {
      items.push({ type: "function_call", call_id: String(decodeToolId(block.id) ?? ""), namespace: NAMESPACE, name: String(block.name ?? ""), arguments: jsonText(block.input) });
    }
  }
  return items;
}

export function toInput(messages, { entry, replay, report } = {}) {
  const items = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isObject(message)) continue;
    if (message.role === "user") items.push(...userItems(message.content, entry, report));
    else if (message.role === "assistant") items.push(...assistantItems(message.content, replay));
  }
  return items;
}

// Output-limit recovery resends a conversation that ends on the partial reply; the Responses API
// would take that as a finished turn, so it becomes a user note. Only its text survives.
const continueNote = (message) => ({
  role: "user",
  content: [{ type: "input_text", text: "continue from: " + blocksOf(message.content).filter((b) => b.type === "text").map(textOf).join("\n\n") }],
});

function toolChoice(choice) {
  switch (isObject(choice) ? choice.type : undefined) {
    case "any": return "required";
    case "none": return "none";
    case "tool": return { type: "function", name: String(choice.name ?? "") };
    default: return "auto";
  }
}

function namespaceTools(tools) {
  const list = (Array.isArray(tools) ? tools : []).filter(isObject).map((tool) =>
    ({ type: "function", name: tool.name, description: tool.description, strict: false, parameters: tool.input_schema }));
  return list.length ? [{ type: "namespace", name: NAMESPACE, description: NAMESPACE_DESCRIPTION, tools: list }] : null;
}

export function buildRequest(request, ctx) {
  const r = isObject(request) ? request : {};
  const c = isObject(ctx) ? ctx : {};
  const entry = isObject(c.entry) ? c.entry : {};
  const cacheKey = String(c.cacheKey ?? "");

  const instructions = blocksOf(r.system).filter((b) => b.type === "text").map(textOf).join("\n\n");
  const messages = (Array.isArray(r.messages) ? r.messages : []).filter(isObject);
  const trailing = messages.length && messages.at(-1).role === "assistant" ? messages.at(-1) : null;
  const input = toInput(trailing ? messages.slice(0, -1) : messages, { entry, replay: c.replay, report: c.report });
  if (trailing) input.push(continueNote(trailing));
  if (r.stop_sequences != null) reportDropped(c.report, "stop_sequences");

  const body = { model: c.model, instructions, input };
  const tools = namespaceTools(r.tools);
  if (tools) {
    body.tools = tools;
    body.tool_choice = toolChoice(r.tool_choice);
    body.parallel_tool_calls = entry.parallelToolCalls !== false;
  }
  body.reasoning = { effort: entry.effortWire?.[c.effort] ?? c.effort, summary: "auto" };
  body.include = ["reasoning.encrypted_content"];
  body.store = false;
  body.stream = true;
  body.prompt_cache_key = cacheKey;

  return {
    url: `${apiBase()}/responses`,
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: `Bearer ${c.token ?? ""}`,
      "session-id": cacheKey,
    },
    body: JSON.stringify(body),
  };
}
