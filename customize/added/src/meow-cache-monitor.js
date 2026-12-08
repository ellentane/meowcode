// The provider prompt cache monitors (spec section 6 (b), (c); section 7 (c) for Google). The
// provider fetch records every finished provider request (a skipped stop's wire-only follow-up
// excepted) with its translated body and its usage. Requests are grouped into streams by the
// agent's own id (streamKey, else cacheKey): within a stream each request should extend the one
// before, so most of its input should be read from the cache. A counted request that read too
// little from the cache (the monitor's rule says how little) is a miss; two counted misses in a
// row on one stream queue one warning row, once per monitor. Requests the cache cannot be
// expected to serve (a model or effort change, a tool connecting or dropping, compaction, a
// rewind) are exceptions: they never count and reset the streak. The rows are display-only: the
// query loop takes them through takeRouterRows() (meow-router-rows.js) and never adds them to a
// step's results.
//
// Memory stays bounded: a stream keeps SHA-256 digests of its last request's items, tools and
// instructions (never the text), and at most MAX_STREAMS streams are kept, the least recently
// used going first (it restarts as a first request). A finish without usage (input 0) is
// unmeasured: it moves the stream's view on and nothing else.
//
// Each monitor applies one rule: how it reads a body (view), when a counted request misses
// (misses) and the row it shows (warning). Under OPENAI_RULE a miss read less than half of the
// previous request's input. GEMINI_RULE follows Google's implicit cache, which reads back the
// previous request's prompt minus its last 2,049 tokens (the live report's measurements): a
// request misses when it read less than half of that, and only after a prompt of at least 4,096
// tokens. ASCII only.
import { createHash, randomUUID } from "node:crypto";

export const MISS_WARNING = "GPT prompt cache missed twice in a row; this session is using more of your ChatGPT plan than it should.";

export const MAX_STREAMS = 64;

const digest = (text) => createHash("sha256").update(text).digest("hex");
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const tokens = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

// Every tool's label, namespaces walked into: a function by its name, anything else (a namespace,
// a built-in tool) by its type and name, so a namespace appearing or going away also changes the
// set.
function toolLabels(tools, out = []) {
  if (!Array.isArray(tools)) return out;
  for (const tool of tools) {
    if (!isObject(tool)) continue;
    const name = typeof tool.name === "string" ? tool.name : "";
    out.push(tool.type === "function" ? name : `${String(tool.type ?? "")}:${name}`);
    if (Array.isArray(tool.tools)) toolLabels(tool.tools, out);
  }
  return out;
}

// What the monitor compares of one translated request body, or null for a body it cannot read:
// the model, the effort and the tool names as they are, the tools, instructions and each input
// item as SHA-256 digests of their JSON.
export function requestView(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const input = Array.isArray(parsed.input) ? parsed.input : [];
  return {
    model: parsed.model ?? null,
    effort: isObject(parsed.reasoning) ? parsed.reasoning.effort ?? null : null,
    tools: digest(JSON.stringify(parsed.tools ?? null)),
    toolNames: toolLabels(parsed.tools).sort(),
    instructions: digest(JSON.stringify(parsed.instructions ?? null)),
    items: input.map((item) => digest(JSON.stringify(item ?? null))),
  };
}

// Google's view of a Code Assist body ({ project, model, request }): the wire id (which carries
// the thinking level) and the thinking level as they are, the function names sorted, and the
// tools, the system instruction and each contents item as SHA-256 digests of their JSON. The
// system prompt rides in contents[0], so a changed one is a first item that differs (an
// exception). Null for a body it cannot read.
export function geminiRequestView(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(parsed) || !isObject(parsed.request)) return null;
  const request = parsed.request;
  const contents = Array.isArray(request.contents) ? request.contents : [];
  const toolNames = [];
  for (const tool of Array.isArray(request.tools) ? request.tools : []) {
    if (!isObject(tool) || !Array.isArray(tool.functionDeclarations)) continue;
    for (const fn of tool.functionDeclarations) toolNames.push(isObject(fn) && typeof fn.name === "string" ? fn.name : "");
  }
  const thinking = isObject(request.generationConfig) && isObject(request.generationConfig.thinkingConfig) ? request.generationConfig.thinkingConfig : {};
  return {
    model: parsed.model ?? null,
    effort: thinking.thinkingLevel ?? "none",
    tools: digest(JSON.stringify(request.tools ?? null)),
    toolNames: toolNames.sort(),
    instructions: digest(JSON.stringify(request.systemInstruction ?? null)),
    items: contents.map((item) => digest(JSON.stringify(item ?? null))),
  };
}

export const GEMINI_MISS_WARNING = "Gemini prompt cache missed twice in a row; this session is using more of your Antigravity plan than it should.";

// prev: the stream's last measured { input }; cur: this request's { input, cached }, where input
// is input_tokens + cache_read_input_tokens and cached is cache_read_input_tokens.
export const OPENAI_RULE = { view: requestView, misses: (prev, cur) => cur.cached < prev.input / 2, warning: MISS_WARNING };
export const GEMINI_RULE = {
  view: geminiRequestView,
  misses: (prev, cur) => prev.input >= 4096 && cur.cached < (prev.input - 2049) / 2,
  warning: GEMINI_MISS_WARNING,
};

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// How `cur` relates to the stream's previous request `prev`.
export function classifyRequest(prev, cur) {
  if (!prev) return "first";
  if (prev.model !== cur.model || prev.effort !== cur.effort || !sameList(prev.toolNames, cur.toolNames)) return "exception";
  // The same tools in other bytes (reordered, a changed description or schema) is a bug the
  // cache pays for on every request, so it counts whatever the items do.
  if (prev.tools !== cur.tools) return "rewrite";
  const extendsPrev = cur.items.length >= prev.items.length && prev.items.every((item, i) => item === cur.items[i]);
  if (extendsPrev) return prev.instructions === cur.instructions ? "extends" : "rewrite";
  // Compaction, a rewind or the replay recovery dropping items: the history got no longer, or
  // starts anew.
  if (cur.items.length <= prev.items.length || cur.items[0] !== prev.items[0]) return "exception";
  return "rewrite";
}

function noticeRow(content) {
  return {
    type: "system",
    subtype: "informational",
    level: "warning",
    content,
    isMeta: false,
    timestamp: new Date().toISOString(),
    uuid: randomUUID(),
  };
}

export function createCacheMonitor(rule = OPENAI_RULE) {
  let streams; // streamKey -> { view, input, streak }, least recently used first
  let seen; // every stream key ever recorded, for summary().keys
  let notices;
  let warned;
  let requests;
  let inputTokens;
  let cachedTokens;

  function reset() {
    streams = new Map();
    seen = new Set();
    notices = [];
    warned = false;
    requests = 0;
    inputTokens = 0;
    cachedTokens = 0;
  }
  reset();

  return {
    // One finished provider request. A body that cannot be read is skipped.
    record({ cacheKey, streamKey, body, usage } = {}) {
      const view = rule.view(body);
      if (!view) return;
      const key = streamKey ?? cacheKey ?? null;
      const prev = streams.get(key) ?? null;
      const cached = tokens(usage?.cache_read_input_tokens);
      const input = tokens(usage?.input_tokens) + cached;
      requests += 1;
      seen.add(key);
      streams.delete(key); // re-inserted below as the most recently used
      if (streams.size >= MAX_STREAMS) streams.delete(streams.keys().next().value);
      const kind = classifyRequest(prev?.view ?? null, view);
      const counted = kind === "extends" || kind === "rewrite";
      // Unmeasured (a finish without usage): the next request is compared with this one. Within a
      // stream that goes on (extends, rewrite) it is measured against the last measured input and
      // streak; after a first or an exception the streak restarts with no input to miss against.
      if (input === 0) {
        streams.set(key, counted ? { view, input: prev.input, streak: prev.streak } : { view, input: 0, streak: 0 });
        return;
      }
      if (prev) {
        inputTokens += input;
        cachedTokens += cached;
      }
      let streak = 0;
      if (counted) streak = rule.misses(prev, { input, cached }) ? prev.streak + 1 : 0;
      streams.set(key, { view, input, streak });
      if (streak >= 2 && !warned) {
        warned = true;
        notices.push(noticeRow(rule.warning));
      }
    },
    summary() {
      return { requests, keys: seen.size, inputTokens, cachedTokens, hitRate: inputTokens > 0 ? cachedTokens / inputTokens : null };
    },
    // The queued warning rows, handed over once.
    takeNotices() {
      const out = notices;
      notices = [];
      return out;
    },
    reset,
  };
}

// The process's monitor, registered with the openai provider (meow-provider-client.js).
export const cacheMonitor = createCacheMonitor();

// Google's monitor, for the google provider's registration (meow-provider-client.js).
export const geminiCacheMonitor = createCacheMonitor(GEMINI_RULE);

// Other provider notices, queued by the modules that raise them (meow-auto-yolo.js): one
// informational row each, shown and dropped like the monitor's own.
const queued = [];
export function queueProviderNotice(content, level = "info") {
  queued.push({ type: "system", subtype: "informational", level, content, isMeta: false, timestamp: new Date().toISOString(), uuid: randomUUID() });
}

// OpenAI's monitor rows, then Google's, then the queued ones, handed over once.
export const takeProviderNotices = () => [...cacheMonitor.takeNotices(), ...geminiCacheMonitor.takeNotices(), ...queued.splice(0)];
export const cacheSummary = () => cacheMonitor.summary();
export const geminiCacheSummary = () => geminiCacheMonitor.summary();
