import "./support/gemini-env.js";
// Native web search for a registry model (meow-provider-search.js): WebSearch's inner request, as
// the seam passes it (a `web_search` server tool with its domain rules), becomes OpenAI's
// `web_search` tool on the Responses endpoint or Google Search grounding on Code Assist, and the
// reply comes back as the server_tool_use, web_search_tool_result and text blocks upstream's
// WebSearch formats. The replies are fakes in the shape the public docs and Codex's and
// gemini-cli's parsers give: a success with citations, an empty result and a failure for each
// provider, then the whole path through the provider fetch. No tree, no binary, no network.
import { beforeEach, describe, expect, test } from "bun:test";
import { GEMINI_USER_AGENT } from "../customize/added/src/meow-gemini-api.js";
import { geminiTranslator } from "../customize/added/src/meow-gemini-wire.js";
import { _resetRegistry, registryEntry } from "../customize/added/src/meow-models.js";
import { openaiTranslator } from "../customize/added/src/meow-openai-wire.js";
import { _resetProviderState, createProviderFetch, registerProvider } from "../customize/added/src/meow-provider-fetch.js";
import {
  SEARCH_QUERY_SOURCE, keepLink, requestedQuery, searchFailure, searchStreamKey, searchesNatively, withNativeSearch,
} from "../customize/added/src/meow-provider-search.js";
import { foldEvents, sanitizeInbound, webSearchOf } from "../customize/added/src/meow-provider-seam.js";
import { fakeTranslator } from "../customize/added/src/meow-fake-wire.js";
import { MSG_URL, geminiReply, post } from "./support/fake-provider.js";
import { configDir, seedGoogle } from "./support/gemini-env.js";
import { cleanProviders, seedOpenAI } from "./support/openai-env.js";
import { oaCompleted, oaFailed, oaStream } from "./support/openai-stream.js";
import { geminiSearchSse, grounding, oaCitedText, oaSearchCall as searchCall } from "./support/search-replies.js";

const QUERY = "meowcode release notes";
// WebSearch's inner request as upstream sends it (agent/tasks/task-registry.js): its system line,
// the one user message, the server tool forced, thinking off.
const inbound = (model, { allowed, blocked } = {}) => ({
  model, stream: true, max_tokens: 32000, thinking: { type: "disabled" },
  system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=1" }, { type: "text", text: "You run a web search for another model. Search once, then reply with a brief summary of the results." }],
  messages: [{ role: "user", content: `Perform a web search for the query: ${QUERY}` }],
  tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8, ...(allowed && { allowed_domains: allowed }), ...(blocked && { blocked_domains: blocked }) }],
  tool_choice: { type: "tool", name: "web_search" },
});

const sanitized = (model, rules) => sanitizeInbound(inbound(model, rules)).request;
const ctxFor = (model, over = {}) => ({ model, entry: registryEntry(model), effort: "high", cacheKey: "key-1", token: "tok-1", wire: { project: "proj-test" }, replay: { dropReasoning: false, skipSignatures: false }, report: { dropped: [] }, ...over });

// Feed `text` through a translator's decoder in chunks of `size` characters.
function decode(translator, ctx, text, size = 37) {
  const d = translator.decoder(ctx);
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(...d.push(text.slice(i, i + size)));
  out.push(...d.end());
  return out;
}

// The blocks a decoded search gives, folded as the fetch folds them (indices taken as they come).
function blocks(events) {
  const body = events.filter((e) => e.type.startsWith("content_block"));
  return foldEvents([{ type: "message_start", message: { usage: {} } }, ...body]).content.map((b) => {
    if (b.type === "server_tool_use" || b.type === "web_search_tool_result") return { ...b, id: b.id && "<id>", tool_use_id: b.tool_use_id && "<id>" };
    return b;
  });
}

// ---- OpenAI: Responses SSE with web_search_call items and url_citation annotations -----------

const oaSearchCall = (over = {}) => searchCall({ query: QUERY, ...over });

const CITED = [
  { url: "https://example.com/notes", title: "Release notes" },
  { url: "https://docs.example.org/changes", title: "Changes" },
  { url: "https://example.com/notes", title: "Release notes (again)" },
];

const openai = withNativeSearch("openai", openaiTranslator);
const gemini = withNativeSearch("google", geminiTranslator);

beforeEach(() => {
  cleanProviders();
  seedOpenAI(configDir);
  seedGoogle(configDir);
  _resetRegistry();
  _resetProviderState();
});

describe("the seam and the rules", () => {
  test("the seam passes the server tool's domain rules as `web_search` and still drops the tool", () => {
    const { request, report } = sanitizeInbound(inbound("gpt-6.2-sol", { allowed: ["example.com", ""], blocked: undefined }));
    expect(request.web_search).toEqual({ allowed_domains: ["example.com"], blocked_domains: [] });
    expect(request.tools).toEqual([]);
    expect(report.dropped).toContain("tool:web_search_20250305");
    expect(webSearchOf([{ name: "Read", input_schema: {} }])).toBeNull();
    expect(sanitizeInbound({ model: "m", messages: [], tools: [{ name: "Read", input_schema: {} }] }).request).not.toHaveProperty("web_search");
  });

  test("domain rules: subdomains match, www is ignored, a Gemini redirect link goes by its title", () => {
    const link = (url, title = url) => ({ url, title });
    expect(keepLink(link("https://docs.example.com/a"), { allowed_domains: ["example.com"] })).toBe(true);
    expect(keepLink(link("https://www.example.com/a"), { allowed_domains: ["https://example.com/"] })).toBe(true);
    expect(keepLink(link("https://notexample.com/a"), { allowed_domains: ["example.com"] })).toBe(false);
    expect(keepLink(link("https://example.com/a"), { blocked_domains: ["example.com"] })).toBe(false);
    expect(keepLink(link("https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", "example.com"), { blocked_domains: ["example.com"] })).toBe(false);
    expect(keepLink(link("https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", "other.org"), { blocked_domains: ["example.com"] })).toBe(true);
  });

  test("the query upstream asked for, the failure text, the search's own monitor stream", () => {
    expect(requestedQuery(sanitized("gpt-6.2-sol"))).toBe(QUERY);
    expect(searchFailure("gpt-6.2-sol", "OpenAI is unavailable right now: busy")).toBe("OpenAI web search with gpt-6.2-sol failed: OpenAI is unavailable right now: busy");
    expect(searchFailure("gemini-4-neon", "quota")).toBe("Google web search with gemini-4-neon failed: quota");
    expect(searchFailure("claude-opus-5-5", "overloaded")).toBe("overloaded");
    expect(searchFailure(undefined, "x")).toBe("x");
    expect(searchStreamKey(SEARCH_QUERY_SOURCE, "agent-1")).toBe("agent-1:web_search");
    expect(searchStreamKey("repl_main_thread", "agent-1")).toBe("agent-1");
    expect([searchesNatively("openai"), searchesNatively("google"), searchesNatively("fake")]).toEqual([true, true, false]);
  });

  test("a provider with no search of its own refuses the search, and serves every other request", () => {
    const fake = withNativeSearch("fake", fakeTranslator);
    expect(() => fake.buildRequest(sanitized("fake-sol"), ctxFor("fake-sol"))).toThrow("Fake provider has no web search of its own");
    const plain = { model: "fake-sol", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [] };
    expect(fake.buildRequest(plain, ctxFor("fake-sol"))).toEqual(fakeTranslator.buildRequest(plain, ctxFor("fake-sol")));
  });
});

describe("openai", () => {
  test("the request: the web_search tool on the same endpoint and headers, at the lowest effort, nothing else", () => {
    const ctx = ctxFor("gpt-6.2-sol");
    const built = openai.buildRequest(sanitized("gpt-6.2-sol", { allowed: ["example.com"] }), ctx);
    const plain = openaiTranslator.buildRequest({ model: "gpt-6.2-sol", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }, ctx);
    expect(built.url).toBe(plain.url);
    expect(built.headers).toEqual(plain.headers);
    const body = JSON.parse(built.body);
    expect(body.tools).toEqual([{ type: "web_search", external_web_access: true, filters: { allowed_domains: ["example.com"] } }]);
    expect(body.tool_choice).toBe("auto");
    expect(body).not.toHaveProperty("parallel_tool_calls");
    // no allowed domains, no filters; blocked domains are never a tool field
    const open = JSON.parse(openai.buildRequest(sanitized("gpt-6.2-sol", { blocked: ["spam.example"] }), ctxFor("gpt-6.2-sol")).body);
    expect(open.tools).toEqual([{ type: "web_search", external_web_access: true }]);
    expect(body.reasoning.effort).toBe("low");
    expect([body.model, body.store, body.stream]).toEqual(["gpt-6.2-sol", false, true]);
    expect(body.instructions).not.toContain("x-anthropic-billing-header");
    expect(body.input).toEqual([{ role: "user", content: [
      { type: "input_text", text: `Perform a web search for the query: ${QUERY}` },
      { type: "input_text", text: "Only use results from these domains: example.com." },
    ] }]);
  });

  test("any other request is the translator's own", () => {
    const request = { model: "gpt-6.2-sol", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [{ name: "Read", input_schema: { type: "object" } }] };
    expect(openai.buildRequest(request, ctxFor("gpt-6.2-sol"))).toEqual(openaiTranslator.buildRequest(request, ctxFor("gpt-6.2-sol")));
    const ctx = ctxFor("gpt-6.2-sol");
    openai.buildRequest(request, ctx);
    const text = oaStream(oaCitedText("plain answer", []), oaCompleted({ input: 10, output: 2 }));
    expect(decode(openai, ctx, text)).toEqual(decode(openaiTranslator, ctx, text));
  });

  test("a search with citations: one server_tool_use per search, the cited links once each, the text, the usage", () => {
    const ctx = ctxFor("gpt-6.2-sol");
    openai.buildRequest(sanitized("gpt-6.2-sol"), ctx);
    const text = oaStream(oaSearchCall(), oaSearchCall({ id: "ws_2", query: "meowcode changelog", outputIndex: 1 }), oaCitedText("Two sources describe the release.", CITED, { outputIndex: 2 }), oaCompleted({ input: 1200, cached: 200, output: 80 }));
    const events = decode(openai, ctx, text);
    expect(events.at(-1)).toEqual({ type: "finish", stop: { kind: "end_turn" }, usage: { input_tokens: 1000, output_tokens: 80, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 } });
    expect(blocks(events)).toEqual([
      { type: "server_tool_use", id: "<id>", name: "web_search", input: { query: QUERY } },
      { type: "server_tool_use", id: "<id>", name: "web_search", input: { query: "meowcode changelog" } },
      { type: "web_search_tool_result", tool_use_id: "<id>", content: [
        { type: "web_search_result", title: "Release notes", url: "https://example.com/notes" },
        { type: "web_search_result", title: "Changes", url: "https://docs.example.org/changes" },
      ] },
      { type: "text", text: "Two sources describe the release." },
    ]);
    // the result belongs to the last search, and every id names this provider
    const uses = events.filter((e) => e.type === "content_block_start" && e.content_block.type === "server_tool_use").map((e) => e.content_block.id);
    const result = events.find((e) => e.type === "content_block_start" && e.content_block.type === "web_search_tool_result").content_block;
    expect(result.tool_use_id).toBe(uses.at(-1));
    for (const id of uses) expect(id).toMatch(/^srvtoolu_oa_[0-9a-f]{24}$/);
  });

  test("the domain rules leave out what they exclude", () => {
    const ctx = ctxFor("gpt-6.2-sol");
    openai.buildRequest(sanitized("gpt-6.2-sol", { blocked: ["example.org"] }), ctx);
    const events = decode(openai, ctx, oaStream(oaSearchCall(), oaCitedText("Answer.", CITED), oaCompleted()));
    expect(blocks(events).find((b) => b.type === "web_search_tool_result").content.map((l) => l.url)).toEqual(["https://example.com/notes"]);
  });

  test("an empty result: the search and an empty result block, no text", () => {
    const ctx = ctxFor("gpt-6.2-sol");
    openai.buildRequest(sanitized("gpt-6.2-sol"), ctx);
    const events = decode(openai, ctx, oaStream(oaSearchCall(), oaCompleted({ input: 300, output: 4 })));
    expect(blocks(events)).toEqual([
      { type: "server_tool_use", id: "<id>", name: "web_search", input: { query: QUERY } },
      { type: "web_search_tool_result", tool_use_id: "<id>", content: [] },
    ]);
    expect(events.at(-1).type).toBe("finish");
  });

  test("a reply that never searched still names the query asked for", () => {
    const ctx = ctxFor("gpt-6.2-sol");
    openai.buildRequest(sanitized("gpt-6.2-sol"), ctx);
    const events = decode(openai, ctx, oaStream(oaCitedText("No search needed.", []), oaCompleted()));
    expect(blocks(events)[0]).toEqual({ type: "server_tool_use", id: "<id>", name: "web_search", input: { query: QUERY } });
  });

  test("a failure: the provider's failure and nothing else", () => {
    const ctx = ctxFor("gpt-6.2-sol");
    openai.buildRequest(sanitized("gpt-6.2-sol"), ctx);
    const events = decode(openai, ctx, oaStream(oaSearchCall(), oaFailed("server_error", "web search is unavailable")));
    expect(events).toEqual([{ type: "failure", failure: { kind: "retryable", code: "server_error", type: "invalid_request_error", message: "web search is unavailable" } }]);
    expect(openai.classifyError({ status: 400, text: JSON.stringify({ error: { message: "Tool web_search is not supported", type: "invalid_request_error", code: null } }) }))
      .toEqual(openaiTranslator.classifyError({ status: 400, text: JSON.stringify({ error: { message: "Tool web_search is not supported", type: "invalid_request_error", code: null } }) }));
  });
});

// ---- Google: Code Assist SSE with groundingMetadata -----------------------------------------

const REDIRECT = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";


describe("google", () => {
  test("the request: googleSearch only, the envelope and wire id of every Gemini request, at the lowest effort", () => {
    const ctx = ctxFor("gemini-4-neon");
    const built = gemini.buildRequest(sanitized("gemini-4-neon", { blocked: ["example.org"] }), ctx);
    const plain = geminiTranslator.buildRequest({ model: "gemini-4-neon", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }, ctx);
    expect(built.url).toBe(plain.url);
    expect(built.headers).toEqual(plain.headers);
    expect(built.headers["user-agent"]).toBe(GEMINI_USER_AGENT);
    const body = JSON.parse(built.body);
    expect(Object.keys(body)).toEqual(["project", "model", "request"]);
    expect([body.project, body.model]).toEqual(["proj-test", "gemini-4-neon-low"]);
    expect(Object.keys(body.request)).toEqual(["contents", "systemInstruction", "tools", "generationConfig"]);
    expect(body.request.tools).toEqual([{ googleSearch: {} }]);
    expect(body.request.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
    const texts = body.request.contents.flatMap((c) => c.parts.map((p) => p.text));
    expect(texts.at(-2)).toBe(`Perform a web search for the query: ${QUERY}`);
    expect(texts.at(-1)).toBe("Never use results from these domains: example.org.");
    expect(JSON.stringify(body)).not.toContain("functionDeclarations");
  });

  test("a search with citations: the queries, the grounding links once each, the text without thoughts, the usage", () => {
    const ctx = ctxFor("gemini-4-neon");
    gemini.buildRequest(sanitized("gemini-4-neon"), ctx);
    const text = geminiSearchSse([{ text: "thinking about it", thought: true }, { text: "The release " }, { text: "shipped on Monday." }, { text: "", thoughtSignature: "SIG" }], {
      metadata: grounding([QUERY, "meowcode monday"], [[`${REDIRECT}a`, "example.com"], [`${REDIRECT}b`, "news.example.org"], [`${REDIRECT}a`, "example.com"]]),
    });
    const events = decode(gemini, ctx, text, 53);
    expect(events.at(-1)).toEqual({ type: "finish", stop: { kind: "end_turn" }, usage: { input_tokens: 400, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    expect(blocks(events)).toEqual([
      { type: "server_tool_use", id: "<id>", name: "web_search", input: { query: QUERY } },
      { type: "server_tool_use", id: "<id>", name: "web_search", input: { query: "meowcode monday" } },
      { type: "web_search_tool_result", tool_use_id: "<id>", content: [
        { type: "web_search_result", title: "example.com", url: `${REDIRECT}a` },
        { type: "web_search_result", title: "news.example.org", url: `${REDIRECT}b` },
      ] },
      { type: "text", text: "The release shipped on Monday." },
    ]);
    for (const e of events.filter((x) => x.type === "content_block_start" && x.content_block.type === "server_tool_use")) expect(e.content_block.id).toMatch(/^srvtoolu_gg_/);
  });

  test("an empty result: the query asked for and an empty result block", () => {
    const ctx = ctxFor("gemini-4-neon");
    gemini.buildRequest(sanitized("gemini-4-neon"), ctx);
    const events = decode(gemini, ctx, geminiSearchSse([{ text: "" }]));
    expect(blocks(events)).toEqual([
      { type: "server_tool_use", id: "<id>", name: "web_search", input: { query: QUERY } },
      { type: "web_search_tool_result", tool_use_id: "<id>", content: [] },
    ]);
  });

  test("a failure: Google's failure and nothing else; a safety stop goes to the fetch as it is", () => {
    const ctx = ctxFor("gemini-4-neon");
    gemini.buildRequest(sanitized("gemini-4-neon"), ctx);
    const error = `data: ${JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted" } })}\r\n\r\n`;
    const failed = decode(gemini, ctx, error);
    expect(failed.length).toBe(1);
    expect(failed[0].type).toBe("failure");
    const ctx2 = ctxFor("gemini-4-neon");
    gemini.buildRequest(sanitized("gemini-4-neon"), ctx2);
    expect(decode(gemini, ctx2, geminiSearchSse([{ text: "" }], { finish: "SAFETY" }))).toEqual([{ type: "finish", stop: { kind: "skip", reason: "SAFETY" }, usage: expect.any(Object) }]);
  });
});

// ---- through the provider fetch --------------------------------------------------------------

describe("through the provider fetch", () => {
  const auth = (over = {}) => ({ token: async () => "tok-1", refresh: async () => false, ...over });
  // A fetch for `provider` whose transport records each request and answers `reply(n)`.
  function fetchFor(provider, model, translator, reply, authOver) {
    const sent = [];
    registerProvider(provider, { translator, auth: auth(authOver) });
    const f = createProviderFetch({ provider, model, cacheKey: "key-1", streamKey: "agent-1:web_search" }, {
      timeScale: 0.001, sleep: async () => {},
      transport: async (url, init) => {
        sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return reply(sent.length);
      },
    });
    return { f, sent };
  }
  const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });

  test("a GPT search folds into the blocks WebSearch reads", async () => {
    const { f, sent } = fetchFor("openai", "gpt-6.2-sol", openai, () => sse(oaStream(oaSearchCall(), oaCitedText("Cited answer.", CITED), oaCompleted({ input: 500, output: 30 }))));
    const res = await f(MSG_URL, post({ ...inbound("gpt-6.2-sol"), stream: false }));
    expect(res.status).toBe(200);
    const message = await res.json();
    expect(message.content.map((b) => b.type)).toEqual(["server_tool_use", "web_search_tool_result", "text"]);
    expect(message.content[1].content.map((l) => l.url)).toEqual(["https://example.com/notes", "https://docs.example.org/changes"]);
    expect(message.usage).toMatchObject({ input_tokens: 500, output_tokens: 30 });
    expect(message.usage).not.toHaveProperty("server_tool_use");                 // the provider's tokens only, counted once
    expect(sent.length).toBe(1);
    expect(sent[0].body.tools).toEqual([{ type: "web_search", external_web_access: true }]);
  });

  test("a Gemini search folds into the same blocks", async () => {
    const { f, sent } = fetchFor("google", "gemini-4-neon", gemini, () => sse(geminiSearchSse([{ text: "Grounded." }], { metadata: grounding([QUERY], [[`${REDIRECT}a`, "example.com"]]) })), { wire: () => ({ project: "proj-test" }) });
    const message = await (await f(MSG_URL, post({ ...inbound("gemini-4-neon"), stream: false }))).json();
    expect(message.content.map((b) => b.type)).toEqual(["server_tool_use", "web_search_tool_result", "text"]);
    expect(message.content[1].content).toEqual([{ type: "web_search_result", title: "example.com", url: `${REDIRECT}a` }]);
    expect(sent[0].body.request.tools).toEqual([{ googleSearch: {} }]);
  });

  test("an empty result is one request, not an empty reply sent again", async () => {
    const { f, sent } = fetchFor("google", "gemini-4-neon", gemini, () => sse(geminiReply([{ text: "" }]).raw.join("")), { wire: () => ({ project: "proj-test" }) });
    const message = await (await f(MSG_URL, post({ ...inbound("gemini-4-neon"), stream: false }))).json();
    expect(message.content.map((b) => b.type)).toEqual(["server_tool_use", "web_search_tool_result"]);
    expect(sent.length).toBe(1);
  });

  test("a refused search is a marked provider error, with the provider's reason", async () => {
    const body = JSON.stringify({ error: { message: "Tool 'web_search' is not supported with this model.", type: "invalid_request_error", param: "tools", code: null } });
    const { f } = fetchFor("openai", "gpt-6.2-sol", openai, () => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
    const res = await f(MSG_URL, post(inbound("gpt-6.2-sol")));
    expect(res.status).toBe(422);
    const error = (await res.json()).error;
    expect(error.meow_provider).toEqual({ provider: "openai", kind: "terminal", code: null });
    expect(error.message).toBe("Tool 'web_search' is not supported with this model. (param: tools)");
  });

  test("a provider with no search of its own fails the search, naming itself", async () => {
    const fake = withNativeSearch("fake", fakeTranslator);
    const { f, sent } = fetchFor("fake", "fake-sol", fake, () => sse(""));
    const res = await f(MSG_URL, post(inbound("fake-sol")));
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toContain("Fake provider has no web search of its own");
    expect(sent).toEqual([]);
  });
});
