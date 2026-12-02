import { CLIENT, ROWS, MODELS_JSON, cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { activeRecord, isSignedIn, readStore, writeStore } from "../customize/added/src/meow-openai-auth.js";
import { foreignPickerRows } from "../customize/added/src/meow-provider-choice.js";
import {
  MODEL_LIST_MAX_AGE_S, fetchModelList, modelsFile, parseModelList, readModelCache, readOpenAIStart, writeModelCache,
} from "../customize/added/src/meow-openai-models.js";
import {
  FOREIGN_ALIASES, addForeignEntries, aliasTarget, buildRegistry, foreignAnswer, foreignProviderOf, isForeignAlias, listedEntries, registryEntry,
  reloadForeignList, setForeignSettingsReader, signedInAtStart, signedInNow, _resetRegistry,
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
  expect(readModelCache("oaiapp_a")).toEqual({ fetchedAt: 100, rows: ROWS }); expect(readModelCache("oaiapp_b").rows.map((r) => r.id)).toEqual(["gpt-6-luna"]);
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
  expect(foreignProviderOf("gpt-other")).toBeNull();                    // not the active account's
  expect(registryEntry("fake-sol").listed).toBe(false);                 // every entry carries the field
});
test("readOpenAIStart: the active account's rows, never a throw", () => {
  expect(readOpenAIStart()).toEqual({ signedIn: false, clientId: null, rows: [] });
  seedOpenAI(configDir); expect(readOpenAIStart()).toEqual({ signedIn: true, clientId: CLIENT, rows: ROWS });
  fs.writeFileSync(modelsFile(), "{not json"); expect(readOpenAIStart()).toEqual({ signedIn: true, clientId: CLIENT, rows: [] });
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
  expect(FOREIGN_ALIASES).toEqual({ gpt: "openai" }); expect(aliasTarget("opus")).toBeNull();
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
test("reloadForeignList: a refreshed list replaces the rows, and the rebuilt catalog gains its entries", () => {
  seedOpenAI(configDir, { rows: [ROWS[1]] });
  const index = { catalog: { models: [] }, entriesById: new Map(), catalogIdByProviderId: new Map() };
  addForeignEntries(index);
  expect(index.entriesById.get("gpt-6-luna").context.window).toBe(272000);
  expect(index.entriesById.has("gpt-6.2-sol")).toBe(false);
  writeModelCache(CLIENT, [{ ...ROWS[0], id: "GPT-6.2-Sol" }, { ...ROWS[1], contextWindow: 300000 }], { nowS: 9 });
  reloadForeignList();
  expect(index.entriesById.get("gpt-6.2-sol").display_name).toBe("GPT-6.2-Sol");           // a model the refresh added
  expect(index.entriesById.get("gpt-6.2-sol[1m]")).toBe(index.entriesById.get("gpt-6.2-sol"));
  expect(index.catalogIdByProviderId.get("gpt-6.2-sol")).toBe("gpt-6.2-sol");
  expect(index.entriesById.get("gpt-6-luna").context.window).toBe(300000);                  // one it changed
  expect(registryEntry("gpt-6.2-sol").contextWindow).toBe(500000);
  writeModelCache(CLIENT, [ROWS[0]], { nowS: 10 }); reloadForeignList();
  expect(index.entriesById.has("gpt-6-luna")).toBe(false); expect(index.catalogIdByProviderId.has("gpt-6-luna[1m]")).toBe(false);   // one it dropped
  expect(registryEntry("gpt-6-luna")).toBeNull();
  expect(index.entriesById.has("fake-sol")).toBe(true);                                      // the fake's stay
  expect(signedInAtStart("openai")).toBe(true);
});
test("addForeignEntries on a second index does not touch the first", () => {
  seedOpenAI(configDir);
  const mk = () => ({ catalog: { models: [] }, entriesById: new Map(), catalogIdByProviderId: new Map() });
  const a = mk(), b = mk(); addForeignEntries(a); addForeignEntries(b);
  writeModelCache(CLIENT, [ROWS[0]], { nowS: 10 }); reloadForeignList();
  expect(b.entriesById.has("gpt-6-luna")).toBe(false); expect(a.entriesById.has("gpt-6-luna")).toBe(true);   // only the newest index is kept current
});
test("a refresh that drops the frozen target never leaves gpt on an id the registry does not own", () => {
  seedOpenAI(configDir);
  setForeignSettingsReader(() => ({ gptDefault: null }));
  expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");                                           // found and frozen
  writeModelCache(CLIENT, [ROWS[1]], { nowS: 10 }); reloadForeignList();
  expect(foreignProviderOf("gpt-6.2-sol")).toBeNull();                                       // the registry dropped it
  const target = aliasTarget("gpt");
  expect(target).toBe("gpt-6-luna");                                                        // re-resolved to what is listed now
  expect(foreignProviderOf(target)).toBe("openai"); expect(registryEntry("gpt").id).toBe(target);
  expect(aliasTarget("gpt")).toBe("gpt-6-luna");                                            // and frozen again
  writeModelCache(CLIENT, ROWS, { nowS: 11 }); reloadForeignList();
  expect(aliasTarget("gpt")).toBe("gpt-6-luna");                                            // a still-owned target is not re-picked
  writeModelCache(CLIENT, [], { nowS: 12 }); reloadForeignList();                           // nothing listed: no target, never an unowned id
  expect(aliasTarget("gpt")).toBeNull(); expect(registryEntry("gpt")).toMatchObject({ id: "gpt", listed: false, hasFacts: false });
  expect(foreignProviderOf("gpt")).toBe("openai");
});
test("a refresh that drops the frozen target re-resolves to gptDefault when it is still listed", () => {
  seedOpenAI(configDir);
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6.2-sol" })); expect(aliasTarget("gpt")).toBe("gpt-6.2-sol");
  setForeignSettingsReader(() => ({ gptDefault: "gpt-6-luna" }));
  writeModelCache(CLIENT, [{ ...ROWS[1], id: "gpt-6.3-new" }, ROWS[1]], { nowS: 10 }); reloadForeignList();
  expect(aliasTarget("gpt")).toBe("gpt-6-luna");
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
  expect(index.entriesById.has("gpt-6-luna")).toBe(false);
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
  seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "opus[1m]" }, { ...ROWS[0], id: "gpt-x[1m]" }, ROWS[1]] });   // a cache edited by hand
  for (const id of ["gpt-x[1m]", "gpt-x", "opus[1m]"]) { expect(registryEntry(id)).toBeNull(); expect(foreignProviderOf(id)).toBeNull(); }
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
