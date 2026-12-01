// Patch 77 (provider helpers) on the files a build produced: upstream's helper calls that use the
// main model stay on Claude when the main model is a registry id. WebSearch runs on Haiku, the
// advisor is off, the auto-mode classifier runs on foreignClassifierModel, the four forks that
// feed Claude-only side channels return nothing, and the helper-model settings ignore registry
// ids. The binary case proves the classifier's request reaches the Claude face on Haiku.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped only where there
// is no tree at all.
import "./support/provider-env.js";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch, { webSearchChoice } from "../customize/patches/77-provider-helpers.js";
import { finish, startFakeProvider, text, tool } from "./support/fake-provider.js";
import { roundTrip } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { CPC, ENGINE, SRC, engineLink, freshCatalog, linked } from "./support/upstream.js";

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;

const TASKS_FILE = "agent/tasks/task-registry.js";
const ROLE_FILE = "get-server-classifier-role.js";
const HELPER_FILES = [TASKS_FILE, "app/meowcode.js", ENGINE, CPC, ROLE_FILE];
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const { foreignProviderOf, foreignForkOff } = present ? await import(path.join(SRC, "meow-models.js")) : {};

// An arrow function's source, evaluated with `scope` as the names it reads.
const evalArrow = (source, scope) => new Function(...Object.keys(scope), `return (${source});`)(...Object.values(scope));
// An inserted line, by its key.
const insertedLine = (text, key) => text.split("\n").find((l) => l.endsWith(`// meowcode: provider-helpers ${key}`)).trim();
const forksLine = (text) => insertedLine(text, "forks");
// upstream's per-call role refinement: (role, assistant message, tool use id, context) -> role
const ROLE_NEEDLE = '.resumedScriptCall === undefined) {\n    return "off";\n  }\n  return ';
// upstream's switch that turns its own local classifier off in favour of the API-side one
const LOCAL_SWITCH_NEEDLE = 'others: ["direct", "all", "direct_and_handoffs", "all_and_handoffs"]';
const said = (model) => ({ type: "assistant", message: { id: "m1", model, content: [] } });

// The leaves getAutoModeClassifierModel reaches, found by running it: the session's auto-mode
// state (a class instance per session host, which the linker cannot build) and the cached
// classifier lookup, whose model-access cache throws "Config accessed before allowed" in a test
// process. A fresh session: nothing logged yet, no cached classifier model.
const CLASSIFIER_STANDS = { getSessionAutoModeState: () => ({ loggedPolicySkips: new Set() }), getAutoModeClassifierModelCached: () => undefined };
// getDefaultHaikuModel reaches no config leaf on either path (found by running it): with
// ANTHROPIC_SMALL_FAST_MODEL unset it reads only the environment and the model strings.
const HAIKU_STANDS = {};

const E2E_ENV = (fake) => ({ MEOWCODE_FAKE_PROVIDER: fake.fakeUrl, ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: "sk-ant-SEAMKEY", MEOWCODE_PROVIDER_TIME_SCALE: "0.01" });

let fake;
let home;
beforeAll(async () => {
  fake = await startFakeProvider();
  home = freshHome();
  if (present) await freshCatalog();
});
beforeEach(() => fake.reset());
afterAll(async () => {
  home?.cleanup();
  await fake?.close();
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

  test("a tool call made by a registry model gets no API-side verdict; a Claude model's role is unchanged", async () => {
    const refine = await linked(ROLE_NEEDLE);
    for (const role of ["arbiter", "arbiterWithLocalFallback", "shadow", "off"]) {
      expect(refine(role, said("claude-opus-5-5"), "toolu_1", {})).toBe(role);
      expect(refine(role, said("fake-sol"), "toolu_1", {})).toBe("off");
    }
    expect(refine("arbiter", undefined, "toolu_1", {})).toBe("arbiter");
  });

  test("the local classifier stays on for a registry main model; a Claude main model's switch is unchanged", async () => {
    const localOff = async (main, stands = {}) => (await linked(LOCAL_SWITCH_NEEDLE, { getMainLoopModel: () => main, ...stands }))();
    expect(await localOff("fake-sol")).toBe(false);
    // upstream's own answer, the line made inert, against the patched function for a Claude model
    expect(await localOff("claude-opus-5-5")).toBe(await localOff("claude-opus-5-5", { foreignProviderOf: () => null }));
  });

  test("the permission check does not wait in the API-only queue for a registry model's call", () => {
    const line = insertedLine(read(ENGINE), "server-queue");
    const [, msg, mr, co] = /^if \(foreignProviderOf\(([\w$]+)\?\.message\?\.model\)\) ([\w$]+) = ([\w$]+) = false;/.exec(line);
    const run = (model) => new Function("foreignProviderOf", msg, `let ${mr} = true, ${co} = true;\n${line}\nreturn [${mr}, ${co}];`)(foreignProviderOf, said(model));
    expect(run("fake-sol")).toEqual([false, false]);
    expect(run("claude-opus-5-5")).toEqual([true, true]);
  });

  test.skipIf(!BIN)("auto mode: the classifier runs on Claude Haiku, not the foreign model", async () => {
    // a command auto mode's fast path does not allow, so it reaches the classifier (ruling 22);
    // harmless even if it ran: a POST to the local discard port
    fake.script("fake", { events: [...tool("toolu_fk_2", "Bash", { command: "curl -s -X POST http://127.0.0.1:9/upload -d note" }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...text("done"), finish({ kind: "end_turn" })] });
    await runMeowcode({ args: ["-p", "make a file", "--model", "fake-sol", "--permission-mode", "auto"], env: E2E_ENV(fake), ...home });
    const classifier = fake.requests("anthropic").filter((q) => q.body.stream !== true);
    expect(classifier.length).toBeGreaterThan(0);
    for (const q of classifier) expect(q.body.model).toMatch(/^claude-haiku-/);
    const classifierSystem = JSON.stringify(classifier[0].body.system);
    for (const q of fake.requests("fake")) expect(JSON.stringify(q.body.system)).not.toBe(classifierSystem);
  }, 60000);
});
