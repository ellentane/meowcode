// The pure rules of the provider seam: what may cross from upstream's Messages API request to a
// provider, what is answered locally, and the shapes handed back. No I/O, no clock, no network;
// the provider fetch (meow-provider-fetch.js) is built on these. ASCII only.
//
// Cache discipline: nothing here adds per-request bytes ahead of the newest message. The
// allow-list only removes fields and never inserts one (but `web_search`, which only WebSearch's
// inner request carries, and that request has no conversation prefix to keep), and the ids and
// the estimate never reach the translated request.
import { randomBytes } from "node:crypto";
import { EFFORT_LEVELS, providerInfo } from "./meow-models.js";

// How each inbound top-level key is treated. "mapped" reaches the translator, "shape" decides
// how the reply is returned (stream or fold), "dropped" is known and discarded. A key in no
// table is dropped too and reported as unknown.
export const REQUEST_KEYS = {
  model: "mapped", system: "mapped", messages: "mapped", tools: "mapped", tool_choice: "mapped",
  stop_sequences: "mapped", output_config: "mapped",
  stream: "shape",
  max_tokens: "dropped", thinking: "dropped", temperature: "dropped", top_p: "dropped", metadata: "dropped",
  betas: "dropped", context_management: "dropped", safeguards: "dropped", speed: "dropped", thread: "dropped",
  diagnostics: "dropped",
};

export const OUTPUT_CONFIG_KEYS = { effort: "mapped", format: "dropped" };

export const BLOCK_TYPES = {
  text: "mapped", image: "mapped", document: "mapped", tool_use: "mapped", tool_result: "mapped", thinking: "mapped",
  meow_media: "mapped", // audio or video a Read returned for a Gemini model (meow-gemini-media.js)
  redacted_thinking: "dropped", tool_reference: "dropped", server_tool_use: "dropped", advisor_tool_result: "dropped",
  search_result: "dropped", web_search_tool_result: "dropped", web_fetch_tool_result: "dropped",
  code_execution_tool_result: "dropped", bash_code_execution_tool_result: "dropped",
  text_editor_code_execution_tool_result: "dropped", tool_search_tool_result: "dropped", mcp_tool_use: "dropped",
  mcp_tool_result: "dropped", container_upload: "dropped", compaction: "dropped", mid_conv_system: "dropped",
  fallback: "dropped",
};

export const BILLING_PREFIX = "x-anthropic-billing-header:";

const has = (table, key) => Object.prototype.hasOwnProperty.call(table, key);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Keep only base64 sources: a url or a file id would make the provider fetch something on its own.
function keepSource(block, report) {
  const source = block.source;
  if (isObject(source) && source.type === "base64") return { type: block.type, source };
  report.dropped.add(`${block.type}:${isObject(source) && typeof source.type === "string" ? source.type : "none"}`);
  return null;
}

function keepBlock(block, report, inToolResult) {
  if (!isObject(block) || typeof block.type !== "string") return null;
  report.blocks.add(block.type);
  if (!has(BLOCK_TYPES, block.type)) { report.unknown.add(block.type); return null; }
  if (BLOCK_TYPES[block.type] === "dropped") { report.dropped.add(block.type); return null; }
  switch (block.type) {
    case "text": return { type: "text", text: block.text };
    case "image": case "document": return keepSource(block, report);
    case "meow_media": {
      const kept = keepSource(block, report);
      return kept && { ...kept, kind: block.kind, path: block.path, bytes: block.bytes, tokens: block.tokens };
    }
    case "thinking": return { type: "thinking", thinking: block.thinking, signature: block.signature };
    case "tool_use": return { type: "tool_use", id: block.id, name: block.name, input: block.input ?? {} };
    case "tool_result": {
      if (inToolResult) return null;
      const out = { type: "tool_result", tool_use_id: block.tool_use_id, content: keepContent(block.content, report, true) };
      if (block.is_error !== undefined) out.is_error = block.is_error;
      return out;
    }
  }
  return null;
}

// Inside a tool_result only text, base64 images and media blocks are parts.
function keepContent(content, report, inToolResult) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const kept = [];
  for (const block of blocks) {
    if (inToolResult && isObject(block) && block.type !== "text" && block.type !== "image" && block.type !== "meow_media") {
      if (typeof block.type === "string") {
        report.blocks.add(block.type);
        if (!has(BLOCK_TYPES, block.type)) report.unknown.add(block.type); else report.dropped.add(block.type);
      }
      continue;
    }
    const out = keepBlock(block, report, inToolResult);
    if (out) kept.push(out);
  }
  return kept;
}

function keepSystem(system, report) {
  const blocks = typeof system === "string" ? [{ type: "text", text: system }] : Array.isArray(system) ? system : [];
  const kept = [];
  for (const block of keepContent(blocks, report, false)) {
    if (block.type === "text" && typeof block.text === "string" && block.text.startsWith(BILLING_PREFIX)) continue;
    kept.push(block);
  }
  return kept;
}

function keepTools(tools, report) {
  const kept = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!isObject(tool)) continue;
    if (tool.type !== undefined && tool.type !== "custom") { report.dropped.add(`tool:${tool.type}`); continue; }
    const out = { name: tool.name };
    if (tool.description !== undefined) out.description = tool.description;
    out.input_schema = tool.input_schema;
    kept.push(out);
  }
  return kept;
}

// The web search server tool of upstream's WebSearch inner request, as its domain rules
// ({ allowed_domains, blocked_domains }, each a list), or null when the tools hold none. The tool
// itself is dropped like any server tool; a translator wrapped for native search
// (meow-provider-search.js) reads these rules as the request's `web_search`.
export function webSearchOf(tools) {
  const tool = (Array.isArray(tools) ? tools : []).find((t) => isObject(t) && typeof t.type === "string" && t.type.startsWith("web_search_"));
  if (!tool) return null;
  const list = (value) => (Array.isArray(value) ? value.filter((d) => typeof d === "string" && d !== "") : []);
  return { allowed_domains: list(tool.allowed_domains), blocked_domains: list(tool.blocked_domains) };
}

function keepOutputConfig(config, report) {
  const out = {};
  if (!isObject(config)) return out;
  for (const key of Object.keys(config)) {
    if (!has(OUTPUT_CONFIG_KEYS, key)) report.unknown.add(`output_config.${key}`);
    else if (OUTPUT_CONFIG_KEYS[key] === "dropped") report.dropped.add(`output_config.${key}`);
    else out[key] = config[key];
  }
  return out;
}

// The request the translator sees, and a report of what the allow-list saw. The inbound body is
// not modified. Key order of the request follows the inbound body, so a stable caller gives a
// stable request.
export function sanitizeInbound(body) {
  const input = isObject(body) ? body : {};
  const report = { keys: new Set(), blocks: new Set(), unknown: new Set(), dropped: new Set() };
  const request = {};
  for (const key of Object.keys(input)) {
    report.keys.add(key);
    if (!has(REQUEST_KEYS, key)) { report.unknown.add(key); continue; }
    if (REQUEST_KEYS[key] === "dropped") { report.dropped.add(key); continue; }
    const value = input[key];
    if (key === "system") {
      const system = keepSystem(value, report);
      if (system.length) request.system = system;
    } else if (key === "messages") {
      request.messages = (Array.isArray(value) ? value : []).filter(isObject).map((message) =>
        ({ role: message.role, content: keepContent(message.content, report, false) }));
    } else if (key === "tools") {
      request.tools = keepTools(value, report);
      const search = webSearchOf(value);
      if (search) request.web_search = search;
    } else if (key === "output_config") {
      const config = keepOutputConfig(value, report);
      if (Object.keys(config).length) request.output_config = config;
    } else {
      request[key] = value;
    }
  }
  const sorted = (set) => [...set].sort();
  return { request, report: { keys: sorted(report.keys), blocks: sorted(report.blocks), unknown: sorted(report.unknown), dropped: sorted(report.dropped) } };
}

// The effort level for this request: the explicit one when the model has it, else the nearest
// lower one it has (then the nearest higher), "low" when thinking is disabled, else the default.
export function resolveEffort(request, entry) {
  const supported = (level) => entry.effortLevels.includes(level);
  const nearest = (level) => {
    const at = EFFORT_LEVELS.indexOf(level);
    for (let i = at; i >= 0; i--) if (supported(EFFORT_LEVELS[i])) return EFFORT_LEVELS[i];
    for (let i = at + 1; i < EFFORT_LEVELS.length; i++) if (supported(EFFORT_LEVELS[i])) return EFFORT_LEVELS[i];
    return entry.defaultEffort;
  };
  const explicit = request?.output_config?.effort;
  if (EFFORT_LEVELS.includes(explicit)) return nearest(explicit);
  if (request?.thinking?.type === "disabled") return nearest("low");
  return entry.defaultEffort;
}

export const jsonResponse = (status, body, requestId) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": requestId } });

const errorBody = (type, message) => ({ type: "error", error: { type, message } });

// Answers that never leave the process, or null when the fetch must serve the request itself.
export function localAnswer({ method, url, body, provider, model }) {
  const path = new URL(url).pathname;
  const { requestId, messageId } = syntheticIds(provider);
  const served = method === "POST" && (path === "/v1/messages" || path === "/v1/messages/count_tokens");
  if (!served) return jsonResponse(404, errorBody("not_found_error", `not found: ${method} ${path}`), requestId);
  if (path === "/v1/messages/count_tokens") return null;
  const input = isObject(body) ? body : {};
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    return jsonResponse(400, errorBody("invalid_request_error", "messages: at least one message is required"), requestId);
  }
  if (!input.stream && typeof input.max_tokens === "number" && input.max_tokens <= 1) {
    return jsonResponse(200, {
      id: messageId, type: "message", role: "assistant", model, content: [], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }, requestId);
  }
  return null;
}

// Ids that fail the Messages API's own patterns, so nothing mistakes them for first-party ids.
export function syntheticIds(provider) {
  const tag = providerInfo(provider).idTag;
  const hex = () => randomBytes(16).toString("hex");
  return { messageId: `msg-${tag}-${hex()}`, requestId: `req-${tag}-${hex()}` };
}

// Upstream matches some of these phrases to decide whether to re-authenticate or fall back, so a
// provider message must never carry them.
function cleanMessage(text) {
  let out = String(text ?? "");
  for (let previous = null; previous !== out;) {
    previous = out;
    out = out.replace(/(model):/gi, "$1").replace(/OAuth token has been revoked/gi, "OAuth token was revoked");
  }
  return out;
}

export function markedErrorBody(provider, failure) {
  return {
    type: "error",
    error: {
      type: "api_error",
      message: cleanMessage(failure.message),
      meow_provider: { provider, kind: failure.kind, code: failure.code ?? null },
    },
  };
}

function markedOf(err) {
  try {
    for (const holder of [err, err?.cause, err?.originalError]) {
      const marker = holder?.error?.error?.meow_provider;
      if (isObject(marker)) return holder.error.error;
    }
  } catch {}
  return null;
}

export const isMarkedProviderError = (err) => markedOf(err) !== null;

export function markedProviderMessage(err) {
  const body = markedOf(err);
  return body && typeof body.message === "string" ? body.message : "";
}

// The text upstream parses a context overflow out of: "prompt is too long: N tokens > M maximum".
export function overflowBody({ tokens, limit, estimate }) {
  const count = Math.max(Number.isFinite(tokens) ? tokens : estimate, limit + 1);
  return errorBody("invalid_request_error", `prompt is too long: ${count} tokens > ${limit} maximum`);
}

// An overflow that arrives once the stream to upstream is open (OpenAI reports it as an in-stream
// error) can no longer be a 400, so it goes out as an `error` event carrying OVERFLOW_MARKER.
// Upstream would treat any other in-stream error with nothing emitted as a broken stream and send
// the request again without streaming, which overflows again: a second upload of a history over
// the window. Patch 78's stream row stops an error carrying the marker, as it stops a marked one,
// so upstream goes straight to its prompt-too-long path and compacts, as it does on a 400. The
// message is the overflow text unchanged, so upstream detects and parses it as it does a 400's.
// It is not the `meow_provider` marker, which upstream's formatting prints verbatim.
export const OVERFLOW_MARKER = "meow_provider_overflow";

export const streamOverflowBody = (body) => ({ ...body, error: { ...body.error, [OVERFLOW_MARKER]: true } });

export function isProviderOverflowError(err) {
  try {
    for (const holder of [err, err?.cause, err?.originalError]) if (holder?.error?.error?.[OVERFLOW_MARKER] === true) return true;
  } catch {}
  return false;
}

export const streamErrorBody = (message) => errorBody("api_error", message);

export const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

// Fold a full event sequence into the one Message a non-streaming request returns.
export function foldEvents(events) {
  let message = null;
  const blocks = new Map();
  const json = new Map();
  for (const event of events) {
    switch (event.type) {
      case "message_start": message = { ...event.message, usage: { ...event.message.usage } }; break;
      case "content_block_start": blocks.set(event.index, { ...event.content_block }); break;
      case "content_block_delta": {
        const block = blocks.get(event.index), delta = event.delta;
        if (!block) break;
        if (delta.type === "text_delta") block.text += delta.text;
        else if (delta.type === "thinking_delta") block.thinking += delta.thinking;
        else if (delta.type === "signature_delta") block.signature = delta.signature;
        else if (delta.type === "input_json_delta") json.set(event.index, (json.get(event.index) ?? "") + delta.partial_json);
        break;
      }
      case "content_block_stop": {
        const text = json.get(event.index), block = blocks.get(event.index);
        if (block && text) { try { block.input = JSON.parse(text); } catch {} }
        break;
      }
      case "message_delta":
        Object.assign(message, event.delta);
        Object.assign(message.usage, event.usage);
        break;
    }
  }
  const content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
  return { ...message, content };
}

export const estimateTokens = (text) => Math.ceil(text.length / 4);
