// The model of the call the auto-mode classifier judges (meow-acting-model.js and patch 77's
// acting-gate, acting-scope, local-check and classifier lines; controller ruling 23). A call a
// registry model made, a subagent's under a first-party main loop included, is judged by the
// local classifier on foreignClassifierModel even when upstream's session-wide switch has the
// local classifier off. A first-party call is judged as before. Run against a built tree:
// MEOWCODE_SRC=<tree>. Skipped only where there is no tree.
import "./support/provider-env.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/77-provider-helpers.js";
import { AnchorMissing, functionContaining, openTree } from "../tools/fork/lib/patch.js";
import { removeTrees, treeFrom, unpatch } from "./support/patch-tree.js";
import { ENGINE, SRC, engineLink, freshCatalog, linked } from "./support/upstream.js";

const present = fs.existsSync(`${SRC}/${ENGINE}`) && fs.existsSync(`${SRC}/meow-acting-model.js`);
const suite = present ? describe : describe.skip;

const ROLE_FILE = "get-server-classifier-role.js";
const CPC = "services/api/cloud/cloud-provider-cache.js";
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const acting = present ? await import(path.join(SRC, "meow-acting-model.js")) : {};
const insertedLine = (text, key) => text.split("\n").find((l) => l.endsWith(`// meowcode: provider-helpers ${key}`)).trim();

const MAIN = "claude-opus-5-5";
const FOREIGN = "fake-sol";
const HAIKU = /^claude-haiku-/;
// upstream's switch that turns its own local classifier off in favour of the API-side one
const LOCAL_SWITCH_NEEDLE = 'others: ["direct", "all", "direct_and_handoffs", "all_and_handoffs"]';

// A first-party session with telemetry off, as in the binary tests: upstream's switch is on (its
// local classifier off) there, so an answer a line changed shows.
const SESSION = {
  isFirstPartyProvider: () => true, isTelemetryDisabled: () => true, isTelemetryManaged: () => false, isDiskless: () => false,
  shouldCacheGrowthbookOnDisk: () => false, shouldKeepLocalClassifierFallback: () => false, isPolicyLimitsCachePending: () => false,
  areExperimentalBetasDisabled: () => false,
};
// The leaves getAutoModeClassifierModel reaches that a test process cannot open (as in
// providers-helpers.test.js): a fresh session, no cached classifier model.
const CLASSIFIER_STANDS = { getSessionAutoModeState: () => ({ loggedPolicySkips: new Set() }), getAutoModeClassifierModelCached: () => undefined, getAutoModeConfig: () => null, readSubagentSettings: () => ({ foreignClassifierModel: "haiku" }) };

// Tool use contexts as upstream builds them. The main loop's: its request model, loop model and
// options' main loop model agree.
const mainContext = (model) => ({
  options: { mainLoopModel: model, tools: [] }, modelFacts: { model }, loopModel: model, messages: [], permissionLayers: [],
  getAppState: () => ({ toolPermissionContext: { mode: "auto" } }), setAppState: () => {}, abortController: new AbortController(), readFileState: new Map(), agentContext: { agentType: "main" },
});

let child;
beforeAll(async () => {
  if (!present) return;
  await freshCatalog();
  // upstream's own child context builder (a subagent's tool use context); its file-read cache
  // clone needs a real cache, which the test parent does not carry
  child = (await engineLink({ cloneFileReadCache: (c) => c })).get("createChildToolUseContext");
});
afterAll(() => removeTrees());

suite("the acting model (meow-acting-model.js)", () => {
  test("actingModelOf: main loop, sync and background subagents, teammate, fork, delegated session", () => {
    const { actingModelOf } = acting;
    expect(actingModelOf(mainContext(MAIN))).toBe(MAIN);
    expect(actingModelOf(mainContext(FOREIGN))).toBe(FOREIGN);
    // a subagent keeps its parent's options (their main loop model is the parent's): its own model
    // is the one its requests go out on
    const sync = child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, agentId: "a1", agentContext: { agentType: "subagent" } });
    expect(sync.options.mainLoopModel).toBe(MAIN);
    expect(actingModelOf(sync)).toBe(FOREIGN);
    const background = child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, agentId: "a2", isBackgroundAgent: true, agentContext: { agentType: "subagent" } });
    expect(background.isBackgroundAgent).toBe(true);
    expect(actingModelOf(background)).toBe(FOREIGN);
    // a first-party subagent under a registry main loop
    expect(actingModelOf(child(mainContext(FOREIGN), { modelFacts: { model: MAIN }, agentId: "a3" }))).toBe(MAIN);
    // an in-process teammate: its runner spreads the leader's context with its own model facts
    const teammate = { ...mainContext(MAIN), modelFacts: { model: FOREIGN }, loopModel: FOREIGN, agentId: "t1" };
    expect(actingModelOf(teammate)).toBe(FOREIGN);
    // a fork with a model of its own: its model facts and a model layer name it
    const fork = child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, options: { ...mainContext(MAIN).options, mainLoopModel: FOREIGN }, permissionLayers: [{ kind: "model", mainLoopModel: FOREIGN }] });
    expect(actingModelOf(fork)).toBe(FOREIGN);
    // a delegated session is a process of its own: its main loop's context, read the same way
    expect(actingModelOf(mainContext(FOREIGN))).toBe(FOREIGN);
    // the other spellings a context may carry: facts and loop model as getters, a model layer, options only
    expect(actingModelOf({ modelFacts: () => ({ model: FOREIGN }) })).toBe(FOREIGN);
    expect(actingModelOf({ loopModel: () => FOREIGN })).toBe(FOREIGN);
    expect(actingModelOf({ permissionLayers: [{ kind: "effort" }, { kind: "model", mainLoopModel: FOREIGN }], loopModel: MAIN })).toBe(FOREIGN);
    expect(actingModelOf({ options: { mainLoopModel: FOREIGN } })).toBe(FOREIGN);
  });

  test("actingModelOf: an unknown context names no model", () => {
    const { actingModelOf, actsForeign } = acting;
    for (const context of [undefined, null, "x", {}, { modelFacts: null }, { modelFacts: { model: "" } }, { options: {} }, { permissionLayers: "no" }])
      expect(actingModelOf(context)).toBeUndefined();
    const throwing = { get modelFacts() { throw new Error("gone"); }, loopModel: FOREIGN };
    expect(actingModelOf(throwing)).toBeUndefined();
    expect(actsForeign(throwing)).toBe(false);
    expect(actsForeign(mainContext(FOREIGN))).toBe(true);
    expect(actsForeign(mainContext(MAIN))).toBe(false);
  });

  test("a judgment holds its call's model across awaits, and parallel judgments keep their own", async () => {
    const { judgeInScope, judgedModel, judgesForeignCall, needsJudgingScope, ACTING_KEY } = acting;
    const foreign = { [ACTING_KEY]: FOREIGN }, claude = { [ACTING_KEY]: MAIN }, none = {};
    expect(judgedModel()).toBeUndefined();
    expect(judgesForeignCall()).toBe(false);
    // a first-party or unnamed call outside any judgment runs as upstream runs it, unscoped
    expect(needsJudgingScope(claude)).toBe(false);
    expect(needsJudgingScope(none)).toBe(false);
    expect(needsJudgingScope(undefined)).toBe(false);
    expect(needsJudgingScope(foreign)).toBe(true);
    const seen = (options, ms) => judgeInScope(options, async () => {
      const before = [judgedModel(), judgesForeignCall(), needsJudgingScope(options)];
      await new Promise((r) => setTimeout(r, ms));
      return [...before, judgedModel(), judgesForeignCall()];
    });
    const [a, b] = await Promise.all([seen(foreign, 20), seen(claude, 5)]);
    expect(a).toEqual([FOREIGN, true, false, FOREIGN, true]);
    expect(b).toEqual([MAIN, false, false, MAIN, false]);
    // inside a judgment, another call's judgment (even an unnamed one) needs a scope of its own
    await judgeInScope(foreign, async () => {
      expect(needsJudgingScope(none)).toBe(true);
      await judgeInScope(none, async () => expect(judgesForeignCall()).toBe(false));
      expect(judgesForeignCall()).toBe(true);
    });
    expect(judgedModel()).toBeUndefined();
  });
});

suite("the auto-mode classifier judges a registry model's call (patch 77)", () => {
  // The permission check's options (the acting-gate line, evaluated on a context) handed to a
  // classifier made of the acting-scope line and what upstream's classifier decides first: its
  // local switch (on: "unavailable") and its model. Both are upstream's, linked.
  async function judgeWith(mainModel, switchStands = {}) {
    const engine = read(ENGINE);
    const gate = insertedLine(engine, "acting-gate");
    const ctxName = /actingModelOf\(([\w$]+)\)/.exec(gate)[1];
    const optionsFor = (context) => new Function("actingModelOf", ctxName, `return {\n${gate}\nlocalClassifierSite: "gate" };`)(acting.actingModelOf, context);
    const scope = insertedLine(engine, "acting-scope");
    const [, judge, params] = /=> ([\w$]+)\(([^)]*)\)\);/.exec(scope);
    const localSwitch = await linked(LOCAL_SWITCH_NEEDLE, { ...SESSION, getMainLoopModel: () => mainModel, ...switchStands });
    const model = (await engineLink({ getDefaultModel: () => mainModel, ...CLASSIFIER_STANDS })).get("getAutoModeClassifierModel");
    const classifier = new Function("needsJudgingScope", "judgeInScope", "localSwitch", "classifierModel",
      `return async function ${judge}(${params}) {\n${scope}\nawait null;\nreturn { unavailable: localSwitch({ handoffReview: false, outsideAutoMode: false }), model: classifierModel().value };\n};`,
    )(acting.needsJudgingScope, acting.judgeInScope, localSwitch, model);
    const args = params.split(", ").length;
    return (context) => classifier(...Array(args - 1).fill(undefined), optionsFor(context));
  }

  test("upstream's classifier decides on its switch and its model after the scope line", async () => {
    // what the composed classifier above stands for: the scope line first, then the switch that
    // returns "unavailable", then the model choice
    const engine = read(ENGINE), scope = insertedLine(engine, "acting-scope");
    const judge = /=> ([\w$]+)\(/.exec(scope)[1];
    const body = engine.slice(engine.indexOf(`\nasync function ${judge}(`), engine.indexOf("\n}\n", engine.indexOf(`\nasync function ${judge}(`)));
    const { name: switchName } = await functionContaining(openTree(SRC), LOCAL_SWITCH_NEEDLE);
    const at = (s) => body.indexOf(s);
    expect(at(scope)).toBeGreaterThan(0);
    expect(at(`if (${switchName}({`)).toBeGreaterThan(at(scope));
    expect(body.slice(at(`if (${switchName}({`)).indexOf("return classifierUnavailableVerdict();")).toBeGreaterThan(0);
    expect(at("} = getAutoModeClassifierModel();")).toBeGreaterThan(at(`if (${switchName}({`));
  }, 60000);

  test("a registry subagent under a first-party main loop, local switch on: judged on foreignClassifierModel, not unavailable", async () => {
    const judge = await judgeWith(MAIN);
    const subagent = child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, agentId: "a1", agentContext: { agentType: "subagent" } });
    const verdict = await judge(subagent);
    expect(verdict.unavailable).toBe(false);
    expect(verdict.model).toMatch(HAIKU);
    const background = await judge(child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, agentId: "a2", isBackgroundAgent: true }));
    expect(background).toEqual(verdict);
  }, 60000);

  test("first-party calls are judged as upstream judges them", async () => {
    // upstream's own answers: the lines made inert
    const inert = await judgeWith(MAIN, { readsForeignModel: () => false, judgesForeignCall: () => false });
    const upstream = await inert(mainContext(MAIN));
    expect(upstream.unavailable).toBe(true);
    expect(upstream.model).not.toMatch(HAIKU);
    const judge = await judgeWith(MAIN);
    expect(await judge(mainContext(MAIN))).toEqual(upstream);
    expect(await judge(child(mainContext(MAIN), { modelFacts: { model: MAIN }, agentId: "a1" }))).toEqual(upstream);
    // a call whose model is unknown: the main loop model decides, as before
    expect(await judge({})).toEqual(upstream);
    expect(await judge({ get modelFacts() { throw new Error("gone"); } })).toEqual(upstream);
  }, 60000);

  test("a registry main loop: its calls and its first-party subagents' are judged on foreignClassifierModel, as before", async () => {
    const judge = await judgeWith(FOREIGN);
    for (const context of [mainContext(FOREIGN), child(mainContext(FOREIGN), { modelFacts: { model: MAIN }, agentId: "a1" }), {}]) {
      const verdict = await judge(context);
      expect(verdict.unavailable).toBe(false);
      expect(verdict.model).toMatch(HAIKU);
    }
  }, 60000);
});

suite("patch 77's acting lines: names from the shape", () => {
  const FILES = [ENGINE, ROLE_FILE, CPC, "agent/tasks/task-registry.js", "app/meowcode.js"];

  test("each line names what its shape reads, whatever upstream calls it", async () => {
    const tree = treeFrom(SRC, FILES);
    unpatch(tree, FILES, "provider-helpers");
    const engine = tree.read(ENGINE);
    const built = read(ENGINE);
    // the gate's context, the classifier's options parameter
    const ctx = /actingModelOf\(([\w$]+)\)/.exec(insertedLine(built, "acting-gate"))[1];
    const judge = /=> ([\w$]+)\(/.exec(insertedLine(built, "acting-scope"))[1];
    const decl = new RegExp(`\\nasync function ${judge}\\(([^)]*), ([\\w$]+)\\) \\{\\n`).exec(engine);
    const gateAgent = `agentId: ${ctx}.agentId,`;
    expect(engine.split(gateAgent).length).toBeGreaterThan(1);
    const gateAt = engine.indexOf('localClassifierSite: "gate",');
    const agentAt = engine.indexOf(gateAgent, gateAt);
    let e = engine.slice(0, agentAt) + "agentId: zCtx.agentId," + engine.slice(agentAt + gateAgent.length);
    e = e.replace(decl[0], `\nasync function ${judge}(${decl[1]}, zOpts) {\n`);
    const renamed = treeFrom(SRC, { ...Object.fromEntries(FILES.map((f) => [f, tree.read(f)])), [ENGINE]: e });
    await patch.apply(renamed);
    const after = renamed.read(ENGINE);
    expect(insertedLine(after, "acting-gate")).toBe("meowActingModel: actingModelOf(zCtx), // meowcode: provider-helpers acting-gate");
    expect(insertedLine(after, "acting-scope")).toBe(`if (needsJudgingScope(zOpts)) return judgeInScope(zOpts, () => ${judge}(${decl[1]}, zOpts)); // meowcode: provider-helpers acting-scope`);
    await patch.assert(renamed);
  }, 180000);

  test("the apply refuses a gate call that no longer names its caller's context, or a classifier of another arity", async () => {
    const tree = treeFrom(SRC, FILES);
    unpatch(tree, FILES, "provider-helpers");
    const engine = tree.read(ENGINE);
    const ctx = /actingModelOf\(([\w$]+)\)/.exec(insertedLine(read(ENGINE), "acting-gate"))[1];
    const gateAt = engine.indexOf('localClassifierSite: "gate",');
    const agentAt = engine.indexOf(`agentId: ${ctx}.agentId,`, gateAt);
    const noAgent = treeFrom(SRC, { ...Object.fromEntries(FILES.map((f) => [f, tree.read(f)])), [ENGINE]: engine.slice(0, agentAt) + "agentId: undefined," + engine.slice(agentAt + `agentId: ${ctx}.agentId,`.length) });
    await expect(patch.apply(noAgent)).rejects.toThrow(/no longer reads `<judge>/);
    const judge = /=> ([\w$]+)\(/.exec(insertedLine(read(ENGINE), "acting-scope"))[1];
    const extra = treeFrom(SRC, { ...Object.fromEntries(FILES.map((f) => [f, tree.read(f)])), [ENGINE]: engine.replace(`\nasync function ${judge}(`, `\nasync function ${judge}(zExtra, `) });
    await expect(patch.apply(extra)).rejects.toBeInstanceOf(AnchorMissing);
  }, 180000);
});
