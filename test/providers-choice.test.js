// Patch 80 (provider choice) on the files a build produced: upstream's model choice answers from
// the registry. `gpt` resolves where `opus` does, /model validates a registry id without a server
// probe, the picker offers the account's listed models, a Haiku helper never falls to a registry
// main model, /cost shows a registry id as plan-billed, a refused registry subagent model is
// kept rather than swapped, and the access fallback's host models never cross providers.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { CLIENT, ROWS, cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch, { CHOICE_FILES } from "../customize/patches/80-provider-choice.js";
import { AnchorMissing } from "../tools/fork/lib/patch.js";
import { removeTrees, roundTrip, treeFrom } from "./support/patch-tree.js";
import { ENGINE, SRC, cpcLink, engineLink, linked } from "./support/upstream.js";

// the files the patch writes in the 2.1.337 build: the /model picker's rows moved out of the
// session module into the enabled-model-options module, the one holding the picker's hint text
const FILES = CHOICE_FILES;

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;
// the tree's own modules: the linked upstream code imports these instances
const { _resetRegistry, setForeignSettingsReader } = present ? await import(path.join(SRC, "meow-models.js")) : {};
const { readStore, writeStore } = present ? await import(path.join(SRC, "meow-openai-auth.js")) : {};
const { foreignValidation, foreignPickerRows, foreignCostLabel } = present ? await import(path.join(SRC, "meow-provider-choice.js")) : {};

// The config leaves each function reaches, found by running it and standing in each one that throws
// "Config accessed before allowed" in a test process. The picker's leaves (the model-access
// cache, the org default, the additional-options setting and, once earlier tests have warmed
// upstream's state, the fast-mode price suffix) are read inside the provider cache module, so the
// picker stands in for the names its own module calls them through: a session with no org
// default, no allowlist, no extra options, no denied models, no Fable and no fast-mode hint. The
// Haiku functions, formatUsageByModel and resolveSubagentModel reach no config leaf once each
// test's own stands are in (found by running them).
const PICKER_STANDS = {
  getResolvedModelSetting: () => ({ setting: "opus", attribution: "default" }), getModelSetting: () => "opus", hasEnforcedAvailableModel: () => false,
  getAdditionalModelOptions: () => [], isFableAvailable: () => false, getCurrentlyDeniedModels: () => [], isModelAllowed: () => true, getModelFastModeSuffix: () => "",
};
const HAIKU_STANDS = {};
const COST_STANDS = {};
const SUBAGENT_STANDS = {};

// buildAvailabilityFallbackChain's session state: a fresh session (as providers-errors.test.js).
const freshFallbackState = () => ({
  ladders: new Map(), rungIndex: new Map(), refused: new Map(), answeredAt: new Map(), formerHeads: new Set(), configured: new Set(),
  sessionFallbacks: [], tierMoveListeners: new Set(), checks: new Map(), conversationSizes: new Map(), failedChecks: new Map(),
});
const CHAIN_STANDS = { getModelAccessFallbackState: freshFallbackState, isModelFallbackDisabled2: () => false, setConfiguredModels: () => {} };
// The access fallback's leaves: the host-managed switch and the feature gate its gate function
// (the one holding "tengu_mossy_crown") reads, and the selectability checks (all on). The switch's
// name is read from that gate's own text, as the minified name changes between releases.
const accessStands = () => {
  const engine = fs.readFileSync(path.join(SRC, ENGINE), "utf8");
  const gate = /return !([\w$]+)\(\) && [\w$]+\([\w$]+\) === "firstParty" && [\w$]+\("tengu_mossy_crown", true\);/.exec(engine);
  if (!gate) throw new Error("the access fallback's gate (holding \"tengu_mossy_crown\") no longer reads `!<switch>() && <provider>(<model>) === \"firstParty\" && <flag>(\"tengu_mossy_crown\", true)`");
  return { [gate[1]]: () => false, getFeatureValue: (_key, value) => value, isModelSelectable: () => true, supportsSessionMode: () => true, getDefaultModel: () => "claude-opus-5-5" };
};

const signOut = () => { const st = readStore(); st.accounts[CLIENT].refresh_token = null; writeStore(st); };

suite("model choice answers from the registry", () => {
  afterAll(() => removeTrees());
  beforeEach(() => { seedOpenAI(configDir); setForeignSettingsReader(() => ({ gptDefault: "gpt-6-luna" })); _resetRegistry(); });
  afterEach(() => { cleanProviders(); setForeignSettingsReader(null); _resetRegistry(); });

  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: FILES, patchId: "provider-choice" }), 120000);

  test("the assert refuses a changed patch 77 small-fast-model line, and passes without one", async () => {
    const SMALL_FAST = "if (foreignProviderOf(smallFastModel)) smallFastModel = undefined; // meowcode: provider-helpers small-fast-model";
    const cpc = fs.readFileSync(path.join(SRC, FILES[0]), "utf8");
    expect(cpc).toContain(SMALL_FAST);
    const files = Object.fromEntries(FILES.map((rel) => [rel, fs.readFileSync(path.join(SRC, rel), "utf8")]));
    const changed = treeFrom(SRC, { ...files, [FILES[0]]: cpc.replace(SMALL_FAST, SMALL_FAST.replace("= undefined;", "= null;")) });
    const err = await patch.assert(changed).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(AnchorMissing); expect(String(err.message)).toContain("small-fast-model");
    const without = treeFrom(SRC, { ...files, [FILES[0]]: cpc.replace(`\n  ${SMALL_FAST}`, "") });
    await patch.assert(without);
  }, 120000);

  test("foreignValidation", () => {
    expect(foreignValidation("gpt-6.2-sol")).toEqual({ valid: true });
    signOut();
    expect(foreignValidation("gpt-6.2-sol")).toEqual({ valid: false, error: "GPT models need `/openai login`" });
    seedOpenAI(configDir); expect(foreignValidation("gpt").valid).toBe(true);
    expect(foreignValidation("fake-sol")).toEqual({ valid: true });                               // the fake keeps no list
    // ruling 72 (b): a refused id gets the fetch's words (unlistedRefusal), and the login line first when signed out
    const NO_LIST = "OpenAI is unavailable right now: the ChatGPT model list hasn't been fetched yet; run /openai models";
    seedOpenAI(configDir, { rows: [ROWS[1]] }); _resetRegistry();                                // a list without the id
    expect(foreignValidation("gpt-6.2-sol")).toEqual({ valid: false, error: "gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use." });
    cleanProviders(); seedOpenAI(configDir, { rows: null }); _resetRegistry();                   // signed in, no list fetched yet
    expect(foreignValidation("gpt-6.2-sol")).toEqual({ valid: false, error: NO_LIST });
    expect(foreignValidation("gpt")).toEqual({ valid: false, error: NO_LIST });
    signOut(); expect(foreignValidation("gpt-6.2-sol")).toEqual({ valid: false, error: "GPT models need `/openai login`" });
    seedOpenAI(configDir, { rows: [] }); _resetRegistry();
    expect(foreignCostLabel("gpt")).toBe("plan-billed, ChatGPT plan");
  });

  test("foreignPickerRows leaves out an id a row already offers, whatever its case", () => {
    expect(foreignPickerRows([{ value: null }, { value: "GPT-6.2-Sol" }]).map((r) => r.value)).toEqual(["gpt-6-luna"]);
    expect(foreignPickerRows([]).map((r) => r.value)).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);   // the list's order
  });

  test("gpt resolves where opus does", async () => {
    const resolve = (await cpcLink()).get("resolveModelAlias3");
    expect(resolve("gpt")).toBe("gpt-6-luna"); expect(resolve("GPT")).toBe("gpt-6-luna"); expect(resolve("opus")).toMatch(/^claude-opus/);
    expect(resolve("gpt[1m]")).toBe("gpt-6-luna");
  });

  test("the alias line asks the registry on every call: a list that arrives later gives gpt its target", async () => {
    const { reloadForeignList } = await import(path.join(SRC, "meow-models.js"));
    const { writeModelCache } = await import(path.join(SRC, "meow-openai-models.js"));
    const { ROWS } = await import("./support/openai-env.js");
    seedOpenAI(configDir, { rows: [] }); _resetRegistry();
    const resolve = (await cpcLink()).get("resolveModelAlias3");
    expect(resolve("gpt")).toBe("gpt");                                                           // no list yet: the alias stays itself
    writeModelCache(CLIENT, ROWS, { nowS: 1 }); reloadForeignList();
    expect(resolve("gpt")).toBe("gpt-6-luna");
  });

  test("validateModel answers registry ids without a probe", async () => {
    const validate = await linked('"Model name cannot be empty"', { queryAnthropicApi2: () => { throw new Error("probed"); }, isModelAllowed: () => true });
    expect(await validate("gpt-6.2-sol", {})).toEqual({ valid: true }); expect(await validate("gpt", {})).toEqual({ valid: true });
    signOut();
    expect(await validate("gpt-6.2-sol", {})).toEqual({ valid: false, error: "GPT models need `/openai login`" });
  });

  test("the /model picker gains one row per listed model", async () => {
    const rows = (await linked("model-error-overrides picker hint failed: ", PICKER_STANDS))(false, null);
    expect(rows.filter((r) => typeof r.value === "string" && r.value.startsWith("gpt-"))).toEqual([
      { value: "gpt-6.2-sol", label: "GPT-6.2-Sol · ChatGPT plan", description: "Using ChatGPT plan · https://chatgpt.com/settings/usage" },
      { value: "gpt-6-luna", label: "GPT-6-Luna · ChatGPT plan", description: "Using ChatGPT plan · https://chatgpt.com/settings/usage" }]);
    seedOpenAI(configDir, { signedIn: false }); _resetRegistry();
    expect((await linked("model-error-overrides picker hint failed: ", PICKER_STANDS))(false, null).some((r) => r.value === "gpt-6.2-sol")).toBe(false);
  });

  test("a Haiku helper never falls to a foreign main model", async () => {
    const stands = { getDefaultModel: () => "gpt-6.2-sol", isModelAllowed2: () => true, isDeniedModel: () => true, hasHaikuModelOverride: () => false, getConfiguredProvider: () => "firstParty", ...HAIKU_STANDS };
    const cpc = await cpcLink(stands);
    for (const fn of ["getHaikuModelOrDefault", "normalizeHaikuModel", "getAllowedModelOrDefault"]) expect(cpc.get(fn)("claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(cpc.get("getDefaultHaikuModel")()).toMatch(/^claude-haiku/);
    // a helper model outside the Haiku family reaches normalizeHaikuModel's own fallback
    expect(cpc.get("normalizeHaikuModel")("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    const claudeMain = await cpcLink({ ...stands, getDefaultModel: () => "claude-opus-5-5" });
    expect(claudeMain.get("getHaikuModelOrDefault")("claude-haiku-5-5")).toBe("claude-opus-5-5");   // Claude unchanged
    expect(claudeMain.get("normalizeHaikuModel")("claude-sonnet-5-5")).toBe("claude-opus-5-5");
    expect(claudeMain.get("getAllowedModelOrDefault")("claude-haiku-5-5")).toBe("claude-opus-5-5");
    expect(claudeMain.get("getDefaultHaikuModel")()).toBe("claude-opus-5-5");
    const early = await cpcLink({ ...stands, isModelAllowed2: () => false, isDeniedModel: () => false, getDefaultModel: () => { throw new Error("Config accessed before allowed"); } });
    for (const fn of ["getHaikuModelOrDefault", "normalizeHaikuModel", "getAllowedModelOrDefault"]) expect(early.get(fn)("claude-haiku-5-5")).toBe("claude-haiku-5-5");   // no config read off the fallback path
    expect(early.get("normalizeHaikuModel")("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
  });

  test("/cost shows a registry id as plan-billed", async () => {
    const fmt = (await engineLink({ modelUsage: () => ({ "gpt-6.2-sol": { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 900, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 } }), ...COST_STANDS })).get("formatUsageByModel");
    expect(fmt()).toMatch(/gpt-6\.2-sol:.*\(plan-billed, ChatGPT plan\)$/m);
  });

  test("resolveSubagentModel never substitutes for a registry id", async () => {
    const resolve = await linked('? "family_step_down" : "parent_inherit"', { isModelAllowed: (m) => !/gpt|haiku-9/.test(m), resolvePermittedModel: () => "claude-sonnet-5-5", ...SUBAGENT_STANDS });
    expect(resolve(undefined, "claude-opus-5-5", "gpt-6.2-sol")).toBe("gpt-6.2-sol");
    expect(resolve("gpt", "claude-opus-5-5", undefined)).toBe("gpt-6-luna");
    expect(resolve(undefined, "claude-opus-5-5", "claude-haiku-9")).toBe("claude-sonnet-5-5");   // Claude unchanged
  });

  // Controller ruling 53: the access fallback's host models (the session's models after a refusal,
  // the fourth argument) feed the access fallback, which a request gets past the fallback chain
  // (patch 78's chain guards never see it).
  test("the access fallback never crosses providers, in either direction", async () => {
    const chainOf = (await cpcLink(CHAIN_STANDS)).get("buildAvailabilityFallbackChain");
    const resolve = (await engineLink(accessStands())).get("resolveAccessFallbackModel");
    const access = (hosts, current) => {
      const chain = chainOf(current, undefined);
      return resolve(chain, chain.length - 1, chain.at(-1), hosts);
    };
    expect(access(["claude-sonnet-5-5"], "claude-opus-5-5")).toBe("claude-sonnet-5-5");   // the path is live
    expect(access(["claude-sonnet-5-5"], "gpt-6.2-sol")).toBeUndefined();                 // GPT request, Claude host
    expect(access(["claude-sonnet-5-5"], "gpt")).toBeUndefined();
    expect(access(["gpt-6.2-sol", "claude-sonnet-5-5"], "gpt-6.2-sol")).toBeUndefined();   // GPT request, mixed hosts
    expect(access(["gpt-6.2-sol"], "claude-opus-5-5")).toBeUndefined();                   // Claude request, GPT host
    expect(access(["gpt"], "claude-opus-5-5")).toBeUndefined();
    expect(access(["gpt-6.2-sol", "claude-sonnet-5-5"], "claude-opus-5-5")).toBe("claude-sonnet-5-5");   // a mixed list keeps the Claude host
  });
});
