import "./support/openai-env.js";
// The GPT prompt cache monitor (meow-cache-monitor.js, spec section 6 (b), (c)): how a request
// relates to its stream's previous one, the two-misses-in-a-row warning (once per process), the
// summary, the provider fetch's record of every finished request (a skipped stop's follow-up
// excepted) and the loop's rows. The fetch cases run against the local fake OpenAI
// (test/support/fake-openai.js) with Task 7's set-up; nothing reaches the real OpenAI or the real
// config directory.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cleanProviders, configDir, dirLock, seedOpenAI } from "./support/openai-env.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { oaCompleted, oaIncomplete, oaStream, oaText } from "./support/openai-stream.js";
import { MSG_URL, post, sseEvents, user } from "./support/fake-provider.js";
import { _resetRegistry } from "../customize/added/src/meow-models.js";
import { createOpenAIAuth } from "../customize/added/src/meow-openai-auth.js";
import { openaiTranslator } from "../customize/added/src/meow-openai-wire.js";
import { _resetProviderState, createProviderFetch, registerProvider } from "../customize/added/src/meow-provider-fetch.js";
import {
  GEMINI_MISS_WARNING, GEMINI_RULE, MAX_STREAMS, MISS_WARNING, OPENAI_RULE, cacheMonitor, cacheSummary, classifyRequest, createCacheMonitor,
  geminiCacheMonitor, geminiCacheSummary, geminiRequestView, queueProviderNotice, requestView, takeProviderNotices,
} from "../customize/added/src/meow-cache-monitor.js";

const SRC = process.env.MEOWCODE_SRC ? path.resolve(process.env.MEOWCODE_SRC) : null;

const B = (items, over = {}) => JSON.stringify({ model: "gpt-6.2-sol", instructions: "I", input: items, tools: [{ type: "namespace" }], reasoning: { effort: "medium", summary: "auto" }, ...over });
const u = (input, cached) => ({ input_tokens: input - cached, cache_read_input_tokens: cached, output_tokens: 1, cache_creation_input_tokens: 0 });
const v = (items, over) => requestView(B(items, over));
const sha = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

describe("the monitor", () => {
  test("requestView", () => {
    const T = [{ type: "namespace", name: "meowcode", tools: [{ type: "function", name: "Read" }, { type: "function", name: "Bash" }] }, { type: "function", name: "Agent" }];
    expect(requestView(B(["a", { role: "user" }], { tools: T }))).toEqual({
      model: "gpt-6.2-sol", effort: "medium", tools: sha(T), toolNames: ["Agent", "Bash", "Read", "namespace:meowcode"].sort(),
      instructions: sha("I"), items: [sha("a"), sha({ role: "user" })],
    });
    for (const bad of ["not json", "", "[1]", "null", undefined, null, 42]) expect(requestView(bad)).toBeNull();
  });
  test("classifyRequest", () => {
    expect(classifyRequest(null, v(["a"]))).toBe("first");
    expect(classifyRequest(v(["a"]), v(["a", "b"]))).toBe("extends");
    expect(classifyRequest(v(["a"]), v(["a", "b"], { instructions: "J" }))).toBe("rewrite");
    expect(classifyRequest(v(["a"]), v(["a", "b"], { reasoning: { effort: "high", summary: "auto" } }))).toBe("exception");
    expect(classifyRequest(v(["a"]), v(["a"], { model: "gpt-6-luna" }))).toBe("exception");
    expect(classifyRequest(v(["a"]), v(["a"], { tools: [] }))).toBe("exception");                       // a tool dropped
    const T = (...names) => [{ type: "namespace", name: "meowcode", tools: names.map((name) => ({ type: "function", name })) }];
    expect(classifyRequest(v(["a"], { tools: T("Read", "Bash") }), v(["a", "b"], { tools: T("Bash", "Read") }))).toBe("rewrite");   // reordered: counted
    expect(classifyRequest(v(["a"], { tools: T("Read") }), v(["a", "b"], { tools: T("Read", "mcp__x__y") }))).toBe("exception");   // an MCP tool connected
    expect(classifyRequest(v(["a", "b", "c"]), v(["s", "x"]))).toBe("exception");                // compaction
    expect(classifyRequest(v(["a", "b", "c"]), v(["a", "x"]))).toBe("exception");                // /rewind
    expect(classifyRequest(v(["a", "b"]), v(["a", "B", "c"]))).toBe("rewrite");                  // a rewritten earlier item
  });
  test("two misses in a row warn once per process; one miss never does", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b"]), usage: u(11000, 100) });       // miss 1
    expect(m.takeNotices()).toEqual([]);
    m.record({ cacheKey: "k", body: B(["a", "b", "c"]), usage: u(12000, 10000) }); // hit: streak resets
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d"]), usage: u(13000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e"]), usage: u(14000, 0) });
    const [row, ...rest] = m.takeNotices();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ type: "system", subtype: "informational", level: "warning", isMeta: false, content: "GPT prompt cache missed twice in a row; this session is using more of your ChatGPT plan than it should." });
    expect(row.content).toBe(MISS_WARNING);
    expect(Object.keys(row).sort()).toEqual(["content", "isMeta", "level", "subtype", "timestamp", "type", "uuid"]);
    expect(new Date(row.timestamp).toISOString()).toBe(row.timestamp);
    expect(row.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e", "f"]), usage: u(15000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e", "f", "g"]), usage: u(16000, 0) });
    expect(m.takeNotices()).toEqual([]);
  });
  test("a miss is less than half the previous input read from the cache", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b"]), usage: u(11000, 5000) });      // exactly half: a hit
    m.record({ cacheKey: "k", body: B(["a", "b", "c"]), usage: u(12000, 5499) }); // under 11000 / 2: miss 1
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d"]), usage: u(13000, 6000) }); // exactly 12000 / 2: a hit
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e"]), usage: u(14000, 6499) }); // under 13000 / 2: miss 1
    expect(m.takeNotices()).toEqual([]);
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e"], { instructions: "J" }), usage: u(14000, 0) }); // a rewrite counts: miss 2
    expect(m.takeNotices().length).toBe(1);
  });
  test("an exception never counts, and the request after it neither", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b"], { reasoning: { effort: "high", summary: "auto" } }), usage: u(11000, 0) });
    m.record({ cacheKey: "k", body: B(["s"]), usage: u(3000, 0) });               // compaction
    m.record({ cacheKey: "k", body: B(["s", "t"]), usage: u(3500, 0) });          // miss 1 only
    expect(m.takeNotices()).toEqual([]);
  });
  test("the view moves on at an exception: two misses extending it warn once", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    const high = { reasoning: { effort: "high", summary: "auto" } };
    m.record({ cacheKey: "k", body: B(["a", "b"], high), usage: u(11000, 0) });   // exception
    m.record({ cacheKey: "k", body: B(["a", "b", "c"], high), usage: u(12000, 0) }); // extends it: miss 1
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d"], high), usage: u(13000, 0) }); // miss 2
    expect(m.takeNotices().length).toBe(1);
  });
  test("a finish without usage is unmeasured: never a miss, never a reset", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b"]), usage: undefined });
    m.record({ cacheKey: "k", body: B(["a", "b", "c"]), usage: {} });
    expect(m.takeNotices()).toEqual([]);                                          // two usage-less finishes in a row
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d"]), usage: u(11000, 0) }); // miss 1, against the last measured input
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e"]), usage: { output_tokens: 3 } });
    expect(m.takeNotices()).toEqual([]);
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e", "f"]), usage: u(12000, 0) }); // miss 2: the streak survived
    expect(m.takeNotices().length).toBe(1);
    expect(m.summary()).toEqual({ requests: 6, keys: 1, inputTokens: 23000, cachedTokens: 0, hitRate: 0 });
  });
  test("an unmeasured finish still honours an exception", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b"]), usage: u(11000, 0) });         // miss 1
    m.record({ cacheKey: "k", body: B(["a", "b", "c"], { model: "gpt-6-luna" }), usage: undefined }); // a model switch, unmeasured
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d"], { model: "gpt-6-luna" }), usage: u(12000, 0) }); // no bar to miss against
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e"], { model: "gpt-6-luna" }), usage: u(13000, 0) }); // miss 1 on the new model
    expect(m.takeNotices()).toEqual([]);
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d", "e", "f"], { model: "gpt-6-luna" }), usage: u(14000, 0) }); // miss 2
    expect(m.takeNotices().length).toBe(1);
  });
  test("an unmeasured finish keeps the last measured input as the bar", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b"]), usage: u(11000, 0) });         // miss 1
    m.record({ cacheKey: "k", body: B(["a", "b", "c"]), usage: undefined });
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d"]), usage: u(12000, 5400) }); // under 11000 / 2: miss 2
    expect(m.takeNotices().length).toBe(1);
  });
  test(`at most ${MAX_STREAMS} streams: the least recently used goes and restarts as first`, () => {
    expect(MAX_STREAMS).toBe(64);
    const m = createCacheMonitor();
    for (let i = 0; i < 63; i++) m.record({ cacheKey: `s${i}`, body: B([`s${i}`]), usage: u(10000, 0) });
    m.record({ cacheKey: "s0", body: B(["s0", "x"]), usage: u(11000, 0) });       // s0 used again: miss 1, now most recent
    m.record({ cacheKey: "s63", body: B(["s63"]), usage: u(10000, 0) });          // the 64th: nothing evicted
    m.record({ cacheKey: "s64", body: B(["s64"]), usage: u(10000, 0) });          // the 65th evicts s1, not s0
    const before = m.summary();
    m.record({ cacheKey: "s1", body: B(["s1", "x"]), usage: u(11000, 0) });       // first again: not counted
    expect(m.summary()).toEqual({ ...before, requests: before.requests + 1, keys: 65 });
    m.record({ cacheKey: "s1", body: B(["s1", "x", "y"]), usage: u(12000, 0) });  // miss 1 only
    expect(m.takeNotices()).toEqual([]);
    m.record({ cacheKey: "s0", body: B(["s0", "x", "y"]), usage: u(12000, 0) });  // s0 kept its streak: miss 2
    expect(m.takeNotices().length).toBe(1);
    expect(m.summary().keys).toBe(65);
  });
  test("an exception resets a streak of one", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b"]), usage: u(11000, 0) });         // miss 1
    m.record({ cacheKey: "k", body: B(["a", "b", "c"], { model: "gpt-6-luna" }), usage: u(12000, 0) });
    m.record({ cacheKey: "k", body: B(["a", "b", "c", "d"], { model: "gpt-6-luna" }), usage: u(13000, 0) }); // miss 1 again
    expect(m.takeNotices()).toEqual([]);
  });
  test("per stream, interleaved", () => {
    const m = createCacheMonitor();
    for (const k of ["main", "sub1", "sub2"]) m.record({ cacheKey: k, streamKey: k, body: B([k]), usage: u(10000, 0) });
    m.record({ cacheKey: "sub1", streamKey: "sub1", body: B(["sub1", "x"]), usage: u(11000, 0) });
    m.record({ cacheKey: "main", streamKey: "main", body: B(["main", "x"]), usage: u(11000, 10000) });
    m.record({ cacheKey: "sub2", streamKey: "sub2", body: B(["sub2", "x"]), usage: u(11000, 0) });
    expect(m.takeNotices()).toEqual([]);                                         // one miss on each of two streams
    m.record({ cacheKey: "sub1", streamKey: "sub1", body: B(["sub1", "x", "y"]), usage: u(12000, 0) });
    expect(m.takeNotices().length).toBe(1);
  });
  test("a fork sharing its parent's cache key is its own stream", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "s", streamKey: "s", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "s", streamKey: "fork", body: B(["a", "f"]), usage: u(10500, 10000) });          // the fork's first: not counted
    m.record({ cacheKey: "s", streamKey: "s", body: B(["a", "b"]), usage: u(11000, 10000) });
    m.record({ cacheKey: "s", streamKey: "fork", body: B(["a", "f", "g"]), usage: u(11000, 10400) });
    expect(m.takeNotices()).toEqual([]); expect(m.summary().keys).toBe(2);
  });
  test("the hit rate leaves out each key's first request", () => {
    const m = createCacheMonitor();
    m.record({ cacheKey: "a", body: B(["a"]), usage: u(10000, 0) });
    m.record({ cacheKey: "a", body: B(["a", "b"]), usage: u(11000, 10000) });
    m.record({ cacheKey: "b", body: B(["z"]), usage: u(5000, 0) });
    expect(m.summary()).toEqual({ requests: 3, keys: 2, inputTokens: 11000, cachedTokens: 10000, hitRate: 10000 / 11000 });
    expect(createCacheMonitor().summary()).toEqual({ requests: 0, keys: 0, inputTokens: 0, cachedTokens: 0, hitRate: null });
    m.reset();
    expect(m.summary()).toEqual({ requests: 0, keys: 0, inputTokens: 0, cachedTokens: 0, hitRate: null });
  });
  test("an unreadable body is skipped; missing usage fields count as 0", () => {
    const m = createCacheMonitor();
    for (const body of ["not json", undefined, "[]"]) expect(() => m.record({ cacheKey: "k", body, usage: u(10000, 0) })).not.toThrow();
    expect(() => m.record()).not.toThrow();
    expect(m.summary().requests).toBe(0);
    m.record({ cacheKey: "k", body: B(["a"]), usage: { input_tokens: 1000 } });
    m.record({ cacheKey: "k", body: B(["a", "b"]), usage: { input_tokens: 4000 } });
    m.record({ cacheKey: "k", body: B(["a", "b", "c"]), usage: { cache_read_input_tokens: 3000, input_tokens: "x" } });
    expect(m.summary()).toEqual({ requests: 3, keys: 1, inputTokens: 7000, cachedTokens: 3000, hitRate: 3000 / 7000 });
  });
  test("takeProviderNotices and cacheSummary are the process monitor's", () => {
    cacheMonitor.reset();
    for (const [items, c] of [[["a"], 0], [["a", "b"], 0], [["a", "b", "c"], 0]]) cacheMonitor.record({ cacheKey: "k", body: B(items), usage: u(10000, c) });
    expect(cacheSummary()).toMatchObject({ requests: 3, keys: 1 });
    expect(takeProviderNotices().map((r) => r.content)).toEqual([MISS_WARNING]); expect(takeProviderNotices()).toEqual([]);
    cacheMonitor.reset();
  });
});

// Google's rule (Plan 2 Task 7, spec section 7 (c)): the implicit cache reads back the previous
// request's prompt minus its last 2,049 tokens (the live report's measurements), so a request
// misses when it read less than half of that, and only after a prompt of at least 4,096 tokens.
const G = (items, over = {}) => JSON.stringify({ project: "p", model: "gemini-4-neon-high", request: { contents: items.map((t) => ({ role: "user", parts: [{ text: t }] })),
  systemInstruction: { role: "user", parts: [{ text: "POINTER" }] }, tools: [{ functionDeclarations: [{ name: "Read" }, { name: "Bash" }] }],
  generationConfig: { maxOutputTokens: 262144, thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } }, ...over } });
const gv = (items, over) => geminiRequestView(G(items, over));

describe("google's rule", () => {
  test("geminiRequestView keeps digests and names, never the body", () => {
    const T = [{ functionDeclarations: [{ name: "Read" }, { name: "Bash" }] }];
    expect(gv(["a", "b"])).toEqual({
      model: "gemini-4-neon-high", effort: "HIGH", tools: sha(T), toolNames: ["Bash", "Read"],
      instructions: sha({ role: "user", parts: [{ text: "POINTER" }] }),
      items: [sha({ role: "user", parts: [{ text: "a" }] }), sha({ role: "user", parts: [{ text: "b" }] })],
    });
    expect(gv(["a"], { generationConfig: {} }).effort).toBe("none");
    expect(gv(["a"], { tools: undefined, systemInstruction: undefined })).toMatchObject({ tools: sha(null), toolNames: [], instructions: sha(null) });
    for (const bad of ["not json", "", "[1]", "null", undefined, null, 42]) expect(geminiRequestView(bad)).toBeNull();
  });
  test("google: the view classifies like OpenAI's", () => {
    expect(classifyRequest(gv(["a"]), gv(["a", "b"]))).toBe("extends");
    expect(classifyRequest(gv(["a"]), geminiRequestView(G(["a", "b"]).replace("gemini-4-neon-high", "gemini-4-neon-low")))).toBe("exception"); // an effort change
    expect(classifyRequest(gv(["S1 a"]), gv(["S2 a", "b"]))).toBe("exception"); // the system part changed
    expect(classifyRequest(gv(["a"]), gv(["a", "b"], { tools: [{ functionDeclarations: [{ name: "Bash" }, { name: "Read" }] }] }))).toBe("rewrite"); // reordered tools count
    expect(geminiRequestView("{oops")).toBeNull();
  });
  test("google: reading back the previous prompt minus 2,049 is a hit (agy's own numbers)", () => {
    const m = createCacheMonitor(GEMINI_RULE);
    m.record({ cacheKey: "k", streamKey: "k", body: G(["a"]), usage: u(11448, 0) });
    m.record({ cacheKey: "k", streamKey: "k", body: G(["a", "b"]), usage: u(11999, 9399) });
    m.record({ cacheKey: "k", streamKey: "k", body: G(["a", "b", "c"]), usage: u(12119, 9950) });
    expect(m.takeNotices()).toEqual([]);
    expect(m.summary()).toEqual({ requests: 3, keys: 1, inputTokens: 11999 + 12119, cachedTokens: 9399 + 9950, hitRate: (9399 + 9950) / (11999 + 12119) });
  });
  test("google: below half of the previous prompt minus 2,049 is a miss; two in a row warn once, with Google's text", () => {
    const m = createCacheMonitor(GEMINI_RULE), items = [];
    for (let i = 0; i < 5; i++) { items.push(String(i)); m.record({ cacheKey: "k", streamKey: "k", body: G([...items]), usage: u(12000 + i, 0) }); }
    expect(m.takeNotices().map((r) => r.content)).toEqual([GEMINI_MISS_WARNING]);
  });
  test("google: the boundary is half of the previous prompt minus 2,049", () => {
    // prev 10049 -> (10049 - 2049) / 2 = 4000: 4000 cached is a hit, 3999 a miss.
    const run = (cached) => {
      const m = createCacheMonitor(GEMINI_RULE);
      m.record({ cacheKey: "k", body: G(["a"]), usage: u(10049, 0) });
      m.record({ cacheKey: "k", body: G(["a", "b"]), usage: u(10049, cached) });
      m.record({ cacheKey: "k", body: G(["a", "b", "c"]), usage: u(10049, cached) });
      return m.takeNotices().length;
    };
    expect(run(4000)).toBe(0);
    expect(run(3999)).toBe(1);
    // OpenAI's rule would call 4000 of 10049 a miss.
    const o = createCacheMonitor(OPENAI_RULE);
    for (const items of [["a"], ["a", "b"], ["a", "b", "c"]]) o.record({ cacheKey: "k", body: B(items), usage: u(10049, 4000) });
    expect(o.takeNotices().map((r) => r.content)).toEqual([MISS_WARNING]);
  });
  test("google: a previous prompt under 4,096 tokens never counts", () => {
    const m = createCacheMonitor(GEMINI_RULE);
    for (const items of [["a"], ["a", "b"], ["a", "b", "c"]]) m.record({ cacheKey: "k", body: G(items), usage: u(3000, 0) });
    for (const items of [["a", "b", "c", "d"], ["a", "b", "c", "d", "e"]]) m.record({ cacheKey: "k", body: G(items), usage: u(4095, 0) });
    expect(m.takeNotices()).toEqual([]);
    expect(m.summary().requests).toBe(5);
  });
  test("google: a previous prompt of exactly 4,096 tokens counts", () => {
    const m = createCacheMonitor(GEMINI_RULE);
    for (const items of [["a"], ["a", "b"], ["a", "b", "c"]]) m.record({ cacheKey: "k", body: G(items), usage: u(4096, 0) });
    expect(m.takeNotices().map((r) => r.content)).toEqual([GEMINI_MISS_WARNING]);
  });
  test("google: a tool added or dropped, and a shorter history, are exceptions", () => {
    const one = { tools: [{ functionDeclarations: [{ name: "Read" }] }] };
    expect(classifyRequest(gv(["a"]), gv(["a", "b"], one))).toBe("exception"); // a tool dropped
    expect(classifyRequest(gv(["a"], one), gv(["a", "b"]))).toBe("exception"); // a tool added
    expect(classifyRequest(gv(["a", "b", "c"]), gv(["a", "x"]))).toBe("exception"); // compaction or /rewind
  });
  test("google: an unmeasured finish keeps the last measured input as the bar", () => {
    const m = createCacheMonitor(GEMINI_RULE);
    m.record({ cacheKey: "k", body: G(["a"]), usage: u(12000, 0) });
    m.record({ cacheKey: "k", body: G(["a", "b"]), usage: undefined }); // unmeasured: no miss, no reset
    m.record({ cacheKey: "k", body: G(["a", "b", "c"]), usage: u(12000, 0) });
    m.record({ cacheKey: "k", body: G(["a", "b", "c", "d"]), usage: u(12000, 0) });
    expect(m.takeNotices().map((r) => r.content)).toEqual([GEMINI_MISS_WARNING]);
  });
  test("google: an allowed exception starts a new chain", () => {
    const m = createCacheMonitor(GEMINI_RULE);
    m.record({ cacheKey: "k", body: G(["a"]), usage: u(12000, 0) });
    m.record({ cacheKey: "k", body: G(["a", "b"]), usage: u(12000, 0) }); // a miss
    m.record({ cacheKey: "k", body: G(["a", "b", "c"]).replace("gemini-4-neon-high", "gemini-4-neon-low"), usage: u(12000, 0) }); // a new wire id
    m.record({ cacheKey: "k", body: G(["a", "b", "c", "d"]).replace("gemini-4-neon-high", "gemini-4-neon-low"), usage: u(12000, 0) }); // a miss
    expect(m.takeNotices()).toEqual([]);
  });
  test("google: an OpenAI body is unreadable to Google's view and skipped", () => {
    const m = createCacheMonitor(GEMINI_RULE);
    m.record({ cacheKey: "k", body: B(["a"]), usage: u(12000, 0) });
    expect(m.summary().requests).toBe(0);
  });
  test("the two monitors keep separate totals and notices", () => {
    cacheMonitor.reset(); geminiCacheMonitor.reset();
    for (const [items, c] of [[["a"], 0], [["a", "b"], 0], [["a", "b", "c"], 0]]) geminiCacheMonitor.record({ cacheKey: "k", streamKey: "k", body: G(items), usage: u(10000, c) });
    expect(cacheSummary().requests).toBe(0); expect(geminiCacheSummary().requests).toBe(3);
    expect(takeProviderNotices().map((r) => r.content)).toEqual([GEMINI_MISS_WARNING]);
    geminiCacheMonitor.reset();
  });
  test("takeProviderNotices: OpenAI's rows, then Google's, then the queued ones, each once", () => {
    cacheMonitor.reset(); geminiCacheMonitor.reset();
    queueProviderNotice("queued first", "warning");
    for (const items of [["a"], ["a", "b"], ["a", "b", "c"]]) geminiCacheMonitor.record({ cacheKey: "k", body: G(items), usage: u(10000, 0) });
    for (const items of [["a"], ["a", "b"], ["a", "b", "c"]]) cacheMonitor.record({ cacheKey: "k", body: B(items), usage: u(10000, 0) });
    expect(takeProviderNotices().map((r) => r.content)).toEqual([MISS_WARNING, GEMINI_MISS_WARNING, "queued first"]);
    expect(takeProviderNotices()).toEqual([]);
    cacheMonitor.reset(); geminiCacheMonitor.reset();
  });
  test("createCacheMonitor() with no rule is OpenAI's", () => {
    expect(OPENAI_RULE).toMatchObject({ view: requestView, warning: MISS_WARNING });
    const m = createCacheMonitor();
    expect(m.summary()).toEqual({ requests: 0, keys: 0, inputTokens: 0, cachedTokens: 0, hitRate: null });
    for (const items of [["a"], ["a", "b"], ["a", "b", "c"]]) m.record({ cacheKey: "k", body: B(items), usage: u(10000, 4999) });
    expect(m.takeNotices().map((r) => r.content)).toEqual([MISS_WARNING]);
  });
});

describe("the fetch", () => {
  let fake, auth, f;
  const send = (body = {}, init = {}) => f(MSG_URL, { ...post({ model: "gpt-6.2-sol", stream: true, messages: [user("hi")], ...body }), ...init });
  const turn = (n) => {
    const messages = [user("hi")];
    for (let i = 0; i < n; i++) messages.push({ role: "assistant", content: [{ type: "text", text: `a${i}` }] }, user(`more ${i}`));
    return { messages };
  };
  const use = (monitor) => registerProvider("openai", { translator: openaiTranslator, auth, monitor });

  const ENV = ["MEOWCODE_OPENAI_API_BASE", "MEOWCODE_OPENAI_AUTH_BASE"];
  const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));

  beforeAll(async () => {
    fake = await startFakeOpenAI();
    process.env.MEOWCODE_OPENAI_API_BASE = fake.apiBase;
    process.env.MEOWCODE_OPENAI_AUTH_BASE = fake.authBase;
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    cacheMonitor.reset();
    await fake.close();
  });
  beforeEach(() => {
    cleanProviders();
    seedOpenAI(configDir);
    _resetRegistry();
    _resetProviderState();
    fake.reset();
    cacheMonitor.reset();
    auth = createOpenAIAuth({ fetchImpl: fetch, lock: dirLock, now: Date.now });
    use(cacheMonitor);
    f = createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1" }, { timeScale: 0.005, sleep: async () => {} });
  });
  afterEach(async () => {
    await auth.settled();
    cleanProviders();
  });

  test("the fetch records every finished GPT request", async () => {
    fake.script({ events: oaStream(oaText("a"), oaCompleted({ input: 5000, cached: 0 })) });
    fake.script({ events: oaStream(oaText("b"), oaCompleted({ input: 6000, cached: 4900 })) });
    await sseEvents(await send()); await sseEvents(await send({ messages: [user("hi"), { role: "assistant", content: [{ type: "text", text: "a" }] }, user("more")] }));
    expect(cacheSummary()).toMatchObject({ requests: 2, keys: 1, inputTokens: 6000, cachedTokens: 4900 });
  });
  test("a skipped stop's follow-up is not recorded", async () => {
    fake.script({ events: oaStream(oaText("part"), oaIncomplete("content_filter")) });
    await sseEvents(await send());
    expect(fake.requests("responses").length).toBe(2); expect(cacheSummary().requests).toBe(1);
  });
  test("the record gets the keys, the translated body and the usage", async () => {
    const seen = [];
    use({ record: (r) => seen.push(r) });
    f = createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1", streamKey: "agent-1" }, { timeScale: 0.005, sleep: async () => {} });
    fake.script({ events: oaStream(oaText("a"), oaCompleted({ input: 5000, cached: 1200 })) });
    await sseEvents(await send({ stream: false }));
    expect(seen.length).toBe(1);
    expect(seen[0]).toMatchObject({ cacheKey: "sess-1", streamKey: "agent-1", usage: { input_tokens: 3800, cache_read_input_tokens: 1200 } });
    expect(JSON.parse(seen[0].body)).toEqual(fake.requests("responses")[0].body);
  });
  test("the warning is queued by the time the client reads message_stop", async () => {
    fake.script({ events: oaStream(oaText("a"), oaCompleted({ input: 10000, cached: 0 })) });
    fake.script({ events: oaStream(oaText("b"), oaCompleted({ input: 11000, cached: 0 })) });
    fake.script({ events: oaStream(oaText("c"), oaCompleted({ input: 12000, cached: 0 })) });
    await sseEvents(await send(turn(0)));
    await sseEvents(await send(turn(1)));
    expect(takeProviderNotices()).toEqual([]);
    const res = await send(turn(2));
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "", atStop = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      if (atStop === null && /"type":"message_stop"/.test(buffered)) atStop = takeProviderNotices();
    }
    expect(atStop?.map((r) => r.content)).toEqual([MISS_WARNING]);
  });
  test("a throwing monitor never breaks the reply", async () => {
    use({ record: () => { throw new Error("monitor broke"); } });
    fake.script({ events: oaStream(oaText("hello"), oaCompleted({ input: 5000, cached: 0 })) });
    const events = (await sseEvents(await send())).filter((e) => e.type !== "ping");
    expect(events.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text).join("")).toBe("hello");
    expect(events.at(-2)).toMatchObject({ type: "message_delta", delta: { stop_reason: "end_turn" } });
    expect(events.at(-1).type).toBe("message_stop");
  });
});

test.skipIf(!SRC)("the loop's rows module stays free of React and ink with the monitor in it", () => {
  const importsOf = (file) => [...fs.readFileSync(`${SRC}/${file}`, "utf8").matchAll(/^import [^\n]* from "([^"]+)";$/gm)].map((m) => m[1]);
  expect(importsOf("meow-router-rows.js")).toEqual(["node:crypto", "./meow-cache-monitor.js", "./meow-router-session.js"]);
  expect(importsOf("meow-cache-monitor.js")).toEqual(["node:crypto"]);
  expect(/[^\x00-\x7f]/.test(fs.readFileSync(`${SRC}/meow-cache-monitor.js`, "utf8"))).toBe(false);
});
test.skipIf(!SRC)("takeRouterRows hands the notice to the loop", async () => {
  const { takeRouterRows } = await import(`${SRC}/meow-router-rows.js`); const mon = await import(`${SRC}/meow-cache-monitor.js`);
  mon.cacheMonitor.reset();
  for (const [items, c] of [[["a"], 0], [["a", "b"], 0], [["a", "b", "c"], 0]]) mon.cacheMonitor.record({ cacheKey: "k", body: B(items), usage: u(10000, c) });
  expect(takeRouterRows().map((r) => r.content)).toEqual([mon.MISS_WARNING]); expect(takeRouterRows()).toEqual([]);
  mon.cacheMonitor.reset();
});
