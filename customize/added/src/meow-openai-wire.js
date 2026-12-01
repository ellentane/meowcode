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
//
// The response half (decoder, classifyError, mapUsage) turns the Responses SSE stream and its
// error replies into the seam's provider events and failures (spec 6 "Stream", spec 11).

import { providerInfo } from "./meow-models.js";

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

// ---------------------------------------------------------------------------------------------
// The response half.

const count = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

// Usage (spec 6): OpenAI's input_tokens includes the cached tokens; output_tokens includes
// reasoning. cache_write_tokens is taken as apart from input_tokens (the plan's open question,
// settled by the live smoke check).
export function mapUsage(usage) {
  const u = isObject(usage) ? usage : {};
  const details = isObject(u.input_tokens_details) ? u.input_tokens_details : {};
  const input = count(u.input_tokens), cached = count(details.cached_tokens);
  return {
    input_tokens: Math.max(0, input - cached),
    output_tokens: count(u.output_tokens),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: count(details.cache_write_tokens),
  };
}

// Codes spec 11 retries inside the fetch (besides any 5xx).
const RETRYABLE_CODES = new Set(["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable", "server_error", "rate_limit_exceeded"]);
const AUTH_CODES = new Set(["subscription_sharing_invalid_user"]);
const PLAN_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
const OVERFLOW_CODE = "context_length_exceeded";
const MAX_TEXT = 500;

// The expired-token reply (live test #22 follow-up): exactly this object, nothing more.
function isBareBadRequest(body) {
  if (!isObject(body) || Object.keys(body).length !== 1 || !isObject(body.error)) return false;
  const e = body.error, keys = Object.keys(e).sort();
  return keys.length === 3 && keys.join() === "code,message,type" && e.message === "Bad Request" && e.type === null && e.code === null;
}

function headerOf(headers, name) {
  try {
    if (headers && typeof headers.get === "function") return headers.get(name);
    if (isObject(headers)) return headers[name] ?? null;
  } catch {}
  return null;
}

// Retry-After in seconds only; a date or anything else is not a stated delay.
function retryAfterMs(headers) {
  const value = headerOf(headers, "retry-after");
  if (!isString(value) || !/^\s*\d+(\.\d+)?\s*$/.test(value)) return null;
  return Math.round(Number(value) * 1000);
}

// error: { code?, type?, message?, param? } from the reply or the stream. status is absent for a
// failure inside a stream. fallback is the message when the provider gave none.
function failureOf(error, { status, headers, fallback }) {
  const code = error.code, param = isString(error.param) && error.param ? error.param : null;
  const text = isString(error.message) && error.message.trim() ? error.message.trim() : fallback;
  // Every failure keeps the type and param OpenAI sent (strings only, never an undefined key): the
  // fetch logs the first replay rejection, overflow and unnamed 400 verbatim (ruling 10, ruling 32).
  const base = (kind, message = text) => {
    const failure = { kind };
    if (status !== undefined) failure.status = status;
    if (code !== undefined) failure.code = code;
    if (isString(error.type)) failure.type = error.type;
    if (param) failure.param = param;
    failure.message = message;
    return failure;
  };

  if (status === 401 || AUTH_CODES.has(code)) return base("auth");
  if (code === PLAN_LIMIT_CODE) {
    const info = providerInfo("openai");
    return base("terminal", `${text}\n${info.planLine}. Manage usage: ${info.manageUsageUrl}`);
  }
  // Ruling 10: one hook decides; a match on param or message counts only for a 400 or in a stream.
  if (REPLAY_REJECTION_CODES.includes(code) || ((status === undefined || status === 400) && isReplayRejection(error))) return base("replay_rejected");
  if (code === OVERFLOW_CODE) return base("overflow");
  if (RETRYABLE_CODES.has(code) || (Number.isInteger(status) && status >= 500)) {
    const failure = base("retryable");
    const delay = retryAfterMs(headers);
    if (delay !== null) failure.retryAfterMs = delay;
    return failure;
  }
  return base("terminal", param ? `${text} (param: ${param})` : text);
}

// An error reply before the stream. The body is { error: { code, type, message, param } },
// { detail }, or text.
export function classifyError({ status, headers, text } = {}) {
  const raw = isString(text) ? text : "";
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {}
  const fallback = `HTTP ${status}`;
  if (status === 400 && isBareBadRequest(body)) return { kind: "auth", expiredOnly: true, status, code: null, message: "Bad Request" };
  let error;
  if (isObject(body) && isObject(body.error)) error = body.error;
  else if (isObject(body) && body.detail !== undefined) error = { message: isString(body.detail) ? body.detail : jsonText(body.detail) };
  else error = { message: raw.trim().slice(0, MAX_TEXT) };
  return failureOf(error, { status, headers, fallback });
}

const STREAM_FAILED = "OpenAI ended the response with an error";

// The SSE framing: blocks end on a blank line; LF, CRLF or CR end a line; `data:` lines are
// joined with LF; comments and other fields are ignored.
function sseReader(onEvent) {
  let buffer = "", name = "", data = [];
  const dispatch = () => {
    const out = data.length ? onEvent(name, data.join("\n")) : [];
    name = "";
    data = [];
    return out;
  };
  const line = (text) => {
    if (text === "") return dispatch();
    if (text.startsWith(":")) return [];
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    const value = colon < 0 ? "" : text.slice(colon + 1).replace(/^ /, "");
    if (field === "data") data.push(value);
    else if (field === "event") name = value;
    return [];
  };
  return {
    push(text) {
      buffer += text;
      const out = [], re = /\r\n|\r|\n/g;
      let pos = 0, m;
      while ((m = re.exec(buffer))) {
        // A CR at the very end may be the first half of a CRLF.
        if (m[0] === "\r" && m.index === buffer.length - 1) break;
        out.push(...line(buffer.slice(pos, m.index)));
        pos = re.lastIndex;
      }
      buffer = buffer.slice(pos);
      return out;
    },
    end() {
      const out = [];
      if (buffer !== "") out.push(...line(buffer.replace(/\r$/, "")));
      buffer = "";
      out.push(...dispatch());
      return out;
    },
  };
}

// Responses SSE -> provider events. Block indices are local, counted from 0 in the order the
// blocks start. Items are tracked by output_index; a message's text parts by content_index.
export function decoder(_ctx) {
  let next = 0, hadCall = false, done = false;
  const items = new Map(); // output_index -> { type, index, open, parts, sawArgs }
  const parts = new Map(); // `${output_index}:${content_index}` -> { index, open }

  const itemAt = (at, type) => {
    let item = items.get(at);
    if (!item) items.set(at, (item = { type, index: null, open: false, parts: 0, sawArgs: false }));
    return item;
  };
  const start = (holder, block) => {
    holder.index = next++;
    holder.open = true;
    return { type: "content_block_start", index: holder.index, content_block: block };
  };
  const delta = (holder, d) => ({ type: "content_block_delta", index: holder.index, delta: d });
  const stop = (holder) => {
    holder.open = false;
    return { type: "content_block_stop", index: holder.index };
  };
  const startCall = (item, source) => {
    hadCall = true;
    return start(item, { type: "tool_use", id: encodeToolId(source.call_id ?? ""), name: String(source.name ?? ""), input: {} });
  };
  const thinking = () => ({ type: "thinking", thinking: "", signature: "" });
  const textPart = (e) => {
    const key = `${e.output_index}:${e.content_index ?? 0}`;
    let part = parts.get(key);
    if (!part) parts.set(key, (part = { index: null, open: false }));
    return part;
  };
  const fail = (error) => {
    done = true;
    return [{ type: "failure", failure: failureOf(error, { fallback: STREAM_FAILED }) }];
  };
  const finish = (stop, usage) => {
    done = true;
    return [{ type: "finish", stop, usage: mapUsage(usage) }];
  };

  function onItemAdded(e) {
    const it = isObject(e.item) ? e.item : {};
    if (it.type === "function_call") {
      const item = itemAt(e.output_index, "function_call");
      return item.index === null ? [startCall(item, it)] : [];
    }
    if (it.type === "reasoning" || it.type === "message") itemAt(e.output_index, it.type);
    return [];
  }

  function onItemDone(e) {
    const it = isObject(e.item) ? e.item : {};
    const item = items.get(e.output_index);
    if (it.type === "reasoning") {
      const r = item ?? itemAt(e.output_index, "reasoning");
      const out = [];
      if (isString(it.encrypted_content) && it.encrypted_content) {
        if (r.index === null) out.push(start(r, thinking()));
        if (r.open) out.push(delta(r, { type: "signature_delta", signature: encodeSignature({ id: it.id, encrypted_content: it.encrypted_content }) }), stop(r));
      } else if (r.open) {
        out.push(stop(r));
      }
      return out;
    }
    if (it.type === "function_call") {
      const call = item ?? itemAt(e.output_index, "function_call");
      const out = call.index === null ? [startCall(call, it)] : [];
      if (!call.open) return out;
      if (!call.sawArgs && isString(it.arguments) && it.arguments) out.push(delta(call, { type: "input_json_delta", partial_json: it.arguments }));
      out.push(stop(call));
      return out;
    }
    if (it.type === "message") {
      const out = [];
      for (const [key, part] of parts) if (key.startsWith(`${e.output_index}:`) && part.open) out.push(stop(part));
      return out;
    }
    return [];
  }

  function onEvent(e) {
    switch (e.type) {
      case "response.output_item.added":
        return onItemAdded(e);
      case "response.output_item.done":
        return onItemDone(e);
      case "response.content_part.added": {
        const kind = isObject(e.part) ? e.part.type : undefined;
        if (kind !== "output_text" && kind !== "refusal") return [];
        const part = textPart(e);
        return part.index === null ? [start(part, { type: "text", text: "" })] : [];
      }
      case "response.output_text.delta":
      case "response.refusal.delta": {
        if (!isString(e.delta) || !e.delta) return [];
        const part = textPart(e);
        const out = part.index === null ? [start(part, { type: "text", text: "" })] : [];
        if (part.open) out.push(delta(part, { type: "text_delta", text: e.delta }));
        return out;
      }
      case "response.content_part.done": {
        const part = parts.get(`${e.output_index}:${e.content_index ?? 0}`);
        return part?.open ? [stop(part)] : [];
      }
      case "response.reasoning_summary_part.added": {
        const r = itemAt(e.output_index, "reasoning");
        r.parts += 1;
        if (r.index === null) return [start(r, thinking())];
        return r.open && r.parts > 1 ? [delta(r, { type: "thinking_delta", thinking: "\n\n" })] : [];
      }
      case "response.reasoning_summary_text.delta": {
        if (!isString(e.delta) || !e.delta) return [];
        const r = itemAt(e.output_index, "reasoning");
        const out = r.index === null ? [start(r, thinking())] : [];
        if (r.open) out.push(delta(r, { type: "thinking_delta", thinking: e.delta }));
        return out;
      }
      case "response.function_call_arguments.delta": {
        const call = items.get(e.output_index);
        if (!call?.open || call.type !== "function_call" || !isString(e.delta) || !e.delta) return [];
        call.sawArgs = true;
        return [delta(call, { type: "input_json_delta", partial_json: e.delta })];
      }
      case "response.completed":
        return finish({ kind: hadCall ? "tool_use" : "end_turn" }, e.response?.usage);
      case "response.incomplete": {
        const reason = e.response?.incomplete_details?.reason;
        const stopOf =
          reason === "max_output_tokens" ? { kind: "max_tokens" }
          : reason === "content_filter" ? { kind: "skip", reason }
          : { kind: "retry_once", reason: isString(reason) && reason ? reason : "incomplete" };
        return finish(stopOf, e.response?.usage);
      }
      case "error":
        // SIWC nests the error; the public API puts its fields on the event.
        return fail(isObject(e.error) ? e.error : { code: e.code, message: e.message, param: e.param });
      case "response.failed":
        return fail(isObject(e.response?.error) ? e.response.error : {});
      default:
        return [];
    }
  }

  const reader = sseReader((name, data) => {
    if (done || data === "[DONE]") return [];
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return [];
    }
    if (!isObject(event)) return [];
    if (!isString(event.type)) event.type = name;
    return onEvent(event);
  });
  return { push: (text) => reader.push(isString(text) ? text : ""), end: () => reader.end() };
}

export const openaiTranslator = Object.freeze({ buildRequest, decoder, classifyError });
