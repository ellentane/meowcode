// Native web search for a registry model (spec section 3, "Calls outside the main loop"). Pure:
// no I/O, no clock. ASCII only.
//
// Upstream's WebSearch tool runs an inner request with the `web_search_20250305` server tool and
// reads back server_tool_use, web_search_tool_result and text blocks. When a registry model made
// the call, patch 77 (web-search) sends that inner request on the acting model itself, so it goes
// through the same provider fetch as the model's own turns. The seam passes the server tool's
// domain rules to the translator as `request.web_search` (webSearchOf in meow-provider-seam.js),
// and withNativeSearch, which wraps each provider's translator in the composition root, turns
// such a request into the provider's own search:
//   openai  a Responses request with tools [{type: "web_search", external_web_access: true}]
//           (Codex's live mode) and tool_choice "auto", on the
//           same ChatGPT sign-in, endpoint and headers as every other GPT request; the searches
//           are the `web_search_call` items, the links the `url_citation` annotations on the
//           answer's text (and any `action.sources` a call lists)
//   google  a Code Assist generation with tools [{googleSearch: {}}] and nothing else (no
//           function declarations), on the same envelope, host and headers as every other Gemini
//           request; the searches are groundingMetadata.webSearchQueries and the links its
//           groundingChunks[].web
// The reply goes back to upstream as the blocks the first-party search gives: one server_tool_use
// per search (its query in an input_json_delta), one web_search_tool_result holding every link,
// then the answer's text. WebSearch formats them exactly as it formats a first-party search, so
// the transcript, the UI and the model see the same shape.
//
// The search runs at the model's lowest effort (thinking is off for the inner request anyway):
// the work is the search, not the reasoning. A provider with no search of its own (the fake one)
// refuses a search request: the failure names it, and nothing falls back to another provider.
// Usage is the provider reply's own usage, mapped by the provider's decoder as for any turn, so
// the inner request is counted once, on the model that ran it.
import { randomBytes } from "node:crypto";
import { foreignProviderOf, providerInfo } from "./meow-models.js";
import { resolveEffort } from "./meow-provider-seam.js";

export const SEARCH_TOOL_NAME = "web_search";
// The querySource of WebSearch's inner request.
export const SEARCH_QUERY_SOURCE = "web_search_tool";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";
const nonEmpty = (value) => isString(value) && value.trim() !== "";

// The message a failed native search ends with when a registry model made the call: the provider
// and the model named before the provider's own reason. Any other call's message is unchanged.
export function searchFailure(model, message) {
  const provider = foreignProviderOf(model);
  if (provider === null) return message;
  return `${providerInfo(provider).name} web search with ${model} failed: ${String(message ?? "no reason given")}`;
}

// The cache monitor's stream for a request: a search is a stream of its own, so it never stands
// between two of its agent's turns (it shares no prefix with them).
export const searchStreamKey = (querySource, streamKey) => (querySource === SEARCH_QUERY_SOURCE && nonEmpty(streamKey) ? `${streamKey}:${SEARCH_TOOL_NAME}` : streamKey);

// ---------------------------------------------------------------------------------------------
// Domain rules. allowed_domains and blocked_domains go to the model as a sentence and are applied
// to the links. OpenAI's tool also takes allowed_domains as `filters` (Codex sends them on the
// same backend); neither provider takes blocked domains, and Google takes no domain rules.

const SEARCH_PREFIX = "Perform a web search for the query: ";

function normalDomain(domain) {
  let d = String(domain).trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^\*\./, "").replace(/^www\./, "");
  return d.replace(/\.$/, "");
}

// The host a link is on. A Gemini grounding link is a redirect through Google's own host, so its
// title (the source's domain) names it instead.
const REDIRECT_HOSTS = new Set(["vertexaisearch.cloud.google.com"]);
function linkDomain(link) {
  let host = "";
  try {
    host = new URL(link.url).hostname.toLowerCase();
  } catch {}
  if ((host === "" || REDIRECT_HOSTS.has(host)) && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(String(link.title ?? "").trim())) host = String(link.title).trim().toLowerCase();
  return normalDomain(host);
}

const under = (host, domain) => host !== "" && domain !== "" && (host === domain || host.endsWith(`.${domain}`));

export function keepLink(link, rules) {
  const host = linkDomain(link);
  const allowed = (rules?.allowed_domains ?? []).map(normalDomain).filter(Boolean);
  const blocked = (rules?.blocked_domains ?? []).map(normalDomain).filter(Boolean);
  if (allowed.length && !allowed.some((d) => under(host, d))) return false;
  return !blocked.some((d) => under(host, d));
}

function rulesNote(rules) {
  const lines = [];
  if (rules?.allowed_domains?.length) lines.push(`Only use results from these domains: ${rules.allowed_domains.join(", ")}.`);
  if (rules?.blocked_domains?.length) lines.push(`Never use results from these domains: ${rules.blocked_domains.join(", ")}.`);
  return lines.join(" ");
}

const textOfContent = (content) =>
  isString(content) ? content : Array.isArray(content) ? content.filter((b) => isObject(b) && b.type === "text" && isString(b.text)).map((b) => b.text).join("\n") : "";

// The query upstream asked for: the last user message's text, without upstream's lead-in.
export function requestedQuery(request) {
  const last = (Array.isArray(request?.messages) ? request.messages : []).filter(isObject).findLast((m) => m.role === "user");
  const text = textOfContent(last?.content).trim();
  return text.startsWith(SEARCH_PREFIX) ? text.slice(SEARCH_PREFIX.length).trim() : text;
}

// The request the provider's own translator builds from: no tools, no tool choice, and the domain
// rules as a sentence after the last user message's text.
function searchRequest(request) {
  const { web_search: rules, tools, tool_choice, ...rest } = request;
  const note = rulesNote(rules);
  if (!note) return { ...rest, tools: [] };
  const messages = (Array.isArray(rest.messages) ? rest.messages : []).map((m) => ({ ...m }));
  const at = messages.findLastIndex((m) => isObject(m) && m.role === "user");
  if (at >= 0) {
    const content = isString(messages[at].content) ? [{ type: "text", text: messages[at].content }] : Array.isArray(messages[at].content) ? [...messages[at].content] : [];
    messages[at].content = [...content, { type: "text", text: note }];
  }
  return { ...rest, messages, tools: [] };
}

// The model's lowest effort the seam would pick with thinking off.
const searchEffort = (entry) => (isObject(entry) && Array.isArray(entry.effortLevels) ? resolveEffort({ thinking: { type: "disabled" } }, entry) : undefined);

// ---------------------------------------------------------------------------------------------
// SSE framing for the collectors (the base decoders keep their own): events end on a blank line,
// LF, CRLF or CR end a line, `data:` lines are joined with LF.

function sseData(onEvent) {
  let buffer = "", name = "", data = [];
  const dispatch = () => {
    if (data.length) onEvent(name, data.join("\n"));
    name = "";
    data = [];
  };
  const line = (text) => {
    if (text === "") return dispatch();
    const colon = text.indexOf(":");
    if (colon === 0) return;
    const field = colon < 0 ? text : text.slice(0, colon);
    const value = colon < 0 ? "" : text.slice(colon + 1).replace(/^ /, "");
    if (field === "data") data.push(value);
    else if (field === "event") name = value;
  };
  return {
    push(text) {
      buffer += text;
      const re = /\r\n|\r|\n/g;
      let pos = 0, m;
      while ((m = re.exec(buffer))) {
        if (m[0] === "\r" && m.index === buffer.length - 1) break;
        line(buffer.slice(pos, m.index));
        pos = re.lastIndex;
      }
      buffer = buffer.slice(pos);
    },
    end() {
      if (buffer !== "") line(buffer.replace(/\r$/, ""));
      buffer = "";
      dispatch();
    },
  };
}

const parseJson = (data) => {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
};

// What a search reply gave: its queries in order, its links (unique by url, in order), its text.
function findings() {
  const queries = [], links = new Map(), texts = new Map();
  return {
    query(q) {
      if (nonEmpty(q) && !queries.includes(q.trim())) queries.push(q.trim());
    },
    link(url, title) {
      if (!nonEmpty(url) || links.has(url)) return;
      links.set(url, { title: nonEmpty(title) ? title : url, url });
    },
    // A text part by its key; a later full text for the key replaces the deltas.
    append(key, text) {
      if (isString(text)) texts.set(key, (texts.get(key) ?? "") + text);
    },
    replace(key, text) {
      if (isString(text)) texts.set(key, text);
    },
    result: () => ({ queries: [...queries], links: [...links.values()], text: [...texts.values()].join("") }),
  };
}

// The Responses stream: web_search_call items, output text and its url_citation annotations.
function openaiCollector() {
  const found = findings();
  const keyOf = (e) => `${String(e.output_index ?? 0).padStart(6, "0")}:${String(e.content_index ?? 0).padStart(6, "0")}`;
  const annotations = (list) => {
    for (const a of Array.isArray(list) ? list : []) if (isObject(a) && a.type === "url_citation") found.link(a.url, a.title);
  };
  const searchCall = (item) => {
    const action = isObject(item.action) ? item.action : {};
    found.query(action.query);
    for (const q of Array.isArray(action.queries) ? action.queries : []) found.query(q);
    for (const s of Array.isArray(action.sources) ? action.sources : []) if (isObject(s)) found.link(s.url, s.title);
  };
  const reader = sseData((name, data) => {
    const e = parseJson(data);
    if (!isObject(e)) return;
    const type = isString(e.type) ? e.type : name;
    const item = isObject(e.item) ? e.item : null;
    if ((type === "response.output_item.added" || type === "response.output_item.done") && item?.type === "web_search_call") searchCall(item);
    else if (type === "response.output_text.delta") found.append(keyOf(e), e.delta);
    else if (type === "response.output_text.annotation.added" && isObject(e.annotation)) annotations([e.annotation]);
    else if (type === "response.output_item.done" && item?.type === "message") {
      (Array.isArray(item.content) ? item.content : []).forEach((part, i) => {
        if (!isObject(part) || part.type !== "output_text") return;
        found.replace(keyOf({ output_index: e.output_index, content_index: i }), part.text);
        annotations(part.annotations);
      });
    }
  });
  return { push: (text) => reader.push(text), end: () => reader.end(), result: () => found.result() };
}

// The Code Assist stream: the answer's text (thoughts left out) and the grounding metadata.
function geminiCollector() {
  const found = findings();
  const reader = sseData((_name, data) => {
    const event = parseJson(data);
    if (!isObject(event)) return;
    const response = isObject(event.response) ? event.response : event;
    const candidate = Array.isArray(response.candidates) ? response.candidates.find(isObject) : null;
    if (!candidate) return;
    const parts = isObject(candidate.content) && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
    for (const part of parts) if (isObject(part) && part.thought !== true && isString(part.text)) found.append("text", part.text);
    const grounding = isObject(candidate.groundingMetadata) ? candidate.groundingMetadata : null;
    if (!grounding) return;
    for (const q of Array.isArray(grounding.webSearchQueries) ? grounding.webSearchQueries : []) found.query(q);
    for (const chunk of Array.isArray(grounding.groundingChunks) ? grounding.groundingChunks : []) if (isObject(chunk?.web)) found.link(chunk.web.uri, chunk.web.title);
  });
  return { push: (text) => reader.push(text), end: () => reader.end(), result: () => found.result() };
}

// ---------------------------------------------------------------------------------------------
// The requests.

function openaiBuild(request, ctx, translator) {
  const built = translator.buildRequest(searchRequest(request), { ...ctx, effort: searchEffort(ctx?.entry) ?? ctx?.effort });
  const body = JSON.parse(built.body);
  // Codex's live mode on the same backend: external_web_access true searches the live web (false
  // is its cached index). tool_choice "auto" is all Codex ever sends; the prompt asks for a search.
  const allowed = [...new Set((request.web_search?.allowed_domains ?? []).map(normalDomain).filter(Boolean))];
  body.tools = [{ type: SEARCH_TOOL_NAME, external_web_access: true, ...(allowed.length && { filters: { allowed_domains: allowed } }) }];
  body.tool_choice = "auto";
  return { ...built, body: JSON.stringify(body) };
}

function geminiBuild(request, ctx, translator) {
  const built = translator.buildRequest(searchRequest(request), { ...ctx, effort: searchEffort(ctx?.entry) ?? ctx?.effort });
  const body = JSON.parse(built.body);
  const { contents, systemInstruction, tools, ...rest } = isObject(body.request) ? body.request : {};
  body.request = { contents, ...(systemInstruction !== undefined && { systemInstruction }), tools: [{ googleSearch: {} }], ...rest };
  return { ...built, body: JSON.stringify(body) };
}

const SHAPES = {
  openai: { build: openaiBuild, collector: openaiCollector },
  google: { build: geminiBuild, collector: geminiCollector },
};

// Whether a provider has a search of its own here.
export const searchesNatively = (provider) => Object.hasOwn(SHAPES, provider);

// ---------------------------------------------------------------------------------------------
// The reply.

const hex = () => randomBytes(12).toString("hex");

// The provider events of a finished search: a server_tool_use per query (the requested query
// when the reply named none), one web_search_tool_result with the links that pass the domain
// rules, then the text.
export function searchBlocks(provider, { queries, links, text }, { query, rules } = {}) {
  const tag = providerInfo(provider).idTag;
  const asked = queries.length ? queries : [nonEmpty(query) ? query : ""];
  const events = [];
  let index = 0, id = null;
  for (const q of asked) {
    id = `srvtoolu_${tag}_${hex()}`;
    events.push(
      { type: "content_block_start", index, content_block: { type: "server_tool_use", id, name: SEARCH_TOOL_NAME, input: {} } },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify({ query: q }) } },
      { type: "content_block_stop", index },
    );
    index += 1;
  }
  const content = links.filter((link) => keepLink(link, rules)).map((link) => ({ type: "web_search_result", title: link.title, url: link.url }));
  events.push({ type: "content_block_start", index, content_block: { type: "web_search_tool_result", tool_use_id: id, content } }, { type: "content_block_stop", index });
  index += 1;
  if (nonEmpty(text)) {
    events.push(
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index, delta: { type: "text_delta", text: text.trim() } },
      { type: "content_block_stop", index },
    );
  }
  return events;
}

// Stops that end a search with its findings; a skip or a retry goes to the fetch as it is, with
// nothing written, so its own rules (a follow-up, one retry) apply to an empty reply.
const ANSWERED = new Set(["end_turn", "tool_use", "max_tokens"]);

// The base decoder decides how the reply ends (its failures, its finish and its usage); the
// collector reads the same text for the findings. Nothing goes out before the finish.
function searchDecoder(provider, shape, base, asked) {
  const collector = shape.collector();
  const take = (events) => {
    const out = [];
    for (const event of events) {
      if (event.type === "failure") out.push(event);
      else if (event.type === "finish") {
        if (!ANSWERED.has(event.stop?.kind)) out.push(event);
        else out.push(...searchBlocks(provider, collector.result(), asked), { ...event, stop: event.stop.kind === "tool_use" ? { kind: "end_turn" } : event.stop });
      }
    }
    return out;
  };
  return {
    push(text) {
      collector.push(isString(text) ? text : "");
      return take(base.push(text));
    },
    end() {
      collector.end();
      return take(base.end());
    },
  };
}

// `translator` with search requests (`request.web_search`) turned into the provider's own search.
// Every other request, and every error reply, is the translator's own. A provider with no search
// of its own refuses a search request.
export function withNativeSearch(provider, translator) {
  const shape = SHAPES[provider] ?? null;
  const asked = new WeakMap(); // the context buildRequest got -> { query, rules }; decoder gets it back
  return Object.freeze({
    base: translator,
    buildRequest(request, ctx) {
      if (!isObject(request) || !isObject(request.web_search)) return translator.buildRequest(request, ctx);
      if (!shape) throw new Error(`${providerInfo(provider).name} has no web search of its own`);
      if (isObject(ctx)) asked.set(ctx, { query: requestedQuery(request), rules: request.web_search });
      return shape.build(request, ctx, translator);
    },
    decoder(ctx) {
      const base = translator.decoder(ctx);
      return isObject(ctx) && asked.has(ctx) ? searchDecoder(provider, shape, base, asked.get(ctx)) : base;
    },
    classifyError: (reply) => translator.classifyError(reply),
  });
}
