import { GOOGLE_ROWS, LINK, configDir, fixture, seedGoogle } from "./support/gemini-env.js";
import { ROWS, cleanProviders, seedOpenAI } from "./support/openai-env.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  AGY_UA_CL, AGY_UA_VERSION, CodeAssistError, GEMINI_HOST, GEMINI_USER_AGENT, codeAssist, fetchAvailableModels, geminiBaseUrl, geminiHeaders,
  geminiTransport, geminiUserAgent, loadCodeAssist, retrieveQuotaSummary, setGeminiTransport,
} from "../customize/added/src/meow-gemini-api.js";
import { _resetGeminiAuth, removeLink, writeLink } from "../customize/added/src/meow-gemini-auth.js";
import {
  LIST_MAX_AGE_MS, SUFFIX_LEVELS, googleListAgeMs, googleListFile, googleListedRows, readGoogleCache, readGoogleList, refreshGoogleList, refusedGroupKeys,
  removeGoogleList, writeGoogleList,
} from "../customize/added/src/meow-gemini-models.js";
import {
  FOREIGN_ALIASES, _resetRegistry, addForeignEntries, aliasTarget, buildRegistry, foreignProviderOf, isForeignAlias, listedEntries, ownedLedgerFile,
  providerInfo, readOwnedLedger, registryEntry, reloadForeignList, setForeignSettingsReader, signedInAtStart, signedInNow, unlistedRefusal,
} from "../customize/added/src/meow-models.js";
import { CONSERVATIVE, PROVIDERS } from "../customize/added/src/meow-models-hand.js";
import { foreignPickerRows, foreignValidation } from "../customize/added/src/meow-provider-choice.js";

const LIST = fixture("fetchAvailableModels.json"), NOW = Date.parse("2026-12-01T10:00:00Z");
// A case that forgets to pass its own transport fails here instead of reaching Google.
const NO_NETWORK = async () => { throw new Error("a test reached for the network"); };

beforeEach(() => {
  _resetRegistry(); _resetGeminiAuth(); cleanProviders(); setForeignSettingsReader(null); setGeminiTransport(NO_NETWORK);
  delete process.env.MEOWCODE_GEMINI_BASE_URL;
});
afterEach(() => { cleanProviders(); setGeminiTransport(NO_NETWORK); });

// ---- the model list -------------------------------------------------------------------------------

test("googleListedRows: Google groups only, in agy's order, with the list's limits", () => {
  const rows = googleListedRows(LIST);
  expect(rows.map(r => r.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(rows[0]).toEqual({ id: "gemini-4-neon", displayName: "Gemini 4 Neon", contextWindow: 1048576, maxOutput: 262144,
    effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "high", imageInput: true, pdfInput: true, videoInput: true });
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

test("a failed list write leaves the cache it had, and no temp file", () => {
  // a directory of its own (the providers dir is chmod-ed back to 0700 on every write)
  const dir = fs.mkdtempSync(path.join(configDir, "list-"));
  const file = path.join(dir, "models-google.json");
  writeGoogleList(googleListedRows(LIST), NOW, { file });
  fs.chmodSync(dir, 0o500);
  try {
    expect(() => writeGoogleList([], NOW + 1, { file })).toThrow();
  } finally { fs.chmodSync(dir, 0o700); }
  expect(readGoogleCache(file).rows).toEqual(googleListedRows(LIST));
  expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a cache stamped in the future is stale, so the refresh still runs", async () => {
  writeGoogleList(googleListedRows(LIST), NOW + 3600000 * 5);
  let calls = 0;
  const transport = async () => { calls++; return new Response(JSON.stringify(LIST), { status: 200, headers: { "content-type": "application/json" } }); };
  expect(await refreshGoogleList({ token: "t", project: "p", transport, now: NOW })).toBe(true);
  expect(calls).toBe(1);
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

test("a refresh logs the group keys it refused for their case, counted, and never the token", async () => {   // ruling 121 m2
  const { "gemini-4-carbon": carbon, ...rest } = LIST.groupedModels;
  const mixed = { ...LIST, groupedModels: { ...rest, "Gemini-4-Carbon": carbon, " gemini-pad": carbon } };
  expect(refusedGroupKeys(mixed)).toEqual(["Gemini-4-Carbon", " gemini-pad"]);
  expect(refusedGroupKeys(LIST)).toEqual([]);
  expect(refusedGroupKeys(null)).toEqual([]);
  const lines = [];
  expect(await refreshGoogleList({ token: "gg-secret-token", project: "p", transport: async () => new Response(JSON.stringify(mixed)), now: NOW, log: (l) => lines.push(l) })).toBe(true);
  expect(lines).toEqual(['[meow-provider] google: the model list had 2 group keys not in lower case, left out: "Gemini-4-Carbon", " gemini-pad"']);
  expect(readGoogleList().map((r) => r.id)).toEqual(["gemini-4-neon", "gemini-4-hydrogen"]);
  lines.length = 0;
  expect(await refreshGoogleList({ token: "gg-secret-token", project: "p", transport: async () => new Response(JSON.stringify(LIST)), now: NOW, force: true, log: (l) => lines.push(l) })).toBe(true);
  expect(lines).toEqual([]);
  // without a log the refresh still works
  expect(await refreshGoogleList({ token: "t", project: "p", transport: async () => new Response(JSON.stringify(mixed)), now: NOW, force: true })).toBe(true);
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
  setGeminiTransport(null); expect(geminiTransport()).toBe(globalThis.fetch);
  const seen = []; setGeminiTransport(async (url) => (seen.push(url), new Response("{}")));
  try { await fetchAvailableModels("t", "p"); expect(seen.length).toBe(1); } finally { setGeminiTransport(null); }
  expect(geminiTransport()).toBe(globalThis.fetch);
  setGeminiTransport(NO_NETWORK);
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

// ---- Google in the registry and in model choice ---------------------------------------------------

const NO_LIST = "Google is unavailable right now: the Antigravity model list hasn't been fetched yet; run /gemini models --refresh";   // final review minor 3: plain /gemini models only shows the cache
const NOT_LISTED = (id) => `${id} is not on your Antigravity plan's model list; /gemini models shows the models you can use.`;
const ORBIT = { ...GOOGLE_ROWS[0], id: "orbit-1", displayName: "Orbit 1" };   // a Google id the gemini- prefix does not own

test("the registry takes Google's listed rows; forced tool choice and effortPerRequest are false", () => {
  const r = buildRegistry({ handKept: {}, facts: {}, listed: { google: googleListedRows(LIST) }, fakeEnabled: false });
  expect(r.get("gemini-4-carbon")).toMatchObject({ provider: "google", planLabel: "Antigravity plan", displayName: "Gemini 4 Carbon", listed: true,
    contextWindow: 1048576, maxOutput: 262144, effortLevels: ["low", "medium", "high"], defaultEffort: "medium",
    effortForm: "suffix+thinkingLevel", effortPerRequest: false, forcedToolChoice: false, parallelToolCalls: true, imageInput: true, pdfInput: true, hasFacts: false });
  const openai = buildRegistry({ handKept: {}, facts: {}, listed: { openai: [{ id: "gpt-x", maxOutput: 64000 }] }, fakeEnabled: false });
  expect(openai.get("gpt-x").maxOutput).toBe(64000);
});
test("the conservative Google facts and its provider copy", () => {
  expect(CONSERVATIVE.google).toEqual({ contextWindow: 128000, maxOutput: 32000, imageInput: false, pdfInput: false, audioInput: false, videoInput: false, imageLimits: null, effortPerRequest: false,
    forcedToolChoice: false, parallelToolCalls: true, effortLevels: ["low", "medium", "high"], defaultEffort: "high", effortForm: "suffix+thinkingLevel" });
  expect(PROVIDERS.google).toMatchObject({ planLine: "Using Antigravity plan", manageUsageUrl: null, modelsCommand: "/gemini models" });
  expect([PROVIDERS.openai.modelsCommand, PROVIDERS.fake.modelsCommand]).toEqual(["/openai models", null]);
  expect([PROVIDERS.openai.family, PROVIDERS.google.family, PROVIDERS.fake.family]).toEqual(["GPT", "Gemini", null]);     // the families the notices and the guide name
});
test("registry(): the cached list makes the ids exist, listed", () => {
  seedGoogle(configDir);
  expect(foreignProviderOf("gemini-4-hydrogen")).toBe("google"); expect(foreignProviderOf("Gemini-4-Neon[1m]")).toBe("google");
  expect(registryEntry("gemini-4-carbon").listed).toBe(true);
  // a suffixed id typed by the user is not accepted (spec section 4), and is still Google's (ruling B2): never the native route
  expect(foreignProviderOf("gemini-4-neon-high")).toBe("google");
  expect(registryEntry("gemini-4-neon-high")).toMatchObject({ provider: "google", listed: false, hasFacts: false });
  expect(foreignValidation("gemini-4-neon-high")).toEqual({ valid: false, error: NOT_LISTED("gemini-4-neon-high") });
  expect(unlistedRefusal(registryEntry("gemini-4-neon-high"))).toEqual({ code: "not_listed", message: NOT_LISTED("gemini-4-neon-high") });
});
test("a gemini-* id with no list and no ledger entry is Google's and refused, never routed natively", () => {
  for (const id of ["gemini-9-zeta", "GEMINI-9-ZETA[1m]", "gemini-3-flash"]) expect(foreignProviderOf(id)).toBe("google");
  expect(readOwnedLedger()).toEqual({});
  expect(registryEntry("gemini-9-zeta")).toMatchObject({ id: "gemini-9-zeta", provider: "google", listed: false, contextWindow: 128000, effortForm: "suffix+thinkingLevel" });
  expect(foreignValidation("gemini-9-zeta")).toEqual({ valid: false, error: "Gemini models need `/gemini login`" });
  writeLink(LINK);
  expect(foreignValidation("gemini-9-zeta")).toEqual({ valid: false, error: NO_LIST });
  expect(foreignProviderOf("gemini")).toBe("google"); expect(foreignProviderOf("claude-gemini-x")).toBeNull(); expect(foreignProviderOf("geminix")).toBeNull();
});
test("linked with no list yet: Google's no-list text, for an id and for the alias", () => {   // m10
  seedGoogle(configDir, { rows: null });
  expect(signedInNow("google")).toBe(true);
  expect(foreignValidation("gemini-4-neon")).toEqual({ valid: false, error: NO_LIST });
  expect(foreignValidation("gemini")).toEqual({ valid: false, error: NO_LIST });
  expect(unlistedRefusal(registryEntry("gemini-4-neon"))).toEqual({ code: "no_model_list", message: NO_LIST });
});
test("signedInAtStart is frozen at the first registry read; signedInNow follows the link record", () => {   // Review Focus 4
  seedGoogle(configDir);
  expect(signedInAtStart("google")).toBe(true); expect(signedInNow("google")).toBe(true);
  removeLink(); expect(signedInAtStart("google")).toBe(true); expect(signedInNow("google")).toBe(false);
  writeLink(LINK); expect(signedInNow("google")).toBe(true);
  _resetRegistry(); removeLink(); expect(signedInAtStart("google")).toBe(false);
  writeLink(LINK); expect(signedInAtStart("google")).toBe(false); reloadForeignList(); expect(signedInAtStart("google")).toBe(false);
});
test("the gemini alias: geminiDefault when it names a listed Google id, else the first listed row", () => {
  seedGoogle(configDir);
  expect(FOREIGN_ALIASES).toEqual({ gpt: "openai", gemini: "google" });
  expect(isForeignAlias("gemini")).toBe(true); expect(foreignProviderOf("gemini")).toBe("google");
  setForeignSettingsReader(() => ({})); expect(aliasTarget("gemini")).toBe("gemini-4-neon");
  _resetRegistry(); setForeignSettingsReader(() => ({ geminiDefault: "gemini-4-carbon" })); expect(aliasTarget("gemini")).toBe("gemini-4-carbon");
  expect(registryEntry("Gemini").id).toBe("gemini-4-carbon");
  for (const bad of ["gpt-6.1-sol", "gemini-4-argon"]) { _resetRegistry(); setForeignSettingsReader(() => ({ geminiDefault: bad })); expect(aliasTarget("gemini")).toBe("gemini-4-neon"); }
  _resetRegistry(); setForeignSettingsReader(() => ({ geminiDefault: "gemini-4-carbon", gptDefault: "gemini-4-hydrogen" }));
  expect(aliasTarget("gemini")).toBe("gemini-4-carbon"); expect(aliasTarget("gpt")).toBeNull();   // each alias reads its own setting, from its own provider's list
  cleanProviders(); _resetRegistry();
  expect(aliasTarget("gemini")).toBeNull();
  expect(registryEntry("gemini")).toMatchObject({ id: "gemini", provider: "google", hasFacts: false, listed: false, planLabel: "Antigravity plan" });
});
test("the alias placeholders carry the alias's display name", () => {   // m4
  expect(registryEntry("gemini")).toMatchObject({ id: "gemini", displayName: "Gemini", knowledgeCutoff: null, contextWindow: 128000, maxOutput: 32000,
    effortLevels: ["low", "medium", "high"], effortForm: "suffix+thinkingLevel" });
  expect(registryEntry("gpt").displayName).toBe("GPT");
});
test("validation and picker rows for Google", () => {                       // Review Focus 4
  seedGoogle(configDir);
  expect(foreignValidation("gemini-4-neon")).toEqual({ valid: true }); expect(foreignValidation("gemini").valid).toBe(true);
  removeLink(); expect(foreignValidation("gemini-4-neon")).toEqual({ valid: false, error: "Gemini models need `/gemini login`" });
  writeLink(LINK);
  expect(foreignPickerRows([]).filter(r => r.value.startsWith("gemini-"))).toEqual([
    { value: "gemini-4-neon", label: "Gemini 4 Neon \u00b7 Antigravity plan", description: "Using Antigravity plan" },
    { value: "gemini-4-carbon", label: "Gemini 4 Carbon \u00b7 Antigravity plan", description: "Using Antigravity plan" },
    { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen \u00b7 Antigravity plan", description: "Using Antigravity plan" }]);
  expect(providerInfo("google").modelsCommand).toBe("/gemini models"); expect(providerInfo("openai").modelsCommand).toBe("/openai models");
  // the command that fetches the list, for the no-list text: /openai models fetches, plain /gemini models does not
  expect(providerInfo("google").fetchCommand).toBe("/gemini models --refresh"); expect(providerInfo("openai").fetchCommand).toBe("/openai models");
  expect(foreignPickerRows([{ value: "Gemini-4-Carbon" }]).map((r) => r.value)).toEqual(["gemini-4-neon", "gemini-4-hydrogen"]);
});
test("a list cached while the process started unlinked offers no picker row", () => {
  seedGoogle(configDir, { linked: false });
  expect(listedEntries("google").length).toBe(3); expect(foreignPickerRows([])).toEqual([]);
});
test("both providers' lists side by side; OpenAI's answers are unchanged", () => {
  seedOpenAI(configDir); seedGoogle(configDir);
  expect(listedEntries().map((e) => e.id)).toEqual([...ROWS.map((r) => r.id), ...GOOGLE_ROWS.map((r) => r.id)]);
  expect(listedEntries("google").map((e) => e.provider)).toEqual(["google", "google", "google"]);
  expect(aliasTarget("gpt")).toBe("gpt-6.2-sol"); expect(aliasTarget("gemini")).toBe("gemini-4-neon");
  expect(foreignValidation("gpt-6.2-sol")).toEqual({ valid: true });
  expect(foreignPickerRows([]).map((r) => r.description)).toEqual([...ROWS.map(() => "Using ChatGPT plan \u00b7 https://chatgpt.com/settings/usage"), ...GOOGLE_ROWS.map(() => "Using Antigravity plan")]);
});

// ---- ownership (ruling B2): the ledger, dropped rows and the reload --------------------------------

test("the ledger records Google's list rows", () => {
  seedGoogle(configDir, { rows: [...GOOGLE_ROWS, ORBIT] });
  expect(foreignProviderOf("orbit-1")).toBe("google");
  expect(readOwnedLedger()).toEqual({ "gemini-4-neon": "google", "gemini-4-carbon": "google", "gemini-4-hydrogen": "google", "orbit-1": "google" });
  removeGoogleList(); _resetRegistry();                                                      // the cache lost: the ledger still owns the id
  expect(registryEntry("orbit-1")).toMatchObject({ provider: "google", listed: false });
  expect(foreignValidation("orbit-1")).toEqual({ valid: false, error: NO_LIST });
});
test("a dropped Google id stays owned and unlisted after a restart", () => {
  seedGoogle(configDir, { rows: [GOOGLE_ROWS[0], ORBIT] });
  writeGoogleList([GOOGLE_ROWS[0]], NOW);
  fs.rmSync(ownedLedgerFile(), { force: true }); _resetRegistry();                            // not the ledger: the cache's dropped rows own it
  expect(registryEntry("orbit-1")).toMatchObject({ provider: "google", listed: false, displayName: "Orbit 1" });
  expect(listedEntries("google").map((e) => e.id)).toEqual(["gemini-4-neon"]);
  expect(foreignValidation("orbit-1")).toEqual({ valid: false, error: NOT_LISTED("orbit-1") });
});
test("a reload after refreshGoogleList lists a new row in the registry and in the catalog", async () => {
  seedGoogle(configDir, { rows: [GOOGLE_ROWS[1]], fetchedAt: NOW });
  setForeignSettingsReader(() => ({ geminiDefault: null }));
  expect(aliasTarget("gemini")).toBe("gemini-4-carbon");                                     // frozen now
  const index = { catalog: { models: [] }, entriesById: new Map(), catalogIdByProviderId: new Map() };
  addForeignEntries(index);
  expect(index.entriesById.has("gemini-4-neon")).toBe(true);                                 // a facts-only row: the docs facts are committed
  expect(index.entriesById.get("gemini-4-neon").max_output_tokens.default).toBe(65536);      // the page's figure, until a list lists it
  expect(await refreshGoogleList({ token: "t", project: "p", transport: async () => new Response(JSON.stringify(LIST)), now: NOW, force: true })).toBe(true);
  expect(registryEntry("gemini-4-neon").listed).toBe(false);                                 // owned by its prefix, unlisted, until the reload
  reloadForeignList();
  expect(registryEntry("gemini-4-neon")).toMatchObject({ provider: "google", listed: true, contextWindow: 1048576, maxOutput: 262144 });
  expect(index.entriesById.get("gemini-4-neon")).toMatchObject({ display_name: "Gemini 4 Neon", context: { window: 1048576, maximum_window: 1048576 },
    max_output_tokens: { default: 262144, upper: 262144 }, default_effort: "high" });
  expect(index.entriesById.get("gemini-4-neon[1m]")).toBe(index.entriesById.get("gemini-4-neon"));
  expect(listedEntries("google").map((e) => e.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(aliasTarget("gemini")).toBe("gemini-4-carbon");                                     // the alias keeps its target (ruling 13)
  expect(signedInAtStart("google")).toBe(true);
  expect(readOwnedLedger()).toMatchObject({ "gemini-4-neon": "google" });
});
