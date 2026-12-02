// A model the account's list gains after upstream built its model catalog still gets a catalog
// entry: capabilities, its window, and "recognized" (no unrecognized-model warning). Upstream builds
// the catalog once per process and patch 76 adds the registry's entries only then, so
// reloadForeignList puts the new ones into the index it remembered.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { CLIENT, ROWS, cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { CATALOG, ENGINE, SRC, engineLink, freshCatalog } from "./support/upstream.js";

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;
const { foreignProviderOf, reloadForeignList, registryEntry } = present ? await import(path.join(SRC, "meow-models.js")) : {};
const { writeModelCache } = present ? await import(path.join(SRC, "meow-openai-models.js")) : {};

// a model outside the committed docs facts, so only a list makes it exist
const NOVA = { ...ROWS[0], id: "gpt-7-nova", displayName: "GPT-7-Nova" };

suite("the model catalog follows the account's list", () => {
  beforeAll(() => seedOpenAI(configDir, { rows: [ROWS[1]] }));
  afterAll(() => { cleanProviders(); return freshCatalog(); });

  test("a model the list gains has its entry without a new process", async () => {
    await freshCatalog();                                         // the registry as this config has it: gpt-6-luna only
    const caps = (await engineLink()).get("getModelCapabilities");
    expect(caps("gpt-6-luna", [])).toMatchObject({ recognized: true, modelContextWindow: 272000 });
    expect(caps("gpt-7-nova", [])).toMatchObject({ recognized: false });   // no docs facts: no entry until a list names it
    writeModelCache(CLIENT, [NOVA, ROWS[1]], { nowS: 1 });       // a refresh brings gpt-7-nova
    reloadForeignList();
    expect(registryEntry("gpt-7-nova").contextWindow).toBe(500000);
    expect(caps("gpt-7-nova", [])).toMatchObject({ recognized: true, modelContextWindow: 500000, maxOutputTokens: 32000 });
    expect(caps("gpt-6-luna", [])).toMatchObject({ recognized: true, modelContextWindow: 272000 });
    writeModelCache(CLIENT, [NOVA], { nowS: 2 });                 // and a later one drops gpt-6-luna
    reloadForeignList();
    expect(registryEntry("gpt-6-luna")).toMatchObject({ provider: "openai", listed: false });   // ruling 68: still owned, unlisted
    expect(caps("gpt-6-luna", [])).toMatchObject({ recognized: true, modelContextWindow: 272000 });   // so its catalog entry stays
  }, 120000);

  test("a cached claude id leaves the real claude catalog entry intact across an add and a reload", async () => {
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "claude-opus-5-5", contextWindow: 777000 }, ROWS[1]] });   // a list naming a claude model
    await freshCatalog();
    const catalog = await import(path.join(SRC, CATALOG));
    catalog.getModelCatalog();                                       // builds the index, which runs the add
    const index = catalog.getModelCatalogState().bakedCatalog;
    const real = index.entriesById.get("claude-opus-5-5");
    expect(real).toBeDefined(); expect(real.provider_ids.first_party).toBe("claude-opus-5-5");
    const snapshot = JSON.stringify(real);
    const caps = (await engineLink()).get("getModelCapabilities");
    for (const id of ["claude-opus-5-5", "Claude-Opus-5-5"]) { expect(foreignProviderOf(id)).toBeNull(); expect(registryEntry(id)).toBeNull(); }
    expect(caps("claude-opus-5-5", [])).toMatchObject({ recognized: true });
    expect(caps("claude-opus-5-5", []).modelContextWindow).not.toBe(777000);
    expect(index.entriesById.has("gpt-6-luna")).toBe(true);          // the real gpt row was added beside it
    writeModelCache(CLIENT, [{ ...ROWS[0], id: "claude-opus-5-5" }], { nowS: 3 });   // a refresh that lists only a claude id
    reloadForeignList();
    expect(index.entriesById.get("claude-opus-5-5")).toBe(real); expect(JSON.stringify(real)).toBe(snapshot);
    expect(index.catalogIdByProviderId.get("claude-opus-5-5")).toBe(real.id);
    expect(index.entriesById.has("gpt-6-luna")).toBe(true);           // dropped from the list, still owned (ruling 68)
    expect(registryEntry("gpt-6-luna").listed).toBe(false);
    expect(caps("claude-opus-5-5", [])).toMatchObject({ recognized: true });
  }, 120000);
});
