// Patch 76 (provider capabilities) on the files a build produced: upstream's capability lookups
// answer from the registry for a registry id instead of treating it as a newer Claude. The
// catalog entry adds what the registry says yes to; each guard answers a "no" or a registry
// value, for an id and for upstream's model-facts object. The snapshot of
// getModelCapabilities("fake-sol"), key set included, is the build's tripwire: a capability
// upstream adds fails here until the registry's answer is decided.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
// MEOWCODE_WRITE_SNAPSHOT=1 writes the snapshot when it is missing (that run fails; rerun without).
import "./support/provider-env.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import patch, { CAPABILITY_KEYS, GUARDS } from "../customize/patches/76-provider-capabilities.js";
import { foreignAnswer } from "../customize/added/src/meow-models.js";
import { removeTrees, roundTrip, treeFrom } from "./support/patch-tree.js";
import { CATALOG, CPC, ENGINE, SRC, cpcLink, engineLink, freshCatalog, keyPaths, linked } from "./support/upstream.js";
import { link } from "./upstream-link.js";

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;

// the files the fifteen needles and the catalog live in
const CAPABILITY_FILES = [ENGINE, CPC, CATALOG, "agent/context/tool-search-support.js",
  "agent/models/permission-effort-config.js", "services/api/model-catalog/is-read-reminder.js"];

const SNAPSHOT_FILE = new URL("./fixtures/providers/capabilities-fake-sol.json", import.meta.url).pathname;
const SNAPSHOT = fs.existsSync(SNAPSHOT_FILE) ? JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8")) : null;

// each guarded function's arguments
const argsFor = (key, model) => (key === "contextWindow" ? [model, []] : key === "costUsd" ? [model, { input_tokens: 1 }] : [model]);

const FACTS = { model: "fake-sol", canonical: "fake-sol", acceptsStructuredOutputs: true };

suite("provider capabilities (patch 76)", () => {
  beforeAll(freshCatalog);
  afterAll(removeTrees);

  // parsing the engine and cpc several times takes tens of seconds on a loaded machine
  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: CAPABILITY_FILES, patchId: "provider-capabilities" }), 180000);

  test("each guard answers from the registry, and a Claude id falls through", async () => {
    for (const g of GUARDS) expect({ key: g.key, answer: (await linked(g.needle))(...argsFor(g.key, "fake-sol")) }).toEqual({ key: g.key, answer: foreignAnswer(g.key, "fake-sol") });
    expect((await linked('"interleaved_thinking"'))("claude-opus-5-5")).toBe(true);
  }, 60000);

  test("guards answer for the facts object too", async () => {
    for (const key of ["betas", "structuredOutputs", "midConversationSystem"]) {
      const g = GUARDS.find((x) => x.key === key);
      expect({ key, answer: (await linked(g.needle))(...argsFor(key, FACTS)) }).toEqual({ key, answer: foreignAnswer(key, "fake-sol") });
    }
  });

  test('getModelCapabilities("fake-sol") matches the snapshot, key set included', async () => {
    const caps = (await engineLink()).get("getModelCapabilities")("fake-sol", []);
    expect(caps).toMatchObject({
      model: "fake-sol", canonical: "fake-sol", modelContextWindow: 200000, modelContextWindowWithoutContext1m: 200000, maxOutputTokens: 32000, bytesPerToken: 4, recognized: true,
      thinking: { supported: true, alwaysOn: false, rejectsDisabled: false, capsEffortWhenDisabled: false }, acceptsTemperature: false, acceptsForcedToolChoice: true,
      capabilities: { acceptsMidConversationSystemMessages: false, acceptsToolAdditions: false, getsToolLoadedText: false, acceptsPerTurnEffort: false, supportsEffort: true },
    });
    expect(keyPaths(caps)).toEqual(CAPABILITY_KEYS);
    if (!SNAPSHOT && process.env.MEOWCODE_WRITE_SNAPSHOT === "1") {
      fs.mkdirSync(new URL("./fixtures/providers/", import.meta.url).pathname, { recursive: true });
      fs.writeFileSync(SNAPSHOT_FILE, `${JSON.stringify(caps, null, 2)}\n`);
      throw new Error(`wrote ${SNAPSHOT_FILE}: check it, then rerun without MEOWCODE_WRITE_SNAPSHOT`);
    }
    expect(SNAPSHOT, `${SNAPSHOT_FILE} is missing: run once with MEOWCODE_WRITE_SNAPSHOT=1`).not.toBeNull();
    expect(caps).toEqual(SNAPSHOT);
  });

  test("[1m] and case reach the catalog", async () => {
    const get = (await engineLink()).get("getModelCapabilities");
    expect(get("fake-luna[1m]", []).maxOutputTokens).toBe(16000);
    // `model` and `identity.modelId` echo the id as passed (upstream does so for every id); the rest must match
    const echoed = ({ model, identity, ...rest }) => ({ echo: [model, identity?.modelId], rest: { ...rest, identity: { ...identity, modelId: null } } });
    const upper = echoed(get("Fake-Luna", []));
    const lower = echoed(get("fake-luna", []));
    expect(upper.echo).toEqual(["Fake-Luna", "Fake-Luna"]);
    expect(upper.rest).toEqual(lower.rest);
  });

  test("display name, cutoff, output limits, image limits, default effort and cost come from the catalog", async () => {
    const cpc = await cpcLink();
    const eng = await engineLink();
    expect(cpc.get("getModelCatalogEntry")("fake-sol").display_name).toBe("Fake Sol");
    expect(eng.get("getModelKnowledgeCutoff")("fake-sol")).toBe("January 2026");
    expect(cpc.get("isKnownModelOrAlias")("fake-sol")).toBe(true);
    expect(cpc.get("calculateModelCostInUsd")("fake-sol", { input_tokens: 1e6, output_tokens: 1e6 })).toBe(0);
    expect((await link(SRC, "agent/models/permission-effort-config.js", {})).get("getCatalogDefaultEffort")("fake-luna")).toBe("high");
    expect((await linked("getModelCatalogEntry(modelIdentity)?.image_limits"))("fake-sol").maxWidth).toBe(2000); // provider cap 2000 < 2048
  });

  test("tool search is unavailable for a registry id", async () => {
    expect((await engineLink()).get("getToolSearchUnavailableReason")("fake-sol", [{ name: "Read" }])).toBe("model_unsupported");
  });

  test("the key-set assert names a new upstream key", async () => {
    const t = treeFrom(SRC, CAPABILITY_FILES);
    t.write(ENGINE, t.read(ENGINE).replace("    bytesPerToken: getModelGeneration(model),", "    bytesPerToken: getModelGeneration(model),\n    newCap: 1,"));
    await expect(patch.assert(t)).rejects.toThrow(/gained or lost newCap/);
  }, 60000);
});
