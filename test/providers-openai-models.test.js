import { CLIENT, ROWS, MODELS_JSON, cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { activeRecord, isSignedIn, readStore, writeStore } from "../customize/added/src/meow-openai-auth.js";
import { foreignPickerRows } from "../customize/added/src/meow-provider-choice.js";
import {
  MODEL_LIST_MAX_AGE_S, fetchModelList, modelsFile, parseModelList, readModelCache, readOpenAIStart, writeModelCache,
} from "../customize/added/src/meow-openai-models.js";
import {
  FOREIGN_ALIASES, addForeignEntries, aliasTarget, buildRegistry, foreignAnswer, foreignProviderOf, isForeignAlias, listedEntries, registryEntry,
  readOwnedLedger, reloadForeignList, setForeignLog, setForeignSettingsReader, signedInAtStart, signedInNow, unlistedRefusal, _resetRegistry,
} from "../customize/added/src/meow-models.js";

beforeEach(() => {
  _resetRegistry(); cleanProviders(); setForeignSettingsReader(null);
  delete process.env.MEOWCODE_OPENAI_API_BASE; delete process.env.MEOWCODE_OPENAI_AUTH_BASE;
});
afterEach(() => { cleanProviders(); setForeignSettingsReader(null); });

test("parseModelList keeps listed rows, in upstream's effort vocabulary", () => {
  expect(parseModelList(MODELS_JSON)).toEqual(ROWS.map((r) => expect.objectContaining(r)));
  expect(parseModelList(MODELS_JSON).map((r) => r.id)).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);
  expect(parseModelList(MODELS_JSON)[0].effortLevels).not.toContain("ultra");
  expect("parallelToolCalls" in parseModelList(MODELS_JSON)[0]).toBe(false);
  for (const junk of [null, {}, { models: "x" }, { models: [{ slug: 3, visibility: "list" }] }]) expect(parseModelList(junk)).toEqual([]);
});
test("parseModelList: defaults, strings, booleans and lowercase ids", () => {
  const one = (over) => parseModelList({ models: [{ slug: "gpt-x", visibility: "list", ...over }] })[0];
  expect(one({ supported_reasoning_levels: ["high", { effort: "low" }, { effort: "ultra" }, 3, null, "high"], default_reasoning_level: "ultra" }))
    .toMatchObject({ effortLevels: ["high", "low"], defaultEffort: "high" });                       // ultra default: no medium, first level
  expect(one({ supported_reasoning_levels: ["low", "medium"], default_reasoning_level: "ultra" }).defaultEffort).toBe("medium");
  expect(one({ supported_reasoning_levels: ["low", "high"], default_reasoning_level: "high" }).defaultEffort).toBe("high");
  expect("effortLevels" in one({ supported_reasoning_levels: ["ultra"] })).toBe(false);              // nothing usable: the registry's fallback
  expect(one({ context_window: 1.5 }).contextWindow).toBeUndefined(); expect(one({ context_window: 0 }).contextWindow).toBeUndefined();
  expect(one({ context_window: "9" }).contextWindow).toBeUndefined(); expect(one({ context_window: 9000 }).contextWindow).toBe(9000);
  expect(one({ supports_parallel_tool_calls: false }).parallelToolCalls).toBe(false);
  expect(one({ supports_parallel_tool_calls: true }).parallelToolCalls).toBe(true);
  expect(one({ input_modalities: ["text"] })).toMatchObject({ imageInput: false, pdfInput: false });
  expect(one({ input_modalities: ["image", "text"] })).toMatchObject({ imageInput: true, pdfInput: true });
  expect(one({})).toMatchObject({ imageInput: false, pdfInput: false, displayName: "gpt-x" });
  expect(one({ display_name: "GPT X", description: "d" })).toMatchObject({ displayName: "GPT X", description: "d" });
  expect(one({ slug: "GPT-6.3-Sol" }).id).toBe("gpt-6.3-sol");
  expect(parseModelList({ models: [{ slug: "a", visibility: "hide" }, { slug: "b" }, "c", null, { slug: "d", visibility: "list" }] }).map((r) => r.id)).toEqual(["d"]);
});
test("fetchModelList sends the token and nothing else", async () => {
  const seen = [];
  const rows = await fetchModelList({ token: "at-1", fetchImpl: async (url, init) => (seen.push([url, init]), new Response(JSON.stringify(MODELS_JSON))) });
  expect(rows.length).toBe(2); expect(seen[0][0]).toBe("https://api.openai.com/v1/models");
  expect(Object.fromEntries(new Headers(seen[0][1].headers))).toEqual({ authorization: "Bearer at-1", accept: "application/json" });
  await expect(fetchModelList({ token: "x", fetchImpl: async () => new Response("no", { status: 401 }) })).rejects.toThrow();
  await expect(fetchModelList({ token: "x", fetchImpl: async () => new Response("<html>") })).rejects.toThrow();
  process.env.MEOWCODE_OPENAI_API_BASE = "http://127.0.0.1:9/v1/";
  await fetchModelList({ token: "x", fetchImpl: async (url) => (seen.push([url]), new Response("{}")) });
  expect(seen.at(-1)[0]).toBe("http://127.0.0.1:9/v1/models");
});
test("the cache is keyed by account", () => {
  writeModelCache("oaiapp_a", ROWS, { nowS: 100 }); writeModelCache("oaiapp_b", ROWS.slice(1), { nowS: 200 });
  expect(readModelCache("oaiapp_a")).toEqual({ fetchedAt: 100, rows: ROWS, dropped: [] }); expect(readModelCache("oaiapp_b").rows.map((r) => r.id)).toEqual(["gpt-6-luna"]);
  expect(fs.statSync(modelsFile()).mode & 0o777).toBe(0o600); expect(readModelCache("oaiapp_c")).toBeNull();
  expect(fs.readdirSync(path.dirname(modelsFile()))).toEqual(["openai-models.json"]);     // no temp file left
  expect(MODEL_LIST_MAX_AGE_S).toBe(3600);
});
test("a corrupt or hand-edited cache reads as no cache or clean rows, never throws", () => {
  fs.mkdirSync(path.dirname(modelsFile()), { recursive: true });
  for (const text of ["{not json", "", "[]", "null", '{"version":9}', '{"accounts":{"a":5}}']) { fs.writeFileSync(modelsFile(), text); expect(readModelCache("a")).toBeNull(); }
  fs.writeFileSync(modelsFile(), JSON.stringify({ version: 1, accounts: { a: { fetchedAt: 5, rows: [{ id: "GPT-Y", effortLevels: ["low", "ultra"], contextWindow: -1 }, { id: 3 }, null] } } }));
  expect(readModelCache("a")).toMatchObject({ fetchedAt: 5, rows: [{ id: "gpt-y", effortLevels: ["low"], defaultEffort: "low" }] });
  expect(readModelCache("a").rows[0].contextWindow).toBeUndefined();
  fs.writeFileSync(modelsFile(), "{not json");
  writeModelCache("b", ROWS, { nowS: 7 });                                                  // a bad file is replaced, not fatal
  expect(readModelCache("b").fetchedAt).toBe(7);
  expect(readModelCache("a")).toBeNull();
});
test("the registry owns the active account's rows, signed out too", () => {
  seedOpenAI(configDir, { signedIn: false });
  expect(foreignProviderOf("gpt-6.2-sol")).toBe("openai");
  // hasFacts is not pinned: once Plan 1c commits the GPT docs facts, these ids have facts too
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ provider: "openai", displayName: "GPT-6.2-Sol", contextWindow: 500000, effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "low", listed: true, planLabel: "ChatGPT plan", parallelToolCalls: true, imageInput: true, pdfInput: true });
  expect(signedInAtStart("openai")).toBe(false);
  writeModelCache("oaiapp_other", [{ ...ROWS[0], id: "gpt-other" }], { nowS: 1 }); _resetRegistry();
  expect(registryEntry("gpt-other")).toMatchObject({ provider: "openai", listed: false, contextWindow: 128000 });   // not the active account's: a gpt-* id, unlisted
  expect(registryEntry("fake-sol").listed).toBe(false);                 // every entry carries the field
});
test("readOpenAIStart: the active account's rows, never a throw", () => {
  expect(readOpenAIStart()).toEqual({ signedIn: false, clientId: null, rows: [], dropped: [] });
  seedOpenAI(configDir); expect(readOpenAIStart()).toEqual({ signedIn: true, clientId: CLIENT, rows: ROWS, dropped: [] });
  fs.writeFileSync(modelsFile(), "{not json"); expect(readOpenAIStart()).toEqual({ signedIn: true, clientId: CLIENT, rows: [], dropped: [] });
});
test("a listed id with capitals is owned and routed in lower case", () => {
  seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "GPT-6.3-Sol" }, ROWS[1]] });
  expect(foreignProviderOf("GPT-6.3-Sol")).toBe("openai"); expect(foreignProviderOf("gpt-6.3-sol")).toBe("openai");
  expect(registryEntry("GPT-6.3-SOL").id).toBe("gpt-6.3-sol");
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6.3-sol" })); expect(aliasTarget("gpt")).toBe("gpt-6.3-sol");
  _resetRegistry(); setForeignSettingsReader(null); expect(aliasTarget("gpt")).toBe("gpt-6.3-sol");    // the first listed, lower case
});
test("signedInAtStart is frozen; signedInNow reads the file", () => {
  seedOpenAI(configDir); expect(signedInAtStart("openai")).toBe(true);
  const s = readStore(); s.accounts[CLIENT].refresh_token = null; writeStore(s);
  expect(signedInAtStart("openai")).toBe(true); expect(signedInNow("openai")).toBe(false);
  expect(isSignedIn(readStore())).toBe(false); expect(activeRecord(readStore()).client_id).toBe(CLIENT);
  expect([signedInAtStart("fake"), signedInNow("fake"), signedInAtStart("google"), signedInNow("google")]).toEqual([true, true, false, false]);
});
test("gpt: gptDefault when listed, else the first listed; frozen", () => {
  seedOpenAI(configDir);
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6-luna" })); expect(aliasTarget("gpt")).toBe("gpt-6-luna");
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6.2-sol" })); expect(aliasTarget("gpt")).toBe("gpt-6-luna");
  _resetRegistry(); setForeignSettingsReader(() => ({ gptDefault: "gpt-nope" })); expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");
  expect(registryEntry("GPT").id).toBe("gpt-6.2-sol"); expect(isForeignAlias("gpt")).toBe(true); expect(isForeignAlias("opus")).toBe(false);
  expect(FOREIGN_ALIASES).toEqual({ gpt: "openai", gemini: "google" }); expect(aliasTarget("opus")).toBeNull();
  for (const v of [null, undefined, 3, {}, "gpt-6-luna"]) expect(isForeignAlias(v)).toBe(false);
});
test("a settings reader that throws leaves the target unfrozen", () => {
  seedOpenAI(configDir);
  setForeignSettingsReader(() => { throw new Error("Config accessed before allowed"); }); expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6-luna" })); expect(aliasTarget("gpt")).toBe("gpt-6-luna");
});
test("no settings reader yet: not frozen", () => {
  seedOpenAI(configDir); setForeignSettingsReader(null); expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6-luna" })); expect(aliasTarget("gpt")).toBe("gpt-6-luna");
});
test("gpt with no target is owned and is a placeholder", () => {
  expect(foreignProviderOf("gpt")).toBe("openai"); expect(aliasTarget("gpt")).toBeNull();
  const e = registryEntry("gpt");
  expect(e).toMatchObject({ id: "gpt", provider: "openai", hasFacts: false, listed: false, contextWindow: 128000, planLabel: "ChatGPT plan", bytesPerToken: 4 });
  expect(e.effortWire).toEqual({ low: "low", medium: "medium", high: "high" }); expect(Object.isFrozen(e)).toBe(true);
  expect(foreignAnswer("bytesPerToken", "gpt")).toBe(4);
});
test("a list that arrives later is picked up by the alias, which was not frozen on nothing", () => {
  setForeignSettingsReader(() => ({ gptDefault: null })); expect(aliasTarget("gpt")).toBeNull();
  seedOpenAI(configDir); reloadForeignList(); expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");
});
test("reloadForeignList: a refreshed list adds rows and unlists dropped ones, and the rebuilt catalog gains its entries", () => {
  seedOpenAI(configDir, { rows: [ROWS[1]] });
  const index = { catalog: { models: [] }, entriesById: new Map(), catalogIdByProviderId: new Map() };
  addForeignEntries(index);
  expect(index.entriesById.get("gpt-6-luna").context.window).toBe(272000);
  expect(index.entriesById.has("gpt-7-nova")).toBe(false);                                  // no docs facts: not owned until a list names it
  writeModelCache(CLIENT, [{ ...ROWS[0], id: "GPT-7-Nova", displayName: "GPT-7-Nova" }, { ...ROWS[1], contextWindow: 300000 }], { nowS: 9 });
  reloadForeignList();
  expect(index.entriesById.get("gpt-7-nova").display_name).toBe("GPT-7-Nova");             // a model the refresh added
  expect(index.entriesById.get("gpt-7-nova[1m]")).toBe(index.entriesById.get("gpt-7-nova"));
  expect(index.catalogIdByProviderId.get("gpt-7-nova")).toBe("gpt-7-nova");
  expect(index.entriesById.get("gpt-6-luna").context.window).toBe(272000);                  // one already owned keeps its fields (ruling 68)
  expect(registryEntry("gpt-7-nova").contextWindow).toBe(500000);
  writeModelCache(CLIENT, [ROWS[0]], { nowS: 10 }); reloadForeignList();
  expect(index.entriesById.get("gpt-6-luna").context.window).toBe(272000);                  // one it dropped stays owned, unlisted
  expect(registryEntry("gpt-6-luna")).toMatchObject({ provider: "openai", listed: false, contextWindow: 272000 });
  expect(listedEntries("openai").map((e) => e.id)).toEqual(["gpt-6.2-sol"]);
  expect(index.entriesById.has("fake-sol")).toBe(true);                                      // the fake's stay
  expect(signedInAtStart("openai")).toBe(true);
});
test("addForeignEntries on a second index does not touch the first", () => {
  seedOpenAI(configDir);
  const mk = () => ({ catalog: { models: [] }, entriesById: new Map(), catalogIdByProviderId: new Map() });
  const a = mk(), b = mk(); addForeignEntries(a); addForeignEntries(b);
  writeModelCache(CLIENT, [...ROWS, { ...ROWS[0], id: "gpt-6.3-new" }], { nowS: 10 }); reloadForeignList();
  expect(b.entriesById.has("gpt-6.3-new")).toBe(true); expect(a.entriesById.has("gpt-6.3-new")).toBe(false);   // only the newest index is kept current
});
// Ruling 72 (a): the alias keeps its target for the process. A refresh that drops it leaves the alias
// on an owned, unlisted id that the fetch refuses, never on another model (a silent switch and an
// uncached re-send of the history).
test("a refresh that drops the frozen target keeps gpt on it, unlisted and refused", () => {
  seedOpenAI(configDir);
  setForeignSettingsReader(() => ({ gptDefault: null }));
  expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");                                           // found and frozen
  writeModelCache(CLIENT, [ROWS[1]], { nowS: 10 }); reloadForeignList();
  expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");                                           // kept, though the list dropped it
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ provider: "openai", listed: false }); // owned, unlisted
  expect(registryEntry("gpt")).toMatchObject({ id: "gpt-6.2-sol", listed: false }); expect(foreignProviderOf("gpt")).toBe("openai");
  expect(unlistedRefusal(registryEntry("gpt"))).toEqual({ code: "not_listed", message: "gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use." });
  writeModelCache(CLIENT, ROWS, { nowS: 11 }); reloadForeignList();
  expect(aliasTarget("gpt")).toBe("gpt-6.2-sol"); expect(registryEntry("gpt").listed).toBe(true);   // listed again
  writeModelCache(CLIENT, [], { nowS: 12 }); reloadForeignList();                           // nothing listed: kept, with the no-list line
  expect(aliasTarget("gpt")).toBe("gpt-6.2-sol"); expect(unlistedRefusal(registryEntry("gpt")).code).toBe("no_model_list");
  _resetRegistry(); writeModelCache(CLIENT, [ROWS[1]], { nowS: 13 });                       // a new process resolves afresh
  expect(aliasTarget("gpt")).toBe("gpt-6-luna");
});
test("a refresh that drops the frozen target never re-resolves it, even to a listed gptDefault", () => {
  seedOpenAI(configDir);
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6.2-sol" })); expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6-luna" }));
  writeModelCache(CLIENT, [{ ...ROWS[1], id: "gpt-6.3-new" }, ROWS[1]], { nowS: 10 }); reloadForeignList();
  expect(aliasTarget("gpt")).toBe("gpt-6.2-sol"); expect(registryEntry("gpt").listed).toBe(false);
  _resetRegistry(); expect(aliasTarget("gpt")).toBe("gpt-6-luna");                          // a new process takes the setting
});
// Ruling 72 (c): the ownership ledger, providers/owned.json, keeps an id a list once gave owned by its
// provider whatever the account: after the model cache is lost, corrupted or replaced by another
// account's, the id is OpenAI's, unlisted and refused, and never reaches the first-party route.
const CODEX = { id: "codex-mini-latest", displayName: "Codex Mini", imageInput: false, pdfInput: false };
const ledgerFile = () => path.join(configDir, "providers", "owned.json");
test("the ledger remembers an id a list gave after the model cache is gone or another account's", () => {
  seedOpenAI(configDir, { rows: [ROWS[0], CODEX] });
  expect(foreignProviderOf("codex-mini-latest")).toBe("openai");                             // the first build writes the ledger
  expect(JSON.parse(fs.readFileSync(ledgerFile(), "utf8"))).toEqual({ version: 1, owned: { "gpt-6.2-sol": "openai", "codex-mini-latest": "openai" } });
  expect(fs.statSync(ledgerFile()).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(path.dirname(ledgerFile())).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  fs.rmSync(modelsFile()); _resetRegistry();                                                 // the cache is lost: a new process
  expect(foreignProviderOf("codex-mini-latest")).toBe("openai");
  expect(registryEntry("codex-mini-latest")).toMatchObject({ id: "codex-mini-latest", provider: "openai", listed: false, hasFacts: false, contextWindow: 128000 });
  expect(unlistedRefusal(registryEntry("codex-mini-latest")).code).toBe("no_model_list");
  expect(listedEntries()).toEqual([]);
  seedOpenAI(configDir, { clientId: "oaiapp_other", rows: [ROWS[1]] }); _resetRegistry();   // /openai login --new: another account's list
  expect(registryEntry("codex-mini-latest")).toMatchObject({ provider: "openai", listed: false });
  expect(unlistedRefusal(registryEntry("codex-mini-latest")).message).toBe("codex-mini-latest is not on your ChatGPT plan's model list; /openai models shows the models you can use.");
  expect(readOwnedLedger()).toEqual({ "gpt-6.2-sol": "openai", "codex-mini-latest": "openai", "gpt-6-luna": "openai" });   // merged, never shrunk
  writeModelCache("oaiapp_other", [ROWS[1], CODEX], { nowS: 9 }); reloadForeignList();
  expect(registryEntry("codex-mini-latest").listed).toBe(true);                               // listed again
});
test("the ledger takes a dropped row too, and a list corrects an entry that names another owner", () => {
  seedOpenAI(configDir, { rows: [CODEX, ROWS[1]] }); writeModelCache(CLIENT, [ROWS[1]], { nowS: 9 });   // codex is a dropped row now
  fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, owned: { "codex-mini-latest": "google", "gem-x": "google", "gpt-6-luna": "google" } }));
  _resetRegistry();
  expect(foreignProviderOf("codex-mini-latest")).toBe("openai");                             // the list's row wins over the ledger
  expect(readOwnedLedger()).toEqual({ "codex-mini-latest": "openai", "gem-x": "google", "gpt-6-luna": "openai" });   // and corrects it; other entries kept
  fs.rmSync(modelsFile()); _resetRegistry();                                                 // the cache is gone: the corrected owner holds
  expect(registryEntry("codex-mini-latest")).toMatchObject({ provider: "openai", listed: false });
  expect(foreignProviderOf("gem-x")).toBe("google");
  fs.rmSync(ledgerFile()); seedOpenAI(configDir, { rows: [CODEX] }); writeModelCache(CLIENT, [ROWS[1]], { nowS: 10 }); _resetRegistry(); foreignProviderOf("gpt-6-luna");
  expect(readOwnedLedger()).toEqual({ "gpt-6-luna": "openai", "codex-mini-latest": "openai" });
});
test("the ledger never writes or reads a claude id, an upstream alias name or a key lookups can't reach", () => {   // rulings 33, 54, 56
  seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "claude-opus-5-5" }, { ...ROWS[0], id: "opus" }, { ...ROWS[0], id: "gpt-x[1m]" }, ROWS[1]] });
  expect(foreignProviderOf("gpt-6-luna")).toBe("openai");
  expect(readOwnedLedger()).toEqual({ "gpt-6-luna": "openai" });
  fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, owned: {
    "claude-opus-5-5": "openai", "Claude-X": "openai", opus: "openai", BEST: "openai", "codex-y[1m]": "openai", " codex-pad ": "openai",
    "codex-other": "nosuch", "codex-proto": "constructor", "codex-num": 7, "codex-a": "openai", "Codex-B": "openai" } }));
  fs.rmSync(modelsFile()); _resetRegistry();
  for (const id of ["claude-opus-5-5", "claude-x", "opus", "best", "codex-y", "codex-y[1m]", "codex-pad", " codex-pad ", "codex-other", "codex-proto", "codex-num"]) {
    expect(foreignProviderOf(id)).toBeNull(); expect(registryEntry(id)).toBeNull();
  }
  expect(registryEntry("codex-a")).toMatchObject({ provider: "openai", listed: false });
  expect(registryEntry("Codex-B")).toMatchObject({ id: "codex-b", provider: "openai", listed: false });
});
// Fix round 1: a ledger this code cannot read (a newer version after a rollback, an unreadable or
// unparsable file) holds other accounts' ids too, so it is never replaced by what this process knows.
test("a ledger this code can't read is left byte for byte as it is, logged once; only a missing one is created", () => {
  const logged = []; setForeignLog((line) => logged.push(line));
  try {
    const cases = [
      JSON.stringify({ version: 2, owned: { "codex-a": { provider: "openai" } } }),           // a newer version
      JSON.stringify({ version: 1, owned: { "codex-a": "openai" } }),                         // unreadable: mode 000 below
      "{not json", "null", "[]", JSON.stringify({ version: 1, owned: [["codex-a", "openai"]] }),
    ];
    for (const [i, text] of cases.entries()) {
      cleanProviders(); seedOpenAI(configDir, { rows: [CODEX] }); fs.writeFileSync(ledgerFile(), text);
      if (i === 1) fs.chmodSync(ledgerFile(), 0o000);
      _resetRegistry(); logged.length = 0;
      expect(readOwnedLedger()).toEqual({});                                                  // reads as empty, never throws
      expect(foreignProviderOf("codex-mini-latest")).toBe("openai");                         // the list still owns it
      reloadForeignList(); expect(foreignProviderOf("gpt-6-luna")).toBe("openai");          // a second build
      expect(logged).toEqual([expect.stringContaining("the model ownership ledger was left as it is")]);
      if (i === 1) { expect(logged[0]).toContain("EACCES"); fs.chmodSync(ledgerFile(), 0o600); }
      expect(fs.readFileSync(ledgerFile(), "utf8")).toBe(text);
    }
    cleanProviders(); seedOpenAI(configDir, { rows: [CODEX] }); _resetRegistry(); logged.length = 0;
    expect(foreignProviderOf("codex-mini-latest")).toBe("openai");
    expect(JSON.parse(fs.readFileSync(ledgerFile(), "utf8"))).toEqual({ version: 1, owned: { "codex-mini-latest": "openai" } });   // missing: created
    expect(logged).toEqual([]);
  } finally { setForeignLog(null); }
});
test("a rewrite keeps every entry as written, those this code refuses or can't interpret included", () => {
  const owned = { "claude-x": "openai", opus: "openai", "codex-other": "nosuch", "codex-num": 7, "gem-x": "google" };
  seedOpenAI(configDir, { rows: [CODEX] }); fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, owned })); _resetRegistry();
  expect(foreignProviderOf("codex-mini-latest")).toBe("openai");
  expect(JSON.parse(fs.readFileSync(ledgerFile(), "utf8"))).toEqual({ version: 1, owned: { ...owned, "codex-mini-latest": "openai" } });
  for (const id of ["claude-x", "opus", "codex-other", "codex-num"]) expect(foreignProviderOf(id)).toBeNull();   // still never read
});
test("an entry another process writes between this build's read and its write survives", () => {   // ruling 79
  seedOpenAI(configDir, { rows: [CODEX] }); _resetRegistry();
  const real = fs.readFileSync.bind(fs); let injected = false;
  const spy = spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => {
    try { return real(file, ...rest); } finally {
      if (!injected && file === ledgerFile()) {                                               // right after the build's own read
        injected = true;
        fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, owned: { "codex-elsewhere": "openai" } }));
      }
    }
  });
  try { expect(foreignProviderOf("codex-mini-latest")).toBe("openai"); } finally { spy.mockRestore(); }
  expect(injected).toBe(true);
  expect(readOwnedLedger()).toEqual({ "codex-elsewhere": "openai", "codex-mini-latest": "openai" });
});
test("a ledger write that fails is logged and fails nothing", () => {
  seedOpenAI(configDir, { rows: [CODEX] }); _resetRegistry();
  const logged = []; setForeignLog((line) => logged.push(line));
  const spy = spyOn(fs, "renameSync").mockImplementation(() => { throw Object.assign(new Error("no"), { code: "EIO" }); });
  try {
    expect(foreignProviderOf("codex-mini-latest")).toBe("openai"); expect(registryEntry("codex-mini-latest").listed).toBe(true);
    expect(logged).toEqual(["[meow-provider] the model ownership ledger was not written (EIO)"]);
    expect(fs.existsSync(ledgerFile())).toBe(false);
    expect(fs.readdirSync(path.dirname(ledgerFile())).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  } finally { spy.mockRestore(); setForeignLog(null); }
});
test("buildRegistry lowercases every source's keys itself, without a cleaned row", () => {
  const r = buildRegistry({
    handKept: { "GPT-F": { knowledgeCutoff: "May 2026" } },
    facts: { "GPT-F": { provider: "openai", displayName: "F", maxOutput: 64000 } },
    listed: { openai: [{ id: "GPT-X", displayName: "X" }, { id: "Gpt-F", displayName: "F listed" }] }, fakeEnabled: false });
  expect([...r.keys()].sort()).toEqual(["gpt-f", "gpt-x"]);
  expect(r.get("gpt-x")).toMatchObject({ id: "gpt-x", provider: "openai", listed: true });
  expect(r.get("gpt-f")).toMatchObject({ id: "gpt-f", hasFacts: true, listed: true, maxOutput: 64000, knowledgeCutoff: "May 2026", displayName: "F listed" });
});
test("an id in capitals reaches the registry owned from every entry point", () => {
  seedOpenAI(configDir);
  // typed by the user: any case, with [1m], in a model-facts object
  for (const typed of ["GPT-6.2-SOL", " Gpt-6.2-Sol ", "gpt-6.2-sol[1M]", { model: "GPT-6.2-Sol" }]) { expect(foreignProviderOf(typed)).toBe("openai"); expect(registryEntry(typed).id).toBe("gpt-6.2-sol"); }
  // the setting, as the reader hands it over
  setForeignSettingsReader(() => ({ gptDefault: "GPT-6-LUNA" })); expect(aliasTarget("gpt")).toBe("gpt-6-luna"); expect(foreignProviderOf(aliasTarget("gpt"))).toBe("openai");
  // a cache file edited by hand with capitals, read from disk at start
  fs.writeFileSync(modelsFile(), JSON.stringify({ version: 1, accounts: { [CLIENT]: { fetchedAt: 1, rows: [{ id: "GPT-Hand", displayName: "Hand", imageInput: true }] } } }));
  _resetRegistry(); setForeignSettingsReader(null);
  expect(readOpenAIStart().rows.map((r) => r.id)).toEqual(["gpt-hand"]);
  expect(foreignProviderOf("GPT-Hand")).toBe("openai"); expect(aliasTarget("gpt")).toBe("gpt-hand");
  // a list that arrives with capitals through the network parse
  expect(parseModelList({ models: [{ slug: "GPT-Net", visibility: "list" }] }).map((r) => r.id)).toEqual(["gpt-net"]);
});
test("a list never owns a claude id, and its catalog row is never touched", () => {
  const r = buildRegistry({ facts: { "Claude-F": { provider: "openai" } }, handKept: {}, listed: { openai: [{ id: "Claude-Opus-5-5" }, { id: "claude-x" }, { id: "gpt-ok" }] }, fakeEnabled: false });
  expect([...r.keys()]).toEqual(["gpt-ok"]);
  const claudeRow = { id: "claude-opus-5-5", provider_ids: { first_party: "claude-opus-5-5" } };
  seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "claude-opus-5-5" }, ROWS[1]] });          // a cache row naming a Claude model
  expect(readOpenAIStart().rows.map((x) => x.id)).toEqual(["claude-opus-5-5", "gpt-6-luna"]);
  for (const id of ["claude-opus-5-5", "Claude-Opus-5-5", "claude-opus-5-5[1m]"]) { expect(foreignProviderOf(id)).toBeNull(); expect(registryEntry(id)).toBeNull(); }
  expect(foreignProviderOf("gpt-6-luna")).toBe("openai");
  const index = { catalog: { models: [claudeRow] }, entriesById: new Map([["claude-opus-5-5", claudeRow]]), catalogIdByProviderId: new Map([["claude-opus-5-5", "claude-opus-5-5"]]) };
  addForeignEntries(index);
  expect(index.entriesById.get("claude-opus-5-5")).toBe(claudeRow); expect(index.entriesById.has("gpt-6-luna")).toBe(true);
  writeModelCache(CLIENT, [{ ...ROWS[0], id: "claude-opus-5-5" }], { nowS: 5 }); reloadForeignList();
  expect(index.entriesById.get("claude-opus-5-5")).toBe(claudeRow); expect(index.catalogIdByProviderId.get("claude-opus-5-5")).toBe("claude-opus-5-5");
  expect(registryEntry("gpt-6-luna").listed).toBe(false); expect(listedEntries()).toEqual([]);   // dropped: owned, unlisted
  expect(readModelCache(CLIENT).dropped.map((r) => r.id)).toEqual(["gpt-6-luna"]);            // the row the list left out is kept as dropped
  _resetRegistry(); expect(foreignProviderOf("claude-opus-5-5")).toBeNull();
});
test("a list or cache never owns one of upstream's alias names", () => {
  const names = ["opus", "Sonnet", "HAIKU", "fable", "OpusPlan", "best"];
  const r = buildRegistry({ facts: { Opus: { provider: "openai" }, best: { provider: "openai" } }, handKept: {}, listed: { openai: [...names.map((id) => ({ id })), { id: "gpt-ok" }] }, fakeEnabled: false });
  expect([...r.keys()]).toEqual(["gpt-ok"]);
  seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "opus" }, { ...ROWS[0], id: "Best" }, ROWS[1]] });   // a cache edited by hand
  for (const id of ["opus", "OPUS", "opus[1m]", "best", "Best"]) { expect(foreignProviderOf(id)).toBeNull(); expect(registryEntry(id)).toBeNull(); }
  expect(foreignProviderOf("gpt-6-luna")).toBe("openai");
  expect(aliasTarget("gpt")).toBe("gpt-6-luna");                                               // the alias skips the refused rows
});
test("a list or cache row lookups could never reach is refused, so the picker never meets it", () => {   // ruling 56
  const r = buildRegistry({ facts: {}, handKept: {}, listed: { openai: [{ id: "gpt-x[1m]" }, { id: "opus[1m]" }, { id: " gpt-pad " }, { id: "GPT-OK" }] }, fakeEnabled: false });
  expect([...r.keys()]).toEqual(["gpt-ok"]);
  // ruling 72 (d): docs facts keys get the same check, and a facts row must name a provider of its own
  const facts = { "gpt-f[1m]": { provider: "openai" }, " gpt-fpad ": { provider: "openai" }, "opus[1m]": { provider: "openai" }, "GPT-FOK": { provider: "openai" }, "gpt-fproto": { provider: "constructor" } };
  expect([...buildRegistry({ facts, handKept: {}, listed: {}, fakeEnabled: false }).keys()]).toEqual(["gpt-fok"]);
  seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "opus[1m]" }, { ...ROWS[0], id: "gpt-x[1m]" }, ROWS[1]] });   // a cache edited by hand
  expect(registryEntry("opus[1m]")).toBeNull(); expect(foreignProviderOf("opus[1m]")).toBeNull();
  // gpt-x is OpenAI's by its prefix (ruling 68), never from the refused row: conservative and unlisted
  for (const id of ["gpt-x[1m]", "gpt-x"]) expect(registryEntry(id)).toMatchObject({ id: "gpt-x", provider: "openai", listed: false, displayName: "gpt-x", contextWindow: 128000 });
  expect(listedEntries().map((e) => e.id)).toEqual(["gpt-6-luna"]);
  expect(foreignPickerRows([]).map((row) => row.value)).toEqual(["gpt-6-luna"]);
  expect(registryEntry("gpt-6-luna[1m]").id).toBe("gpt-6-luna");                              // a normal listed id still works
});
test("the catalog re-sync leaves a key it did not add, even one that appeared under its own key", () => {
  seedOpenAI(configDir);
  const index = { catalog: { models: [] }, entriesById: new Map(), catalogIdByProviderId: new Map() };
  addForeignEntries(index);
  const replaced = { id: "gpt-6-luna", replaced: true };
  index.entriesById.set("gpt-6-luna", replaced);                                               // someone replaced our row
  writeModelCache(CLIENT, [ROWS[0]], { nowS: 5 }); reloadForeignList();
  expect(index.entriesById.get("gpt-6-luna")).toBe(replaced);
});
test("reloadForeignList takes the sign-in snapshot first", () => {
  seedOpenAI(configDir, { signedIn: false });                                                  // signed out when the process starts
  reloadForeignList();                                                                          // nothing has read the registry yet
  seedOpenAI(configDir);                                                                        // a login happens after
  expect(signedInAtStart("openai")).toBe(false); expect(signedInNow("openai")).toBe(true);
});

// Ruling 68 (a): ownership never shrinks within a process, and an owned entry keeps its fields.
test("a reload keeps every id it has owned, unlisting a dropped one, and freezes owned entries' fields", () => {
  seedOpenAI(configDir);
  const sol = registryEntry("gpt-6.2-sol");
  expect(sol).toMatchObject({ listed: true, defaultEffort: "low", parallelToolCalls: true, effortLevels: ["low", "medium", "high", "xhigh", "max"] });
  // a refresh that changes the in-use model's fields and drops luna
  writeModelCache(CLIENT, [{ ...ROWS[0], defaultEffort: "high", effortLevels: ["medium", "high"], parallelToolCalls: false, contextWindow: 9000 }], { nowS: 5 });
  reloadForeignList();
  expect(registryEntry("gpt-6.2-sol")).toBe(sol);                                             // the very entry: nothing changed mid-session
  expect(registryEntry("gpt-6-luna")).toMatchObject({ id: "gpt-6-luna", provider: "openai", listed: false, contextWindow: 272000, defaultEffort: "medium" });
  expect(Object.isFrozen(registryEntry("gpt-6-luna"))).toBe(true);
  // the cache lost the whole account: still owned, unlisted, still its first fields
  cleanProviders(); seedOpenAI(configDir, { rows: null }); reloadForeignList();
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ listed: false, defaultEffort: "low", parallelToolCalls: true });
  expect(registryEntry("gpt-6-luna").listed).toBe(false); expect(listedEntries()).toEqual([]);
  // listed again: listed, with the fields it was first built with
  writeModelCache(CLIENT, [{ ...ROWS[1], defaultEffort: "low" }], { nowS: 6 }); reloadForeignList();
  expect(registryEntry("gpt-6-luna")).toMatchObject({ listed: true, defaultEffort: "medium" });
  expect(listedEntries().map((e) => e.id)).toEqual(["gpt-6-luna"]);
  // a new id is owned with the list's fields, as before
  writeModelCache(CLIENT, [ROWS[1], { ...ROWS[0], id: "gpt-6.3-new", defaultEffort: "xhigh" }], { nowS: 7 }); reloadForeignList();
  expect(registryEntry("gpt-6.3-new")).toMatchObject({ listed: true, defaultEffort: "xhigh" });
});
test("the cache keeps a dropped row as dropped, so a restart still owns it unlisted", () => {
  seedOpenAI(configDir);
  writeModelCache(CLIENT, [ROWS[1]], { nowS: 5 });
  expect(readModelCache(CLIENT)).toEqual({ fetchedAt: 5, rows: [ROWS[1]], dropped: [ROWS[0]] });
  writeModelCache(CLIENT, [{ ...ROWS[0], id: "gpt-6.3-new" }], { nowS: 6 });                  // dropped again: kept, as it last was
  expect(readModelCache(CLIENT).dropped.map((r) => r.id)).toEqual(["gpt-6-luna", "gpt-6.2-sol"]);
  writeModelCache(CLIENT, ROWS, { nowS: 7 });                                                  // listed again: no longer dropped
  expect(readModelCache(CLIENT)).toEqual({ fetchedAt: 7, rows: ROWS, dropped: [{ ...ROWS[0], id: "gpt-6.3-new" }] });
  writeModelCache(CLIENT, [ROWS[1]], { nowS: 8 }); _resetRegistry();                           // a new process
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ provider: "openai", listed: false, contextWindow: 500000, defaultEffort: "low" });
  expect(listedEntries().map((e) => e.id)).toEqual(["gpt-6-luna"]);
  // a hand-edited file naming an id in both lists: listed wins
  fs.writeFileSync(modelsFile(), JSON.stringify({ version: 1, accounts: { [CLIENT]: { fetchedAt: 1, rows: [ROWS[0]], dropped: [ROWS[0], ROWS[1], "junk"] } } }));
  expect(readModelCache(CLIENT).dropped).toEqual([ROWS[1]]);
  const r = buildRegistry({ facts: {}, handKept: {}, listed: { openai: [ROWS[0]] }, unlisted: { openai: [ROWS[0], ROWS[1], { id: "claude-x" }] }, fakeEnabled: false });
  expect([...r.keys()]).toEqual(["gpt-6.2-sol", "gpt-6-luna"]); expect(r.get("gpt-6.2-sol").listed).toBe(true); expect(r.get("gpt-6-luna").listed).toBe(false);
});
// Ruling 68 (b): gpt and every gpt-* id are OpenAI's; the refusals of rulings 33, 54 and 56 still hold.
test("every gpt-* id is owned by openai, unlisted and conservative when no list names it", () => {
  expect(registryEntry("gpt-7-nova")).toMatchObject({ id: "gpt-7-nova", provider: "openai", listed: false, hasFacts: false, contextWindow: 128000, defaultEffort: "medium" });
  for (const id of ["GPT-7-Nova", "gpt-7-nova[1m]", { model: "gpt-7-nova" }]) expect(foreignProviderOf(id)).toBe("openai");
  expect(foreignProviderOf("gpt")).toBe("openai");
  for (const id of ["gpt5", "gptx", "claude-gpt-1", "opus", "sonnet[1m]"]) expect(foreignProviderOf(id)).toBeNull();
  expect(listedEntries()).toEqual([]);
  const NOVA = { ...ROWS[0], id: "gpt-7-nova", displayName: "GPT-7-Nova", effortLevels: ["low", "high"], defaultEffort: "high" };
  seedOpenAI(configDir, { rows: [NOVA, ...ROWS] }); reloadForeignList();
  expect(registryEntry("gpt-7-nova")).toMatchObject({ listed: true, hasFacts: false, contextWindow: 500000, effortLevels: ["low", "high"], defaultEffort: "high" });   // a stray is never frozen
});
// Preflight I4: an entry the registry owned before any list listed it (a docs-facts one, with no
// model cache yet) was never sent, so the first list that lists it gives its fields; from then on
// ruling 68 freezes them.
test("a docs-facts entry takes its fields from the first list that lists it, then keeps them", () => {
  seedOpenAI(configDir, { rows: [] });
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ hasFacts: true, listed: false, contextWindow: 272000, effortLevels: ["low", "medium", "high"] });
  writeModelCache(CLIENT, [{ ...ROWS[0], effortLevels: ["low", "high"], defaultEffort: "high" }], { nowS: 9 }); reloadForeignList();
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ listed: true, hasFacts: true, contextWindow: 500000, effortLevels: ["low", "high"], defaultEffort: "high", displayName: "GPT-6.2-Sol" });
  writeModelCache(CLIENT, [ROWS[0]], { nowS: 10 }); reloadForeignList();
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ listed: true, effortLevels: ["low", "high"], defaultEffort: "high" });   // listed once: frozen
  writeModelCache(CLIENT, [], { nowS: 11 }); reloadForeignList(); writeModelCache(CLIENT, [ROWS[0]], { nowS: 12 }); reloadForeignList();
  expect(registryEntry("gpt-6.2-sol")).toMatchObject({ listed: true, effortLevels: ["low", "high"] });                          // dropped and listed again: still frozen
});
