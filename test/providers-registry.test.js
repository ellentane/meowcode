import "./support/provider-env.js";
import { beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { windowsFile } from "./support/provider-env.js";
import {
  FOREIGN_FORKS_OFF, addForeignEntries, buildRegistry, catalogEntryFor, contextWindowOf, foreignAnswer,
  effectiveSubagentProviders, subagentProvidersSaved, foreignForkOff, foreignProviderOf, learnContextWindow, providerInfo, registryEntries, registryEntry, _resetRegistry,
} from "../customize/added/src/meow-models.js";
import { DOCS_FACTS } from "../customize/added/src/meow-models-facts.js";

const SRC = new URL("../customize/added/src", import.meta.url).pathname;
// The existing read is not recursive, so the commands directory gets its own.
const providerModules = () => [
  ...fs.readdirSync(SRC).filter((f) => /^(meow-models.*|meow-provider-.*|meow-fake-wire|meow-openai-.*|meow-cache-monitor)\.js$/.test(f)).map((f) => path.join(SRC, f)),
  ...fs.readdirSync(path.join(SRC, "commands")).filter((f) => f === "openai-command.js").map((f) => path.join(SRC, "commands", f)),
];

beforeEach(() => _resetRegistry());

test("only the fake's ids are owned in 1a, and only with MEOWCODE_FAKE_PROVIDER", () => {
  expect(foreignProviderOf("fake-sol")).toBe("fake");
  expect(foreignProviderOf("fake-luna")).toBe("fake");
  for (const id of ["claude-opus-5-5", "haiku", "", undefined, null, 42]) expect(foreignProviderOf(id)).toBeNull();
  expect(foreignProviderOf("gpt-6.1-sol")).toBe("openai");   // ruling 68: every gpt-* id is OpenAI's, listed or not
  const saved = process.env.MEOWCODE_FAKE_PROVIDER; delete process.env.MEOWCODE_FAKE_PROVIDER; _resetRegistry();
  expect(foreignProviderOf("fake-sol")).toBeNull();
  process.env.MEOWCODE_FAKE_PROVIDER = saved;
});
test("ids are matched case-blind and without [1m]", () => {           // Review Focus 2
  for (const id of ["Fake-Sol", " fake-sol ", "fake-sol[1m]", "FAKE-SOL[1M]"]) expect(foreignProviderOf(id)).toBe("fake");
  expect(registryEntry("Fake-Sol[1m]").id).toBe("fake-sol");
});
test("a model-facts object is looked up by its model", () => {         // Review Focus 5
  expect(foreignProviderOf({ model: "Fake-Sol", canonical: "fake-sol" })).toBe("fake");
  expect(registryEntry({ model: "fake-luna" }).id).toBe("fake-luna");
  expect(foreignAnswer("betas", { model: "fake-sol", canonical: "fake-sol" })).toEqual([]);
  expect(foreignProviderOf({})).toBeNull();
  expect(foreignProviderOf({ model: 7 })).toBeNull();
});
test("merge: window is min(docs, hand cap); listed-only ids get conservative defaults", () => {
  const r = buildRegistry({
    handKept: { "gpt-x": { contextCap: 300000 } },
    facts: { "gpt-x": { provider: "openai", displayName: "GPT X", contextWindow: 400000, maxOutput: 64000, effortLevels: ["low","medium","high","xhigh"], defaultEffort: "medium", knowledgeCutoff: "May 2026" } },
    listed: { openai: [{ id: "gpt-new", displayName: "GPT New" }] }, fakeEnabled: false });
  expect(r.get("gpt-x")).toMatchObject({ provider: "openai", contextWindow: 300000, maxOutput: 64000, hasFacts: true, planLabel: "ChatGPT plan", bytesPerToken: 4 });
  expect(r.get("gpt-new")).toMatchObject({ hasFacts: false, contextWindow: 128000, maxOutput: 32000, effortLevels: ["low","medium","high"], defaultEffort: "medium", displayName: "GPT New" });
  expect(buildRegistry({ handKept: { "gpt-y": { contextCap: 1 } }, facts: {}, listed: {}, fakeEnabled: false }).size).toBe(0);   // a hand-kept row owns nothing
  const live = buildRegistry({ handKept: { "gpt-x": { contextCap: 300000 } }, facts: { "gpt-x": { provider: "openai", contextWindow: 400000, effortLevels: ["low","medium","high"] } },
    listed: { openai: [{ id: "gpt-x", displayName: "GPT-X", contextWindow: 272000, effortLevels: ["low","medium","high","xhigh","max"], defaultEffort: "medium" }] }, fakeEnabled: false });
  expect(live.get("gpt-x")).toMatchObject({ contextWindow: 272000, effortLevels: ["low","medium","high","xhigh","max"], displayName: "GPT-X", hasFacts: true });   // the live list wins
});
test("facts' modalities give image and PDF input; empty facts fields don't override; the provider's plan cap", () => {
  const r = buildRegistry({ handKept: {}, listed: {}, fakeEnabled: false,
    facts: { "gpt-a": { provider: "openai", displayName: "GPT A", contextWindow: 1050000, effortLevels: [], defaultEffort: null, modalities: ["text", "image"] } } });
  expect(r.get("gpt-a")).toMatchObject({ imageInput: true, pdfInput: true, contextWindow: 272000, effortLevels: ["low", "medium", "high"], defaultEffort: "medium", hasFacts: true });
  expect(buildRegistry({ handKept: { "gpt-a": { contextCap: 200000 } }, listed: {}, fakeEnabled: false, facts: { "gpt-a": { provider: "openai", contextWindow: 1050000 } } }).get("gpt-a").contextWindow).toBe(200000);
  expect(buildRegistry({ handKept: {}, listed: {}, fakeEnabled: false, facts: { "gpt-a": { provider: "openai", modalities: [] } } }).get("gpt-a")).toMatchObject({ imageInput: false, pdfInput: false });
  expect(buildRegistry({ handKept: {}, listed: {}, fakeEnabled: false, facts: { "gem-c": { provider: "google", contextWindow: 1000000 } } }).get("gem-c").contextWindow).toBe(1000000);   // no cap for google
  const listed = buildRegistry({ handKept: {}, fakeEnabled: false, facts: { "gpt-a": { provider: "openai", contextWindow: 1050000 } }, listed: { openai: [{ id: "gpt-a", contextWindow: 400000 }] } });
  expect(listed.get("gpt-a").contextWindow).toBe(400000);                                  // the account's window is not cut
});
test("merge: modalities, cutoff, parallel calls and wire map", () => {
  const r = buildRegistry({
    handKept: { "gem-a": { knowledgeCutoff: "June 2026", displayName: "Gem A" } },
    facts: { "gem-a": { provider: "google", modalities: ["text", "image", "pdf"] } },
    listed: { google: [{ id: "gem-b", imageInput: true, parallelToolCalls: true }] }, fakeEnabled: false });
  expect(r.get("gem-a")).toMatchObject({ imageInput: true, pdfInput: true, knowledgeCutoff: "June 2026", displayName: "Gem A", parallelToolCalls: true,
    effortForm: "suffix+thinkingLevel", effortWire: { low: "low", medium: "medium", high: "high" }, planLabel: "Antigravity plan" });
  expect(r.get("gem-b")).toMatchObject({ imageInput: true, pdfInput: false, parallelToolCalls: true, displayName: "gem-b", knowledgeCutoff: null });
});
test("the catalog entry for fake-sol", () => {
  expect(catalogEntryFor(registryEntry("fake-sol"))).toEqual({
    id: "fake-sol", family: "other", display_name: "Fake Sol", knowledge_cutoff: "January 2026",
    provider_ids: { first_party: "fake-sol" }, context: { window: 200000, maximum_window: 200000 },
    max_output_tokens: { default: 32000, upper: 32000 },
    pricing: { input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, web_search: 0 },
    capabilities: ["effort", "adaptive_thinking", "xhigh_effort"], default_effort: "medium",
    image_limits: { maxWidth: 2048, maxHeight: 2048 } });
});
test("the catalog entry leaves out null cutoff and image limits", () => {
  const c = catalogEntryFor(registryEntry("fake-luna"));
  expect("knowledge_cutoff" in c).toBe(false);
  expect("image_limits" in c).toBe(false);
  expect(c.capabilities).toEqual(["effort", "adaptive_thinking"]);
  expect(c.default_effort).toBe("high");
});
test("addForeignEntries adds each id and its [1m] form to the index maps, and leaves catalog.models alone", () => {
  const claude = { id: "claude-x", provider_ids: { first_party: "claude-x" } };
  const index = { catalog: { models: [claude] }, entriesById: new Map([["claude-x", claude]]), catalogIdByProviderId: new Map([["claude-x", "claude-x"]]) };
  expect(addForeignEntries(index)).toBe(index);
  expect(index.entriesById.get("fake-sol").display_name).toBe("Fake Sol");
  expect(index.entriesById.get("fake-luna[1m]")).toBe(index.entriesById.get("fake-luna"));
  expect(index.catalogIdByProviderId.get("fake-sol")).toBe("fake-sol");
  expect(index.catalogIdByProviderId.get("fake-sol[1m]")).toBe("fake-sol");
  expect(index.catalog.models).toEqual([claude]);
});
test("guard answers", () => {
  expect(foreignAnswer("contextWindow", "fake-luna")).toBe(100000);
  expect(foreignAnswer("xhighEffort", "fake-sol")).toBe(true);
  expect(foreignAnswer("maxEffort", "fake-sol")).toBe(false);
  expect(foreignAnswer("pdf", "fake-luna")).toBe(false);
  expect(foreignAnswer("bytesPerToken", "fake-sol")).toBe(4);
  expect(foreignAnswer("costUsd", "fake-sol")).toBe(0);
  const a = foreignAnswer("betas", "fake-sol"), b = foreignAnswer("betas", "fake-sol");
  expect(a).toEqual([]); expect(a).not.toBe(b);                       // callers mutate it
  for (const k of ["midConversationSystem","toolSearchModel","toolSearch","interleavedThinking","rejectsDisabledThinking","structuredOutputs","contextManagement","promptCaching"]) expect(foreignAnswer(k, "fake-sol")).toBe(false);
  expect(() => foreignAnswer("nope", "fake-sol")).toThrow();
});
test("registry accessors", () => {
  // the docs facts' ids are owned at every build, signed in or not; with no list, nothing else
  const factsIds = (provider) => Object.keys(DOCS_FACTS).filter((id) => DOCS_FACTS[id].provider === provider).sort();
  expect(factsIds("openai")).toContain("gpt-6.2-sol");
  expect(registryEntries().map((e) => e.id).sort()).toEqual(["fake-luna", "fake-sol", ...Object.keys(DOCS_FACTS)].sort());
  expect(registryEntries("openai").map((e) => e.id).sort()).toEqual(factsIds("openai"));
  expect(registryEntries("openai").every((e) => e.hasFacts && !e.listed)).toBe(true);
  expect(registryEntry("claude-opus-5-5")).toBeNull();
  expect(providerInfo("fake").idTag).toBe("fk");
  expect(providerInfo("openai").login).toBe("/openai login");
  expect(contextWindowOf("claude-opus-5-5")).toBeNull();
});
test("learnContextWindow persists M and applies it at once", () => {
  learnContextWindow("fake-sol", 150000);
  expect(contextWindowOf("fake-sol")).toBe(150000);
  expect(registryEntry("fake-sol").contextWindow).toBe(150000);
  expect(foreignAnswer("contextWindow", { model: "fake-sol" })).toBe(150000);
  expect(catalogEntryFor(registryEntry("fake-sol")).context).toEqual({ window: 150000, maximum_window: 150000 });
  expect(JSON.parse(fs.readFileSync(windowsFile, "utf8"))).toEqual({ "fake-sol": 150000 });
  _resetRegistry();
  expect(contextWindowOf("fake-sol")).toBe(150000);
});
test("a corrupt windows.json is ignored", () => {                      // Review Focus 4
  fs.writeFileSync(windowsFile, "{not json"); _resetRegistry();
  expect(contextWindowOf("fake-sol")).toBe(200000);
  fs.chmodSync(path.dirname(windowsFile), 0o500);
  expect(() => learnContextWindow("fake-sol", 120000)).not.toThrow();
  expect(contextWindowOf("fake-sol")).toBe(120000);
  fs.chmodSync(path.dirname(windowsFile), 0o700);
});
test("a windows.json with junk values keeps only positive numbers", () => {
  fs.writeFileSync(windowsFile, JSON.stringify({ "fake-sol": "big", "fake-luna": 90000, x: -1 })); _resetRegistry();
  expect(contextWindowOf("fake-sol")).toBe(200000);
  expect(contextWindowOf("fake-luna")).toBe(90000);
});
test("foreignForkOff", () => {
  for (const l of FOREIGN_FORKS_OFF) { expect(foreignForkOff(l, "fake-sol")).toBe(true); expect(foreignForkOff(l, "claude-opus-5-5")).toBe(false); }
  for (const l of ["compact","reactive-compact","side_question","agent_summary","extract_memories","rename","plugin_model_fork"]) expect(foreignForkOff(l, "fake-sol")).toBe(false);
});
test("added provider modules are ASCII and never name the upstream provider lookup", () => {
  const files = providerModules();
  expect(files.length).toBeGreaterThanOrEqual(3);
  for (const f of files) {                                              // meow-models*.js, meow-provider-*.js, meow-fake-wire.js, meow-openai-*.js, meow-cache-monitor.js, commands/openai-command.js that exist
    const text = fs.readFileSync(f, "utf8");
    expect(/[^\x00-\x7f]/.test(text)).toBe(false);
    expect(text.includes("getModelProvider(")).toBe(false);
  }
});

test("the effective subagent providers: openai when signed in at start, unless set; fake while enabled", () => {
  const at = (v) => ({ signedInAtStart: (p) => p === "openai" && v });
  expect(effectiveSubagentProviders({ subagentProviders: null }, at(true))).toEqual(["openai", "fake"]);
  expect(effectiveSubagentProviders({ subagentProviders: null }, at(false))).toEqual(["fake"]);
  expect(effectiveSubagentProviders({ subagentProviders: [] }, at(true))).toEqual(["fake"]);
  expect(effectiveSubagentProviders({ subagentProviders: ["openai", "google"] }, at(false))).toEqual(["openai", "google", "fake"]);
  const saved = process.env.MEOWCODE_FAKE_PROVIDER; delete process.env.MEOWCODE_FAKE_PROVIDER;
  try { expect(effectiveSubagentProviders({ subagentProviders: null }, at(true))).toEqual(["openai"]); } finally { process.env.MEOWCODE_FAKE_PROVIDER = saved; }
});

// Ruling 133: a list is saved when the raw setting is an array, [] ("none") included; unset is null
test("the subagent providers are saved only when the setting is a list", () => {
  for (const v of [[], ["openai"], ["openai", "google"]]) expect(subagentProvidersSaved({ subagentProviders: v }), JSON.stringify(v)).toBe(true);
  for (const s of [{ subagentProviders: null }, { subagentProviders: undefined }, {}, null, undefined]) expect(subagentProvidersSaved(s), JSON.stringify(s)).toBe(false);
});
