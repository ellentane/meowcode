import { GOOGLE_ROWS, LINK, configDir, fixture, seedGoogle } from "./support/gemini-env.js";
import { cleanProviders } from "./support/openai-env.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  AGY_UA_CL, AGY_UA_VERSION, CodeAssistError, GEMINI_HOST, GEMINI_USER_AGENT, codeAssist, fetchAvailableModels, geminiBaseUrl, geminiHeaders,
  geminiTransport, geminiUserAgent, loadCodeAssist, retrieveQuotaSummary, setGeminiTransport,
} from "../customize/added/src/meow-gemini-api.js";
import { _resetGeminiAuth } from "../customize/added/src/meow-gemini-auth.js";
import {
  LIST_MAX_AGE_MS, SUFFIX_LEVELS, googleListAgeMs, googleListFile, googleListedRows, readGoogleCache, readGoogleList, refreshGoogleList, removeGoogleList,
  writeGoogleList,
} from "../customize/added/src/meow-gemini-models.js";
import { _resetRegistry, setForeignSettingsReader } from "../customize/added/src/meow-models.js";

const LIST = fixture("fetchAvailableModels.json"), NOW = Date.parse("2026-12-01T10:00:00Z");

beforeEach(() => {
  _resetRegistry(); _resetGeminiAuth(); cleanProviders(); setForeignSettingsReader(null); setGeminiTransport(null);
  delete process.env.MEOWCODE_GEMINI_BASE_URL;
});
afterEach(() => { cleanProviders(); setGeminiTransport(null); });

// ---- the model list -------------------------------------------------------------------------------

test("googleListedRows: Google groups only, in agy's order, with the list's limits", () => {
  const rows = googleListedRows(LIST);
  expect(rows.map(r => r.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(rows[0]).toEqual({ id: "gemini-4-neon", displayName: "Gemini 4 Neon", contextWindow: 1048576, maxOutput: 262144,
    effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "high", imageInput: true, pdfInput: true });
  expect(rows[1]).toMatchObject({ displayName: "Gemini 4 Carbon", effortLevels: ["low", "medium", "high"], defaultEffort: "medium" });
  expect(rows[2]).toMatchObject({ displayName: "Gemini 4 Hydrogen", effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "high" });
  for (const junk of [null, {}, { groupedModels: 3 }]) expect(googleListedRows(junk)).toEqual([]);
});
test("a group without suffixed rows, or not Google's, is not offered", () => {
  const body = structuredClone(LIST);
  delete body.models["gemini-4-carbon-low"]; delete body.models["gemini-4-carbon-medium"]; delete body.models["gemini-4-carbon-high"];
  expect(googleListedRows(body).map(r => r.id)).toEqual(["gemini-4-neon", "gemini-4-hydrogen"]);
  expect(googleListedRows(LIST).some(r => r.id.startsWith("claude-"))).toBe(false);
});
test("googleListedRows: levels, limits, inputs and the default follow the rows a group has", () => {
  expect(SUFFIX_LEVELS).toEqual(["low", "medium", "high", "xhigh"]);
  const body = structuredClone(LIST);
  delete body.models["gemini-4-neon-xhigh"];                                               // a level with no row is not offered
  body.models["gemini-4-neon-low"].maxTokens = 500000; body.models["gemini-4-neon-medium"].maxOutputTokens = 64000;   // the smallest limit wins
  body.models["gemini-4-hydrogen-low"].supportsImages = false;                            // image input needs every row
  body.models["gemini-4-carbon-high"].supportedMimeTypes = { "image/png": true };          // PDF rides on image input
  expect(googleListedRows(body).map(({ id, effortLevels, contextWindow, maxOutput, imageInput, pdfInput }) => [id, effortLevels, contextWindow, maxOutput, imageInput, pdfInput])).toEqual([
    ["gemini-4-neon", ["low", "medium", "high"], 500000, 64000, true, true],
    ["gemini-4-carbon", ["low", "medium", "high"], 1048576, 262144, true, true],
    ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"], 1048576, 262144, false, true],
  ]);
  body.models["gemini-4-hydrogen-low"].supportedMimeTypes = {};
  expect(googleListedRows(body)[2]).toMatchObject({ imageInput: false, pdfInput: false });
  body.models["gemini-4-carbon-high"].modelProvider = "MODEL_PROVIDER_ANTHROPIC";          // one row not Google's: the group is not
  expect(googleListedRows(body).map(r => r.id)).toEqual(["gemini-4-neon", "gemini-4-hydrogen"]);
});
test("googleListedRows: the default without a sort, and groups the sort does not name come last, by key", () => {
  const body = structuredClone(LIST);
  body.agentModelSorts[0].groups[0].modelIds = ["gemini-4-hydrogen-low"];
  expect(googleListedRows(body).map(r => [r.id, r.defaultEffort])).toEqual([["gemini-4-hydrogen", "low"], ["gemini-4-carbon", "high"], ["gemini-4-neon", "high"]]);
  delete body.agentModelSorts;
  body.groupedModels["gemini-4-neon"].supportedThinkingLevels = [{ thinkingSuffix: "low" }, { thinkingSuffix: "medium" }, { thinkingSuffix: "ultra" }];
  body.models["gemini-4-neon-ultra"] = structuredClone(body.models["gemini-4-neon-low"]);
  expect(googleListedRows(body).map(r => [r.id, r.effortLevels, r.defaultEffort])).toEqual([
    ["gemini-4-carbon", ["low", "medium", "high"], "high"], ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"], "high"],
    ["gemini-4-neon", ["low", "medium"], "medium"]]);                                    // no high: the last level; ultra is not upstream's
});
test("googleListedRows never throws on malformed parts", () => {
  const body = structuredClone(LIST);
  body.groupedModels["Gemini-X"] = body.groupedModels["gemini-4-neon"];                    // a key the registry would change: unsendable
  body.groupedModels["gemini-y"] = { supportedThinkingLevels: "low" };
  body.groupedModels["gemini-z"] = null;
  body.models["gemini-4-carbon-low"] = null;
  body.agentModelSorts = [{ groups: [{ modelIds: [3, null, "gemini-4-carbon-high"] }] }];
  expect(googleListedRows(body).map(r => r.id)).toEqual(["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"]);
  expect(googleListedRows(body)[0]).toMatchObject({ effortLevels: ["medium", "high"], defaultEffort: "high" });
  for (const junk of [{ groupedModels: {}, models: [] }, { groupedModels: [], models: {} }, "x", 3]) expect(googleListedRows(junk)).toEqual([]);
});

test("the list cache: written 0600 and atomically, read back, junk ignored, aged", () => {
  writeGoogleList(googleListedRows(LIST), NOW);
  expect(fs.statSync(googleListFile()).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(path.dirname(googleListFile())).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  expect(googleListFile()).toBe(path.join(configDir, "providers", "models-google.json"));
  expect(readGoogleList().map(r => r.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(readGoogleList()).toEqual(googleListedRows(LIST));
  expect(googleListAgeMs(NOW + 5000)).toBe(5000);
  fs.writeFileSync(googleListFile(), "{junk"); expect(readGoogleList()).toEqual([]); expect(googleListAgeMs(NOW)).toBeNull();
});
test("the list cache keeps every row a later list drops, as dropped, and a hand edit is checked on read", () => {
  writeGoogleList(GOOGLE_ROWS, NOW);
  writeGoogleList([GOOGLE_ROWS[1]], NOW + 1);
  expect(readGoogleCache()).toEqual({ fetchedAt: NOW + 1, rows: [GOOGLE_ROWS[1]], dropped: [GOOGLE_ROWS[0], GOOGLE_ROWS[2]] });
  writeGoogleList([GOOGLE_ROWS[0], GOOGLE_ROWS[1]], NOW + 2);                              // listed again: no longer dropped
  expect(readGoogleCache()).toMatchObject({ rows: [GOOGLE_ROWS[0], GOOGLE_ROWS[1]], dropped: [GOOGLE_ROWS[2]] });
  expect(JSON.parse(fs.readFileSync(googleListFile(), "utf8"))).toMatchObject({ version: 1, fetchedAt: NOW + 2 });
  const raw = JSON.parse(fs.readFileSync(googleListFile(), "utf8"));
  raw.rows.push(3, { id: "" }, { id: "Gemini-Q" }, { ...GOOGLE_ROWS[0], id: "gemini-w", effortLevels: ["max", "ultra"] }, { ...GOOGLE_ROWS[0], id: "gemini-v", contextWindow: -1, maxOutput: "9" });
  fs.writeFileSync(googleListFile(), JSON.stringify(raw));
  expect(readGoogleList().map((r) => r.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-v"]);
  expect(readGoogleList()[2]).not.toHaveProperty("contextWindow"); expect(readGoogleList()[2]).not.toHaveProperty("maxOutput");
  fs.writeFileSync(googleListFile(), JSON.stringify({ ...raw, version: 2 })); expect(readGoogleCache()).toBeNull();
  removeGoogleList(); expect(fs.existsSync(googleListFile())).toBe(false); removeGoogleList();
  expect(readGoogleCache()).toBeNull(); expect(googleListAgeMs(NOW)).toBeNull();
});
test("refreshGoogleList skips a young list unless forced, and never empties a full one", async () => {
  expect(LIST_MAX_AGE_MS).toBe(3600000);
  const seen = [], transport = async (url) => (seen.push(url), new Response(JSON.stringify(LIST)));
  writeGoogleList(googleListedRows(LIST).slice(0, 1), NOW);
  expect(await refreshGoogleList({ token: "t", project: "p", transport, now: NOW + 60e3 })).toBe(false);
  expect(await refreshGoogleList({ token: "t", project: "p", transport, now: NOW + 60e3, force: true })).toBe(true);
  expect(await refreshGoogleList({ token: "t", project: "p", transport, now: NOW + 3700e3 })).toBe(true);   // an hour after the forced write
  expect(seen.length).toBe(2);
  const empty = async () => new Response(JSON.stringify({ groupedModels: {}, models: {} }));
  expect(await refreshGoogleList({ token: "t", project: "p", transport: empty, now: NOW, force: true })).toBe(false);
  expect(readGoogleList().length).toBe(3);
});
test("refreshGoogleList: no cache yet fetches; a failed fetch rejects and keeps the cache", async () => {
  let body;
  const transport = async (url, init) => (body = JSON.parse(init.body), new Response(JSON.stringify(LIST)));
  expect(await refreshGoogleList({ token: "t", project: "proj-1", transport, now: NOW })).toBe(true);
  expect(body).toEqual({ project: "proj-1" }); expect(googleListAgeMs(NOW)).toBe(0);
  await expect(refreshGoogleList({ token: "t", project: "p", transport: async () => new Response("no", { status: 500 }), now: NOW, force: true })).rejects.toBeInstanceOf(CodeAssistError);
  expect(readGoogleList().length).toBe(3);
});

// ---- the Code Assist calls ------------------------------------------------------------------------

test("Code Assist calls carry exactly the three Google headers and agy's User-Agent", async () => {
  let got; const transport = async (url, init) => (got = { url, init }, new Response(JSON.stringify(fixture("load-code-assist.json").response.body)));
  expect(await loadCodeAssist("gg-1", { transport })).toEqual({ project: "<PROJECT>", tier: "Google AI Pro" });
  expect(got.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
  expect(got.init.headers).toEqual({ authorization: "Bearer gg-1", "content-type": "application/json", "user-agent": GEMINI_USER_AGENT });
  expect(got.init.method).toBe("POST");
  expect(JSON.parse(got.init.body)).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
  expect(geminiHeaders("x")).toEqual({ authorization: "Bearer x", "content-type": "application/json", "user-agent": GEMINI_USER_AGENT });
});
test("the base URL override is honoured only for a loopback host", () => {
  const saved = process.env.MEOWCODE_GEMINI_BASE_URL;
  try {
    process.env.MEOWCODE_GEMINI_BASE_URL = "http://127.0.0.1:9/google"; expect(geminiBaseUrl()).toBe("http://127.0.0.1:9/google");
    process.env.MEOWCODE_GEMINI_BASE_URL = "https://elsewhere.example/google"; expect(geminiBaseUrl()).toBe(GEMINI_HOST);
    process.env.MEOWCODE_GEMINI_BASE_URL = "http://localhost:9/"; expect(geminiBaseUrl()).toBe("http://localhost:9");
    delete process.env.MEOWCODE_GEMINI_BASE_URL; expect(geminiBaseUrl()).toBe("https://daily-cloudcode-pa.googleapis.com");
  } finally { if (saved === undefined) delete process.env.MEOWCODE_GEMINI_BASE_URL; else process.env.MEOWCODE_GEMINI_BASE_URL = saved; }
});
test("a call goes to the overridden loopback base", async () => {
  process.env.MEOWCODE_GEMINI_BASE_URL = "http://127.0.0.1:9/google";
  let url; await fetchAvailableModels("t", "p", { transport: async (u) => (url = u, new Response("{}")) });
  expect(url).toBe("http://127.0.0.1:9/google/v1internal:fetchAvailableModels");
});
test("a call with no transport uses the installed one", async () => {
  expect(geminiTransport()).toBe(globalThis.fetch);
  const seen = []; setGeminiTransport(async (url) => (seen.push(url), new Response("{}")));
  try { await fetchAvailableModels("t", "p"); expect(seen.length).toBe(1); } finally { setGeminiTransport(null); }
  expect(geminiTransport()).toBe(globalThis.fetch);
});
test("agy's User-Agent, exactly, per platform", () => {
  expect([AGY_UA_VERSION, AGY_UA_CL]).toEqual(["1.5.21", "1033148117"]);
  expect(geminiUserAgent("linux", "x64")).toBe("antigravity/cli/1.5.21 (aidev_client; os_type=linux; arch=amd64; cl=1033148117; auth_method=consumer; datacollection_opt_in=false; host_path=unknown/unknown)");
  expect(geminiUserAgent("darwin", "arm64")).toContain("os_type=darwin; arch=arm64;");
  expect(geminiUserAgent("win32", "ia32")).toContain("os_type=windows; arch=386;");
  expect(GEMINI_USER_AGENT).toBe(geminiUserAgent(process.platform, process.arch));
});
test("loadCodeAssist reads an { id } project; a non-2xx throws CodeAssistError", async () => {
  expect((await loadCodeAssist("t", { transport: async () => new Response(JSON.stringify({ cloudaicompanionProject: { id: "p-1" } })) })).project).toBe("p-1");
  await expect(loadCodeAssist("t", { transport: async () => new Response("{}", { status: 403 }) })).rejects.toBeInstanceOf(CodeAssistError);
});
test("loadCodeAssist: no project, the tier fallbacks, and the error's fields", async () => {
  const reply = (body) => ({ transport: async () => new Response(JSON.stringify(body)) });
  expect(await loadCodeAssist("t", reply({ currentTier: { name: "Antigravity" } }))).toEqual({ project: null, tier: "Antigravity" });
  expect(await loadCodeAssist("t", reply({ cloudaicompanionProject: { id: 3 }, paidTier: {} }))).toEqual({ project: null, tier: null });
  expect(await loadCodeAssist("t", reply(null))).toEqual({ project: null, tier: null });
  const err = await loadCodeAssist("t", { transport: async () => new Response('{"error":{"status":"PERMISSION_DENIED"}}', { status: 403 }) }).catch((e) => e);
  expect([err.status, err.text, err instanceof Error]).toEqual([403, '{"error":{"status":"PERMISSION_DENIED"}}', true]);
  expect(err.message).not.toContain("PERMISSION_DENIED");                                   // the body is a field, never the message
  const notJson = await codeAssist("m", {}, { token: "t", transport: async () => new Response("<html>") }).catch((e) => e);
  expect(notJson).toBeInstanceOf(CodeAssistError); expect(notJson.status).toBe(200);
});
test("a Code Assist call that outlasts its time limit rejects", async () => {
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  await expect(codeAssist("fetchAvailableModels", { project: "p" }, { token: "t", transport: hang, timeoutMs: 20 })).rejects.toThrow();
});
test("retrieveQuotaSummary keeps the Gemini buckets", async () => {
  const q = await retrieveQuotaSummary("t", "p", { transport: async () => new Response(JSON.stringify(fixture("quota-summary.json").response.body)) });
  expect(q.map(b => [b.group, b.window])).toEqual([["Gemini Models", "weekly"], ["Gemini Models", "5h"]]);
  expect(q[0].remaining).toBeCloseTo(0.9812, 3);
  expect(q[0]).toEqual({ group: "Gemini Models", window: "weekly", remaining: 0.9812431, resetTime: "2026-12-08T10:11:16Z" });
});
test("retrieveQuotaSummary: its body, and malformed parts", async () => {
  let got;
  const reply = (body) => ({ transport: async (url, init) => (got = { url, body: JSON.parse(init.body) }, new Response(JSON.stringify(body))) });
  expect(await retrieveQuotaSummary("t", "proj-1", reply({}))).toEqual([]);
  expect(got).toEqual({ url: "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary", body: { project: "proj-1" } });
  expect(await retrieveQuotaSummary("t", "p", reply({ groups: [null, { buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: "x" }, { bucketId: "gemini-5h", window: "5h", remainingFraction: 0 }] }] })))
    .toEqual([{ group: "", window: "5h", remaining: 0, resetTime: null }]);
});
