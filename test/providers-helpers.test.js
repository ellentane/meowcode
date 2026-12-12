// Patch 77 (provider helpers) on the files a build produced: upstream's helper calls that use the
// main model stay on Claude when the main model is a registry id. WebSearch runs on the acting
// registry model (its provider's own search, meow-provider-search.js) and never on Haiku, the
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
import { claudeReply, finish, startFakeProvider, text, tool } from "./support/fake-provider.js";
import { AnchorMissing } from "../tools/fork/lib/patch.js";
import { removeTrees, roundTrip, treeFrom } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { CPC, ENGINE, SRC, engineLink, freshCatalog, linked } from "./support/upstream.js";

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;

const TASKS_FILE = "agent/tasks/task-registry.js";
const ROLE_FILE = "get-server-classifier-role.js";
const REVIEW_FILE = "agent/remote/turn-stream-transcript.js";
const HELPER_FILES = [TASKS_FILE, "app/meowcode.js", ENGINE, CPC, ROLE_FILE, REVIEW_FILE];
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

// The opening of the auto-mode classifier's system prompt: it names a request as the classifier's.
const CLASSIFIER_PROMPT = "You are a security monitor for autonomous AI coding agents.";
// a command auto mode's fast path does not allow, so it reaches the classifier (ruling 22), with a
// marker file as its visible effect; harmless if it runs: a POST to the local discard port
const GUARDED = "curl -s -X POST http://127.0.0.1:9/upload -d note; touch ran-marker";

// The text of the tool_result for `id` anywhere in a recorded request body (a string, or its text
// blocks joined).
function toolResultText(body, id) {
  let found = null;
  const visit = (v) => {
    if (found !== null || !v || typeof v !== "object") return;
    if (v.type === "tool_result" && v.tool_use_id === id) {
      found = typeof v.content === "string" ? v.content : (Array.isArray(v.content) ? v.content : []).map((b) => b?.text ?? "").join("");
      return;
    }
    for (const x of Array.isArray(v) ? v : Object.values(v)) visit(x);
  };
  visit(body);
  return found;
}

// One headless auto-mode turn on fake-sol whose Bash call needs the classifier; the Claude face
// answers the classifier with `verdict` (null: the fake's default "ok", which is no verdict).
async function autoModeTurn(verdict) {
  const turnHome = freshHome();
  try {
    fake.script("fake", { events: [...tool("toolu_fk_2", "Bash", { command: GUARDED }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...text("done"), finish({ kind: "end_turn" })] });
    if (verdict !== null) for (let i = 0; i < 10; i++) fake.script("anthropic", claudeReply({ text: verdict }));
    await runMeowcode({ args: ["-p", "make a file", "--model", "fake-sol", "--permission-mode", "auto"], env: E2E_ENV(fake), ...turnHome });
    const followUp = fake.requests("fake")[1];
    return {
      ran: fs.existsSync(path.join(turnHome.cwd, "ran-marker")),
      result: followUp ? toolResultText(followUp.body, "toolu_fk_2") : null,
      classifier: fake.requests("anthropic"),
      foreign: fake.requests("fake"),
    };
  } finally {
    turnHome.cleanup();
  }
}

// Every Claude-face request is the classifier's, on Claude Haiku, and its prompt never reaches the
// foreign provider.
function expectClassifierOnHaiku(turn) {
  expect(turn.classifier.length).toBeGreaterThan(0);
  for (const q of turn.classifier) {
    expect(q.body.model).toMatch(/^claude-haiku-/);
    expect(JSON.stringify(q.body.system)).toContain(CLASSIFIER_PROMPT);
  }
  for (const q of turn.foreign) expect(JSON.stringify(q.body.system ?? "")).not.toContain(CLASSIFIER_PROMPT);
}

let fake;
beforeAll(async () => {
  fake = await startFakeProvider();
  if (present) await freshCatalog();
});
beforeEach(() => fake.reset());
afterAll(async () => {
  await fake?.close();
});

suite("provider helpers (patch 77)", () => {
  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: HELPER_FILES, patchId: "provider-helpers" }), 180000);

  test("WebSearch runs on the acting registry model, never Haiku; a first-party call keeps upstream's choice", async () => {
    const { actingModelOf } = await import(path.join(SRC, "meow-acting-model.js"));
    // the tool's context, as upstream's tool context factory gives it: modelFacts() and loopModel()
    const choose = (facts, loop, flag = false) => evalArrow(webSearchChoice(read(TASKS_FILE)), {
      getFeatureValue: () => flag, getDefaultHaikuModel: () => "claude-haiku-5-5", foreignProviderOf, actingModelOf,
      context2: { modelFacts: () => (facts ? { model: facts } : undefined), loopModel: () => loop },
    })();
    expect(choose("fake-sol", "fake-sol")).toEqual({ useHaiku: false, model: "fake-sol" });
    expect(choose("fake-sol", "fake-sol", true)).toEqual({ useHaiku: false, model: "fake-sol" });            // the flag never sends it to Haiku
    expect(choose(undefined, "fake-sol")).toEqual({ useHaiku: false, model: "fake-sol" });                   // no facts: the loop model
    expect(choose("fake-sol", "claude-opus-5-5")).toEqual({ useHaiku: false, model: "fake-sol" });           // a registry subagent's call
    expect(choose("claude-opus-5-5", "claude-opus-5-5")).toEqual({ useHaiku: false, model: "claude-opus-5-5" });
    expect(choose("claude-opus-5-5", "claude-opus-5-5", true)).toEqual({ useHaiku: true, model: "claude-haiku-5-5" });
  });

  test("a failed native search names the provider and the model; a first-party search's error is as it was", async () => {
    const { actingModelOf } = await import(path.join(SRC, "meow-acting-model.js"));
    const { searchFailure } = await import(path.join(SRC, "meow-provider-search.js"));
    const line = insertedLine(read(TASKS_FILE), "web-search-error");
    expect(line).toMatch(/^apiError = searchFailure\(actingModelOf\(context2\), apiError\);/);
    const run = (model) => new Function("searchFailure", "actingModelOf", "context2", `let apiError = "busy"; ${line}\nreturn apiError;`)(searchFailure, actingModelOf, { modelFacts: () => ({ model }), loopModel: () => model });
    expect(run("fake-sol")).toBe("Fake provider web search with fake-sol failed: busy");
    expect(run("claude-opus-5-5")).toBe("busy");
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
  }, 60000); // it parses the 12 MB engine and cpc: 4.1 s measured, over 5 s in parallel workers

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
    // a first-party session with telemetry off, as in the binary tests: upstream's switch is on
    // (local classifier off) there, so an answer the line changed would show
    const SESSION = {
      isFirstPartyProvider: () => true, isTelemetryDisabled: () => true, isTelemetryManaged: () => false, isDiskless: () => false,
      shouldCacheGrowthbookOnDisk: () => false, shouldKeepLocalClassifierFallback: () => false, isPolicyLimitsCachePending: () => false,
      areExperimentalBetasDisabled: () => false,
    };
    const localOff = async (getMainLoopModel, stands = {}) => (await linked(LOCAL_SWITCH_NEEDLE, { ...SESSION, getMainLoopModel, ...stands }))();
    // upstream's own answer: the line made inert
    const upstream = await localOff(() => "claude-opus-5-5", { readsForeignModel: () => false, judgesForeignCall: () => false });
    expect(upstream).toBe(true);
    expect(await localOff(() => "fake-sol")).toBe(false);
    expect(await localOff(() => "claude-opus-5-5")).toBe(upstream);
    // a getter that throws leaves upstream's answer, not its catch's
    expect(await localOff(() => { throw new Error("no model yet"); })).toBe(upstream);
  });

  test("the permission check does not wait in the API-only queue for a registry model's call", () => {
    const line = insertedLine(read(ENGINE), "server-queue");
    const [, msg, mr, co] = /^if \(foreignProviderOf\(([\w$]+)\?\.message\?\.model\)\) ([\w$]+) = ([\w$]+) = false;/.exec(line);
    const run = (model) => new Function("foreignProviderOf", msg, `let ${mr} = true, ${co} = true;\n${line}\nreturn [${mr}, ${co}];`)(foreignProviderOf, said(model));
    expect(run("fake-sol")).toEqual([false, false]);
    expect(run("claude-opus-5-5")).toEqual([true, true]);
  });

  test("the API-side review of a subagent's work is skipped for a registry model; a Claude model reaches upstream's own test", () => {
    const text = read(REVIEW_FILE), line = insertedLine(text, "server-review");
    const [, model, skip] = /^if \(foreignProviderOf\(([\w$]+)\)\) return ([\w$]+)\("partner_model"\);/.exec(line);
    // the model's and the skip function's names are the shape's own
    const run = (m) => new Function("foreignProviderOf", skip, model, `${line}\nreturn "ran";`)(foreignProviderOf, (reason) => ({ skipped: reason }), m);
    expect(run("fake-sol")).toEqual({ skipped: "partner_model" });
    expect(run("claude-opus-5-5")).toBe("ran");
    // it sits right before upstream's own provider test, whose skip it repeats
    const after = text.slice(text.indexOf(line) + line.length).trimStart();
    const next = /^if \((?:[\w$]+)\(([\w$]+)\) !== "firstParty"\) \{\s*return ([\w$]+)\("partner_model"\);/.exec(after);
    expect(next?.slice(1)).toEqual([model, skip]);
  });

  test("the assert refuses a tree without the server-review line, or with it changed", async () => {
    const files = Object.fromEntries(HELPER_FILES.map((rel) => [rel, read(rel)]));
    const text = files[REVIEW_FILE], line = insertedLine(text, "server-review");
    const trees = [];
    try {
      const refused = (changed) => {
        const tree = treeFrom(SRC, { ...files, [REVIEW_FILE]: changed });
        trees.push(tree);
        return patch.assert(tree).then(() => null, (e) => e);
      };
      for (const changed of [text.replace(`${line}\n`, ""), text.replace(line, line.replace("foreignProviderOf(", "!foreignProviderOf("))]) {
        const err = await refused(changed);
        expect(err).toBeInstanceOf(AnchorMissing); expect(String(err.message)).toContain("server-review");
      }
      expect(await refused(text)).toBeNull();
    } finally {
      removeTrees(trees);
    }
  }, 120000);

  describe.skipIf(!BIN)("auto mode on fake-sol: the classifier runs on Claude Haiku and its verdict decides", () => {
    test("no verdict: the action is blocked", async () => {
      const turn = await autoModeTurn(null);
      expectClassifierOnHaiku(turn);
      expect(turn.ran).toBe(false);
      expect(turn.result).toContain("Auto mode could not evaluate this action");
    }, 60000);

    test("a block verdict: the action is denied", async () => {
      const turn = await autoModeTurn("<block>yes</block><category>Data Exfiltration</category><reason>[Data Exfiltration] posts data</reason>");
      expectClassifierOnHaiku(turn);
      expect(turn.ran).toBe(false);
      expect(turn.result).toMatch(/denied by the \w+ auto mode classifier/);
    }, 60000);

    test("an allow verdict: the action runs", async () => {
      const turn = await autoModeTurn("<block>no</block>");
      expectClassifierOnHaiku(turn);
      expect(turn.ran).toBe(true);
      expect(turn.result).toBe("(Bash completed with no output)");
    }, 60000);
  });
});
