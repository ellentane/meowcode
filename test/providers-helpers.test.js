// Patch 77 (provider helpers) on the files a build produced: upstream's helper calls that use the
// main model stay on Claude when the main model is a registry id. WebSearch runs on Haiku, the
// advisor is off, the auto-mode classifier runs on foreignClassifierModel, the four forks that
// feed Claude-only side channels return nothing, and the helper-model settings ignore registry
// ids.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import "./support/provider-env.js";
import { beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch, { webSearchChoice } from "../customize/patches/77-provider-helpers.js";
import { roundTrip } from "./support/patch-tree.js";
import { CPC, ENGINE, SRC, engineLink, freshCatalog, linked } from "./support/upstream.js";

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;

const TASKS_FILE = "agent/tasks/task-registry.js";
const HELPER_FILES = [TASKS_FILE, "app/meowcode.js", ENGINE, CPC];
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const { foreignProviderOf, foreignForkOff } = present ? await import(path.join(SRC, "meow-models.js")) : {};

// An arrow function's source, evaluated with `scope` as the names it reads.
const evalArrow = (source, scope) => new Function(...Object.keys(scope), `return (${source});`)(...Object.values(scope));
// An inserted line, by its key.
const insertedLine = (text, key) => text.split("\n").find((l) => l.endsWith(`// meowcode: provider-helpers ${key}`)).trim();
const forksLine = (text) => insertedLine(text, "forks");
// The leaves getAutoModeClassifierModel reaches, found by running it: the session's auto-mode
// state (a class instance per session host, which the linker cannot build) and the cached
// classifier lookup, whose model-access cache throws "Config accessed before allowed" in a test
// process. A fresh session: nothing logged yet, no cached classifier model.
const CLASSIFIER_STANDS = { getSessionAutoModeState: () => ({ loggedPolicySkips: new Set() }), getAutoModeClassifierModelCached: () => undefined };
// getDefaultHaikuModel reaches no config leaf on either path (found by running it): with
// ANTHROPIC_SMALL_FAST_MODEL unset it reads only the environment and the model strings.
const HAIKU_STANDS = {};

beforeAll(async () => {
  if (present) await freshCatalog();
});

suite("provider helpers (patch 77)", () => {
  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: HELPER_FILES, patchId: "provider-helpers" }), 180000);

  test("WebSearch uses Haiku when the loop model is foreign", () => {
    const choose = (loop) => evalArrow(webSearchChoice(read(TASKS_FILE)), { getFeatureValue: () => false, getDefaultHaikuModel: () => "claude-haiku-5-5", context2: { loopModel: () => loop }, foreignProviderOf })();
    expect(choose("fake-sol")).toEqual({ useHaiku: true, model: "claude-haiku-5-5" });
    expect(choose("claude-opus-5-5")).toEqual({ useHaiku: false, model: "claude-opus-5-5" });
  });

  test("the classifier runs on foreignClassifierModel for a foreign main model", async () => {
    const resolve = (main) => engineLink({ getDefaultModel: () => main, getAutoModeConfig: () => null, readSubagentSettings: () => ({ foreignClassifierModel: "haiku" }), ...CLASSIFIER_STANDS });
    const foreign = await resolve("fake-sol"), claude = await resolve("claude-opus-5-5");
    // a full id, through upstream's own alias resolver (ruling 21)
    expect(foreign.get("getAutoModeClassifierModel")()).toEqual({ value: expect.stringMatching(/^claude-haiku-/), src: "default" });
    expect(claude.get("getAutoModeClassifierModel")().value).not.toMatch(/^claude-haiku-/);
  });

  test("CLAUDE_CODE_AUTO_MODE_MODEL and ANTHROPIC_SMALL_FAST_MODEL ignore registry ids", async () => {
    expect((await linked("getSelectableConfiguredModel(model, configKey)"))("fake-sol", "env")).toBeUndefined();
    const haiku = await linked("let smallFastModel = env.ANTHROPIC_SMALL_FAST_MODEL;", HAIKU_STANDS);
    const unset = haiku(); process.env.ANTHROPIC_SMALL_FAST_MODEL = "fake-sol";
    try {
      expect(haiku()).toBe(unset);
    } finally {
      delete process.env.ANTHROPIC_SMALL_FAST_MODEL;
    }
  });

  test("the advisor is off for a foreign main or advisor model", async () => {
    const pick = await linked("return advisorModel !== undefined && isAdvisorToolAvailable() && supportsAdvisor(baseModel) ? advisorModel : undefined;");
    expect(pick("fake-sol", "claude-opus-5-5")).toBeUndefined(); expect(pick("claude-opus-5-5", "fake-sol")).toBeUndefined();
  });

  test("the four forks return nothing for a foreign model", () => {
    const line = forksLine(read(ENGINE)), run = (label, model) => new Function("foreignForkOff", "forkLabel", "forkLoopModel", "totalUsage", `${line}\nreturn "ran";`)(foreignForkOff, label, model, { input_tokens: 0 });
    expect(run("away_summary", "fake-sol")).toEqual({ messages: [], totalUsage: { input_tokens: 0 } });
    expect(run("compact", "fake-sol")).toBe("ran"); expect(run("away_summary", "claude-opus-5-5")).toBe("ran");
  });
});
