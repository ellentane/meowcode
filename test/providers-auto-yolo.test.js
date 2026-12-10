// Auto mode runs a registry model's calls as yolo while yolo is turned on (meow-auto-yolo.js and
// patch 83-foreign-auto-yolo.js; controller ruling 77). The decision over every condition, the
// view line in upstream's effective-context rewrite, upstream's whole permission check linked
// around both lines (a registry call goes yolo with the guard and every check bypass mode keeps;
// anything else reaches the classifier), the patch's round trip and shape, and the binary in
// auto mode on fake-sol.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped only where there
// is no tree at all.
import "./support/provider-env.js";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/83-foreign-auto-yolo.js";
import { AnchorMissing } from "../tools/fork/lib/patch.js";
import { configDir, seedGoogle } from "./support/gemini-env.js";
import { cleanProviders, seedOpenAI } from "./support/openai-env.js";
import { finish, startFakeProvider, text, tool } from "./support/fake-provider.js";
import { removeTrees, roundTrip, treeFrom, unpatch } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { ENGINE, SRC, engineLink, freshCatalog } from "./support/upstream.js";

const MODE_FILE = "agent/permissions/permission-mode.js";
const present = fs.existsSync(`${SRC}/${ENGINE}`) && fs.existsSync(`${SRC}/meow-auto-yolo.js`);
const suite = present ? describe : describe.skip;

const load = (rel) => (present ? import(path.join(SRC, rel)) : {});
const yolo = await load("meow-auto-yolo.js");
const modes = await load(MODE_FILE);
const monitor = await load("meow-cache-monitor.js");
const models = await load("meow-models.js");
const effective = modes.getEffectiveToolPermissionContext;

const MAIN = "claude-opus-5-5";
const FOREIGN = "fake-sol";
const noticeOf = (family) => `Auto mode runs ${family} as yolo: no classifier, the yolo guard still stops machine-wrecking commands. /config to use the classifier instead.`;
const NOTICE = noticeOf("a foreign model");          // the fake provider has no family; GPT and Gemini are pinned below

// Each condition's reader, all on; a test turns one off.
const ON = { policyDisabled: () => false, consented: () => true, setting: () => "yolo" };
const readers = (over = {}) => ({ ...ON, ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, () => v])) });

// The session's tool permission context as upstream builds it in auto mode, yolo reachable.
const sessionContext = (over = {}) => ({
  mode: "auto", isBypassPermissionsModeAvailable: true, alwaysAllowRules: {}, alwaysDenyRules: {}, alwaysAskRules: {},
  additionalWorkingDirectories: new Map(), mcpPermissionModeOverrides: {}, ...over,
});
// A main loop's tool use context on `model`, a session's root: its tool surface carries the
// session's app state getter as patch 83's root line puts it there (`session`: that state's tool
// permission context, the main's own by default).
const rootSurface = (model, session) => ({ tools: [], mainLoopModel: model, ...(session !== null && { [yolo.SESSION_KEY]: () => ({ toolPermissionContext: session }) }) });
const mainContext = (model, tpc = sessionContext(), session = tpc) => ({
  options: { mainLoopModel: model, tools: [] }, modelFacts: { model }, loopModel: model, messages: [], permissionLayers: [],
  getAppState: () => ({ toolPermissionContext: tpc }), setAppState: () => {}, abortController: new AbortController(), readFileState: new Map(), agentContext: { agentType: "main" },
  rootToolSurface: rootSurface(model, session),
});
// A subagent on `model` under `parent`, as upstream's runner makes it: a child context whose app
// state is wrapped to its own permission context (`own`, the agent's declared mode applied).
const subContext = (parent, model, own) => child(parent, { modelFacts: { model }, agentId: "a9", agentContext: { agentType: "subagent" }, ...(own && { getAppState: () => ({ ...parent.getAppState(), toolPermissionContext: own }) }) });

let child;
let fake;
beforeAll(async () => {
  fake = await startFakeProvider();
  if (!present) return;
  await freshCatalog();
  child = (await engineLink({ cloneFileReadCache: (c) => c })).get("createChildToolUseContext");
});
beforeEach(() => {
  fake.reset();
  if (!present) return;
  yolo._resetNotice();
  monitor.takeProviderNotices();
});
afterAll(async () => {
  await fake?.close();
  removeTrees();
});

suite("the decision (meow-auto-yolo.js)", () => {
  test("yolo is turned on only when every condition holds", () => {
    const { yoloTurnedOn } = yolo;
    const all = { policyDisabled: false, restricted: false, consented: true, setting: "yolo" };
    expect(yoloTurnedOn(all)).toBe(true);
    for (const off of [{ policyDisabled: true }, { restricted: true }, { consented: false }, { setting: "classifier" }, { setting: "junk" }, { setting: undefined }, { consented: undefined }, { policyDisabled: undefined }])
      expect(yoloTurnedOn({ ...all, ...off })).toBe(false);
    expect(yoloTurnedOn()).toBe(false);
    for (let m = 0; m < 16; m++) {
      const facts = { policyDisabled: !!(m & 1), restricted: !!(m & 2), consented: !(m & 4), setting: m & 8 ? "classifier" : "yolo" };
      expect(yoloTurnedOn(facts)).toBe(m === 0);
    }
  });

  test("a registry model's call in auto mode with yolo on is marked, and its check sees bypass mode", () => {
    const tpc = sessionContext();
    const ctx = mainContext(FOREIGN, tpc);
    const out = yolo.autoAsYolo(ctx, effective, readers());
    expect(out).not.toBe(ctx);
    expect(out[yolo.YOLO_KEY]).toBe(true);
    expect(effective(out).mode).toBe("bypassPermissions");
    // the session's own mode, and the context the check received, are untouched
    expect(effective(ctx).mode).toBe("auto");
    expect(tpc.mode).toBe("auto");
    expect(ctx[yolo.YOLO_KEY]).toBeUndefined();
  });

  test("a first-party call is never affected: the same context comes back", () => {
    for (const tpc of [sessionContext(), sessionContext({ mode: "default" })]) {
      const ctx = mainContext(MAIN, tpc);
      expect(yolo.autoAsYolo(ctx, effective, readers())).toBe(ctx);
    }
    // an unknown model (only what a child inherits names one) is not a registry model's
    const inherited = { ...mainContext(MAIN), modelFacts: undefined, loopModel: FOREIGN, options: { mainLoopModel: FOREIGN, tools: [] } };
    expect(yolo.autoAsYolo(inherited, effective, readers())).toBe(inherited);
  });

  test("a registry subagent under a first-party main goes yolo; a first-party subagent under a registry main does not", () => {
    const gptSub = child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, agentId: "a1", agentContext: { agentType: "subagent" } });
    const marked = yolo.autoAsYolo(gptSub, effective, readers());
    expect(marked[yolo.YOLO_KEY]).toBe(true);
    expect(effective(marked).mode).toBe("bypassPermissions");
    const background = child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, agentId: "a2", isBackgroundAgent: true, agentContext: { agentType: "subagent" } });
    expect(effective(yolo.autoAsYolo(background, effective, readers())).mode).toBe("bypassPermissions");
    const claudeSub = child(mainContext(FOREIGN), { modelFacts: { model: MAIN }, agentId: "a3", agentContext: { agentType: "subagent" } });
    expect(yolo.autoAsYolo(claudeSub, effective, readers())).toBe(claudeSub);
    // the parent's own calls: the first-party main keeps auto, the registry main goes yolo
    const claudeMain = mainContext(MAIN);
    expect(yolo.autoAsYolo(claudeMain, effective, readers())).toBe(claudeMain);
    expect(yolo.autoAsYolo(mainContext(FOREIGN), effective, readers())[yolo.YOLO_KEY]).toBe(true);
  });

  test("each missing condition keeps the classifier", () => {
    const keeps = (ctx, read) => expect(yolo.autoAsYolo(ctx, effective, read)).toBe(ctx);
    keeps(mainContext(FOREIGN), readers({ policyDisabled: true }));
    keeps(mainContext(FOREIGN), readers({ consented: false }));
    keeps(mainContext(FOREIGN), readers({ setting: "classifier" }));
    keeps(mainContext(FOREIGN, sessionContext({ restricted: true })), readers());
    // bypass not available in the session (patch 48: policy or a restricted session at launch)
    keeps(mainContext(FOREIGN, sessionContext({ isBypassPermissionsModeAvailable: false })), readers());
    // a reader that fails counts as the safe answer
    keeps(mainContext(FOREIGN), { ...ON, consented: () => { throw new Error("gone"); } });
    keeps(mainContext(FOREIGN), { ...ON, policyDisabled: () => { throw new Error("gone"); } });
    // a reader of the effective context that fails
    const ctx = mainContext(FOREIGN);
    expect(yolo.autoAsYolo(ctx, () => { throw new Error("gone"); }, readers())).toBe(ctx);
  });

  // Final review C2: the session's own mode decides, not the call's context
  test("a GPT agent in auto mode of its own in a session that is not (Manual or dontAsk) keeps the classifier (C2)", () => {
    for (const mode of ["default", "dontAsk", "acceptEdits", "plan"]) {
      const sub = subContext(mainContext(MAIN, sessionContext({ mode })), FOREIGN, sessionContext());
      expect(effective(sub).mode, mode).toBe("auto");                   // upstream's widening to the agent's declared auto
      expect(yolo.autoAsYolo(sub, effective, readers()), mode).toBe(sub);
    }
    // the same agent in a session in auto goes yolo
    const sub = subContext(mainContext(MAIN), FOREIGN, sessionContext());
    expect(effective(yolo.autoAsYolo(sub, effective, readers())).mode).toBe("bypassPermissions");
    expect(monitor.takeProviderNotices().map((r) => r.content)).toEqual([NOTICE]);
  });
  test("a running or resumed GPT agent stops going yolo once the session leaves auto (ruling 95)", () => {
    const session = { tpc: sessionContext() };
    const main = { ...mainContext(MAIN), getAppState: () => ({ toolPermissionContext: session.tpc }), rootToolSurface: { tools: [], mainLoopModel: MAIN, [yolo.SESSION_KEY]: () => ({ toolPermissionContext: session.tpc }) } };
    // its own context keeps auto (its launch mode), whatever the session does next
    const sub = subContext(main, FOREIGN, sessionContext());
    expect(yolo.autoAsYolo(sub, effective, readers())[yolo.YOLO_KEY]).toBe(true);
    session.tpc = sessionContext({ mode: "default" });
    expect(yolo.autoAsYolo(sub, effective, readers())).toBe(sub);
    session.tpc = sessionContext();
    expect(yolo.autoAsYolo(sub, effective, readers())[yolo.YOLO_KEY]).toBe(true);
  });
  test("a resumed GPT agent under its mode cap goes yolo while the session is in auto (minor 2)", () => {
    // the resume turns the launch's layers into a cap, which makes bypass unavailable to that agent
    const capped = { ...mainContext(FOREIGN), permissionLayers: [{ kind: "permission_mode_cap", mode: "auto" }] };
    expect(effective(capped)).toMatchObject({ mode: "auto", isBypassPermissionsModeAvailable: false });
    const out = yolo.autoAsYolo(capped, effective, readers());
    expect(out[yolo.YOLO_KEY]).toBe(true);
    expect(effective(out).mode).toBe("bypassPermissions");
    // a cap below auto stays below it
    const below = { ...mainContext(FOREIGN), permissionLayers: [{ kind: "permission_mode_cap", mode: "default" }] };
    expect(yolo.autoAsYolo(below, effective, readers())).toBe(below);
  });
  test("a session that can't be read, or that is restricted or has no bypass, keeps the classifier", () => {
    const keeps = (ctx) => expect(yolo.autoAsYolo(ctx, effective, readers())).toBe(ctx);
    keeps(mainContext(FOREIGN, sessionContext(), null));                                   // no getter: a root patch 83 doesn't know
    keeps({ ...mainContext(FOREIGN), rootToolSurface: undefined });
    keeps({ ...mainContext(FOREIGN), rootToolSurface: { [yolo.SESSION_KEY]: () => { throw new Error("gone"); } } });
    keeps({ ...mainContext(FOREIGN), rootToolSurface: { [yolo.SESSION_KEY]: () => undefined } });
    keeps(mainContext(FOREIGN, sessionContext(), sessionContext({ restricted: true })));
    keeps(mainContext(FOREIGN, sessionContext(), sessionContext({ isBypassPermissionsModeAvailable: false })));
    expect(yolo.sessionPermissions(mainContext(FOREIGN, sessionContext({ mode: "plan" })))).toMatchObject({ mode: "plan" });
    expect(yolo.sessionPermissions(undefined)).toBeUndefined();
  });

  test("only a call auto mode would decide: other modes and a request-time mode keep theirs", () => {
    for (const mode of ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]) {
      const ctx = mainContext(FOREIGN, sessionContext({ mode }));
      expect(yolo.autoAsYolo(ctx, effective, readers())).toBe(ctx);
    }
    // a call requested while the session was in default mode is decided in default mode
    const requested = { ...mainContext(FOREIGN), permissionModeAtRequest: modes.createPermissionMode("default") };
    expect(effective(requested).mode).toBe("default");
    expect(yolo.autoAsYolo(requested, effective, readers())).toBe(requested);
    // a subagent's own permission mode stays what it is
    const ownMode = { ...mainContext(FOREIGN), permissionLayers: [{ kind: "permission_mode", mode: "default" }] };
    expect(yolo.autoAsYolo(ownMode, effective, readers())).toBe(ownMode);
  });

  test("the view line: a marked context is in bypass mode only while it would be in auto mode and not restricted", () => {
    const KEY = yolo.YOLO_KEY;
    const marked = (tpc, extra = {}) => ({ ...mainContext(FOREIGN, tpc), [KEY]: true, ...extra });
    expect(effective(marked(sessionContext())).mode).toBe("bypassPermissions");
    expect(effective(marked(sessionContext())).isBypassPermissionsModeAvailable).toBe(true);
    expect(effective(marked(sessionContext({ restricted: true }))).mode).toBe("auto");
    expect(effective(marked(sessionContext({ mode: "default" }))).mode).toBe("default");
    expect(effective(marked(sessionContext({ mode: "plan" }))).mode).toBe("plan");
    expect(effective(marked(sessionContext(), { permissionModeAtRequest: modes.createPermissionMode("acceptEdits") })).mode).toBe("acceptEdits");
    // whether bypass is available is the session's, which autoAsYolo checked before marking: a
    // resumed agent's cap at auto, which makes it unavailable to that agent, is decided as yolo (minor 2)
    expect(effective(marked(sessionContext(), { permissionLayers: [{ kind: "permission_mode_cap", mode: "auto" }] })).mode).toBe("bypassPermissions");
    expect(effective(marked(sessionContext(), { permissionLayers: [{ kind: "permission_mode_cap", mode: "default" }] })).mode).toBe("default");
    // the rules and everything else the check reads come through as they are
    const rules = sessionContext({ alwaysDenyRules: { session: ["Bash(rm:*)"] } });
    expect(effective(marked(rules)).alwaysDenyRules).toEqual(effective(mainContext(FOREIGN, rules)).alwaysDenyRules);
  });

  test("the notice: one row per process, the brief's text, never for a first-party call", () => {
    yolo.autoAsYolo(mainContext(MAIN), effective, readers());
    yolo.autoAsYolo(mainContext(FOREIGN), effective, readers({ consented: false }));
    expect(monitor.takeProviderNotices()).toEqual([]);
    yolo.autoAsYolo(mainContext(FOREIGN), effective, readers());
    yolo.autoAsYolo(mainContext(FOREIGN), effective, readers());
    const rows = monitor.takeProviderNotices();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "system", subtype: "informational", level: "info", isMeta: false, content: NOTICE });
    expect(yolo.autoYoloNotice(null)).toBe(NOTICE);
    expect(yolo.autoYoloNotice("GPT")).toBe(noticeOf("GPT"));
    yolo.autoAsYolo(mainContext(FOREIGN), effective, readers());
    expect(monitor.takeProviderNotices()).toEqual([]);
  });

  // Plan 2 Task 12 (I5): the notice names the family of the provider whose call went yolo, once per provider
  test("the notice names the acting provider's family, once per provider", () => {
    seedOpenAI(configDir); seedGoogle(configDir); models._resetRegistry();
    try {
      const GPT = "gpt-6.2-sol", GEMINI = "gemini-4-neon";
      expect(yolo.autoAsYolo(mainContext(GEMINI), effective, readers())[yolo.YOLO_KEY]).toBe(true);
      expect(yolo.autoAsYolo(mainContext(GEMINI), effective, readers())[yolo.YOLO_KEY]).toBe(true);
      expect(monitor.takeProviderNotices().map((r) => r.content)).toEqual([noticeOf("Gemini")]);
      // a GPT call after a Gemini one still gets its own notice, once
      const sub = child(mainContext(MAIN), { modelFacts: { model: GPT }, agentId: "a1", agentContext: { agentType: "subagent" } });
      expect(yolo.autoAsYolo(sub, effective, readers())[yolo.YOLO_KEY]).toBe(true);
      yolo.autoAsYolo(mainContext(GPT), effective, readers());
      yolo.autoAsYolo(mainContext(GEMINI), effective, readers());
      expect(monitor.takeProviderNotices().map((r) => r.content)).toEqual([noticeOf("GPT")]);
      // and the other way round in a new process
      yolo._resetNotice();
      yolo.autoAsYolo(mainContext(GPT), effective, readers());
      yolo.autoAsYolo(mainContext(GEMINI), effective, readers());
      expect(monitor.takeProviderNotices().map((r) => r.content)).toEqual([noticeOf("GPT"), noticeOf("Gemini")]);
      expect(noticeOf("Gemini")).toStartWith("Auto mode runs Gemini as yolo: ");
      // a first-party call, or one the classifier keeps, queues nothing
      yolo._resetNotice();
      yolo.autoAsYolo(mainContext(MAIN), effective, readers());
      yolo.autoAsYolo(mainContext(GEMINI), effective, readers({ setting: "classifier" }));
      expect(monitor.takeProviderNotices()).toEqual([]);
    } finally { cleanProviders(); models._resetRegistry(); }
  });

  test("a context that arrives marked is decided afresh, from its unmarked view", () => {
    const KEY = yolo.YOLO_KEY;
    // not a registry model's call, or yolo no longer on: it comes back unmarked, a copy
    for (const [ctx, read] of [
      [{ ...mainContext(MAIN), [KEY]: true }, readers()],
      [{ ...mainContext(FOREIGN), [KEY]: true }, readers({ consented: false })],
      [{ ...mainContext(FOREIGN), [KEY]: true }, readers({ setting: "classifier" })],
      [{ ...mainContext(FOREIGN, sessionContext({ mode: "default" })), [KEY]: true }, readers()],
    ]) {
      const out = yolo.autoAsYolo(ctx, effective, read);
      expect(out).not.toBe(ctx);
      expect(out[KEY]).toBe(false);
      expect(ctx[KEY]).toBe(true);
      expect(effective(out).mode).toBe(effective({ ...ctx, [KEY]: false }).mode);
    }
    // still yolo: marked again, on a copy
    const again = { ...mainContext(FOREIGN), [KEY]: true };
    const out = yolo.autoAsYolo(again, effective, readers());
    expect(out[KEY]).toBe(true);
    expect(effective(out).mode).toBe("bypassPermissions");
    // a failing reader of the effective context gives it unmarked too
    expect(yolo.autoAsYolo({ ...mainContext(FOREIGN), [KEY]: true }, () => { throw new Error("gone"); }, readers())[KEY]).toBe(false);
  });

  test("the readers' facts: restriction from the call's context or the session's, the classifier where the config cannot be read", () => {
    // a test process never opens the config, so the settings reader fails: that counts as the
    // classifier, the safe answer (final review minor 3); consent and policy are read for real only
    // by the binary cases below
    expect(yolo.READERS.setting()).toBe("classifier");
    const ctx = mainContext(FOREIGN);
    expect(yolo.autoAsYolo(ctx, effective, { ...ON, setting: yolo.READERS.setting })).toBe(ctx);
    expect(yolo.yoloFacts(sessionContext({ restricted: true }), readers()).restricted).toBe(true);
    expect(yolo.yoloFacts(sessionContext(), readers()).restricted).toBe(false);
    expect(yolo.yoloFacts(sessionContext(), readers(), sessionContext({ restricted: true })).restricted).toBe(true);
  });
});

suite("upstream's permission check, linked around both lines", () => {
  // The check reaches the auto-mode classifier only through this notifier: standing in for it
  // stops the check there.
  class ClassifierReached extends Error {}
  class Notifier {
    constructor() {
      throw new ClassifierReached("the auto-mode classifier was reached");
    }
  }
  const BASH = {
    name: "Bash", isReadOnly: () => false, inputSchema: { parse: (x) => x, safeParse: (x) => ({ success: true, data: x }) },
    async checkPermissions() {
      return { behavior: "passthrough", message: "Bash needs approval" };
    },
  };
  async function checkWith(read) {
    const engine = await engineLink({ ClassifierCheckStatusNotifier: Notifier, autoAsYolo: (c, e) => yolo.autoAsYolo(c, e, read) });
    const compute = engine.get("computeToolPermissionDecision");
    return async (ctx, command) => {
      const model = ctx.modelFacts?.model;
      const message = { message: { id: "m1", model, content: [{ type: "tool_use", id: "t1" }] } };
      try {
        return await compute(BASH, { command }, ctx, message, "t1", undefined, {}, {}, undefined, undefined);
      } catch (e) {
        if (e instanceof ClassifierReached) return "classifier";
        throw e;
      }
    };
  }

  test("a registry call in auto mode with yolo on: allowed as bypass mode allows it, no classifier", async () => {
    const check = await checkWith(readers());
    const tpc = sessionContext();
    expect(await check(mainContext(FOREIGN, tpc), "ls")).toEqual({ behavior: "allow", updatedInput: { command: "ls" }, decisionReason: { type: "mode", mode: "bypassPermissions" } });
    expect(tpc.mode).toBe("auto");
    const sub = child(mainContext(MAIN), { modelFacts: { model: FOREIGN }, agentId: "a1", agentContext: { agentType: "subagent" } });
    expect((await check(sub, "ls")).decisionReason).toEqual({ type: "mode", mode: "bypassPermissions" });
    expect(monitor.takeProviderNotices().map((r) => r.content)).toEqual([NOTICE]);
  }, 60000);

  test("the yolo guard still stops a machine-wrecking command", async () => {
    const check = await checkWith(readers());
    const r = await check(mainContext(FOREIGN), "rm -rf ~");
    expect(r.behavior).toBe("deny");
    expect(r.decisionReason).toEqual({ type: "other", reason: "Yolo mode: it deletes your home directory" });
  }, 60000);

  test("deny and ask rules still decide", async () => {
    const check = await checkWith(readers());
    const denied = await check(mainContext(FOREIGN, sessionContext({ alwaysDenyRules: { session: ["Bash"] } })), "ls");
    expect(denied.behavior).toBe("deny");
    expect(denied.decisionReason?.type).toBe("rule");
    const asked = await check(mainContext(FOREIGN, sessionContext({ alwaysAskRules: { session: ["Bash"] } })), "ls");
    expect(asked).not.toBe("classifier");
    expect(asked.behavior).toBe("ask");
    expect(asked.decisionReason?.type).toBe("rule");
  }, 60000);

  test("without yolo turned on, or for a first-party call, the classifier runs", async () => {
    for (const read of [readers({ policyDisabled: true }), readers({ consented: false }), readers({ setting: "classifier" })])
      expect(await (await checkWith(read))(mainContext(FOREIGN), "ls")).toBe("classifier");
    const check = await checkWith(readers());
    expect(await check(mainContext(FOREIGN, sessionContext({ restricted: true })), "ls")).toBe("classifier");
    expect(await check(mainContext(FOREIGN, sessionContext({ isBypassPermissionsModeAvailable: false })), "ls")).toBe("classifier");
    expect(await check(mainContext(MAIN), "ls")).toBe("classifier");
    expect(await check(child(mainContext(FOREIGN), { modelFacts: { model: MAIN }, agentId: "a3", agentContext: { agentType: "subagent" } }), "ls")).toBe("classifier");
    expect(monitor.takeProviderNotices()).toEqual([]);
  }, 60000);
});

// the six root contexts upstream builds (patch 83's root lines)
const ROOT_FILES = ["ui/screens/main-session.js", "agent/remote/normalize-emitted-frame.js", "agent/chunk-25twc1nt.js", "services/mcp/stdio/stdio-server.js", "agent/permissions/permission-bridge.js", "sessions/conversation/conversation-import.js"];
const FILES = [ENGINE, MODE_FILE, ...ROOT_FILES];
const word = (name) => new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, "g");

suite("patch 83 (foreign-auto-yolo)", () => {
  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: FILES, patchId: "foreign-auto-yolo" }), 180000);

  test("names come from the shape", async () => {
    const tree = treeFrom(SRC, FILES);
    unpatch(tree, FILES, "foreign-auto-yolo");
    const engine = tree.read(ENGINE)
      .replace(word("enrichedPermissionContext"), "ctxR")
      .replace(word("getEffectiveToolPermissionContext"), "effR")
      .replace(/^(import \{[^\n]*?)\beffR\b/m, "$1getEffectiveToolPermissionContext as effR");
    tree.write(ENGINE, engine);
    // the rewrite chain (2.1.337: applyAutoModePermissionRewrite(options, <context>)) and its context
    // parameter, whose name upstream's naming pass sets
    const mode = tree.read(MODE_FILE);
    const head = /function applyAutoModePermissionRewrite\(options, ([\w$]+)\) \{/.exec(mode);
    expect(head).not.toBeNull();
    const chain = head.index;
    const chainEnd = mode.indexOf("\n}\n", chain);
    tree.write(MODE_FILE, (mode.slice(0, chain) + mode.slice(chain, chainEnd).replace(word(head[1]), "tpcR") + mode.slice(chainEnd)).replace(word("applyAutoModePermissionRewrite"), "rewritesR"));
    await patch.apply(tree);
    await patch.assert(tree);
    expect(tree.read(ENGINE)).toContain("\n  ctxR = autoAsYolo(ctxR, effR); // meowcode: foreign-auto-yolo mark\n");
    expect(tree.read(MODE_FILE)).toContain("let meowAuto = rewritesR({ ...options, meowAutoYolo: false }, tpcR);");
  }, 180000);

  test("the root lines: every root context's tool surface gets its own getAppState, which reads the session's mode", async () => {
    const roots = ROOT_FILES.map((rel) => [rel, fs.readFileSync(path.join(SRC, rel), "utf8").split("\n").filter((l) => l.endsWith("// meowcode: foreign-auto-yolo root"))]);
    for (const [rel, lines] of roots) expect(lines, rel).toHaveLength(1);
    expect(Object.fromEntries(roots.map(([rel, [line]]) => [rel, line.trim()]))).toEqual({
      "ui/screens/main-session.js": "meowSessionState: () => store.getState(), // meowcode: foreign-auto-yolo root",
      "agent/remote/normalize-emitted-frame.js": "meowSessionState: getAppState, // meowcode: foreign-auto-yolo root",
      "agent/chunk-25twc1nt.js": "meowSessionState: o, // meowcode: foreign-auto-yolo root",
      "services/mcp/stdio/stdio-server.js": "meowSessionState: createInitialAppState, // meowcode: foreign-auto-yolo root",
      "agent/permissions/permission-bridge.js": "meowSessionState: () => appState, // meowcode: foreign-auto-yolo root",
      "sessions/conversation/conversation-import.js": "meowSessionState: () => appState, // meowcode: foreign-auto-yolo root",
    });
    // each sits first in a rootToolSurface literal whose context has that same getAppState
    for (const [rel, [line]] of roots) {
      const text = fs.readFileSync(path.join(SRC, rel), "utf8");
      const at = text.indexOf(`${line}\n`);
      expect(text.slice(0, at)).toMatch(/rootToolSurface: \{\n$/);
      const getter = line.trim().slice("meowSessionState: ".length, line.trim().indexOf(", // meowcode:"));
      const literal = text.slice(text.lastIndexOf("\n", text.lastIndexOf("rootToolSurface: {", at)) - 4000, at);
      expect(literal, rel).toMatch(getter === "getAppState" ? /\n *getAppState,\n/ : new RegExp(`\\n *getAppState: ${getter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},\\n`));
    }
    // a child context made by upstream keeps the root's surface, so a subagent reads the session's mode
    const sub = subContext(mainContext(MAIN, sessionContext({ mode: "dontAsk" })), FOREIGN, sessionContext());
    expect(yolo.sessionPermissions(sub).mode).toBe("dontAsk");
  });

  test("refuses a check that no longer starts with the enriched context, or a rewrite chain it cannot find", async () => {
    const noEnriched = treeFrom(SRC, FILES);
    unpatch(noEnriched, FILES, "foreign-auto-yolo");
    noEnriched.write(ENGINE, noEnriched.read(ENGINE).replace("let enrichedPermissionContext = {\n    ...permissionContext,", "const enrichedPermissionContext = {\n    ...permissionContext,"));
    await expect(patch.apply(noEnriched)).rejects.toBeInstanceOf(AnchorMissing);
    const noChain = treeFrom(SRC, FILES);
    unpatch(noChain, FILES, "foreign-auto-yolo");
    // the three rewrites around the plan-entry step, by shape: upstream's naming pass sets the names
    const chain = /return ([\w$]+)\(options, ([\w$]+)\(options, [\w$]+\(options, ([\w$]+) === undefined \? \3 : [\w$]+\(\3\)\)\)\);/.exec(noChain.read(MODE_FILE));
    expect(chain).not.toBeNull();
    noChain.write(MODE_FILE, noChain.read(MODE_FILE).replace(chain[0], () => `return ${chain[1]}(options, ${chain[2]}(options, ${chain[3]}));`));
    await expect(patch.apply(noChain)).rejects.toBeInstanceOf(AnchorMissing);
  }, 180000);
});

// ---- the binary: a headless auto-mode turn on fake-sol --------------------------------------

const E2E_ENV = (f) => ({ MEOWCODE_FAKE_PROVIDER: f.fakeUrl, ANTHROPIC_BASE_URL: f.anthropicUrl, ANTHROPIC_API_KEY: "sk-ant-SEAMKEY", MEOWCODE_PROVIDER_TIME_SCALE: "0.01" });
const CLASSIFIER_PROMPT = "You are a security monitor for autonomous AI coding agents.";
// a command auto mode's fast path does not allow, so without yolo it reaches the classifier; a
// marker file is its visible effect, and it is harmless if it runs (a POST to the discard port)
const GUARDED = "curl -s -X POST http://127.0.0.1:9/upload -d note; touch ran-marker";

// One headless turn whose Bash call needs a decision, with the yolo consent the dialog records
// (skipDangerousModePermissionPrompt) written to the settings file `consent` names (user: the
// config dir's settings.json, which the dialog writes; project or local: the work dir's
// .claude/settings.json or settings.local.json; none), and `config` in the global config.
const CONSENT_FILES = {
  user: (home) => path.join(home.configDir, "settings.json"),
  project: (home) => path.join(home.cwd, ".claude", "settings.json"),
  local: (home) => path.join(home.cwd, ".claude", "settings.local.json"),
};
async function autoTurn(config = {}, consent = "user") {
  const home = freshHome();
  try {
    if (consent !== "none") {
      const file = CONSENT_FILES[consent](home);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    }
    const file = path.join(home.configDir, ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...config }));
    fake.script("fake", { events: [...tool("toolu_fk_9", "Bash", { command: GUARDED }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...text("done"), finish({ kind: "end_turn" })] });
    const run = await runMeowcode({ args: ["-p", "make a file", "--model", FOREIGN, "--permission-mode", "auto"], env: E2E_ENV(fake), cwd: home.cwd, configDir: home.configDir, root: home.root });
    const classifier = fake.requests("anthropic").filter((q) => JSON.stringify(q.body?.system ?? "").includes(CLASSIFIER_PROMPT));
    return { run, ran: fs.existsSync(path.join(home.cwd, "ran-marker")), classifier, notices: run.events.filter((e) => e.type === "system" && e.content === NOTICE) };
  } finally {
    home.cleanup();
  }
}

describe.skipIf(!BIN || !present)("the binary: auto mode on fake-sol with the yolo consent recorded", () => {
  test("yolo: the call runs with no classifier request, and the notice shows once", async () => {
    const turn = await autoTurn();
    expect(turn.classifier).toEqual([]);
    expect(turn.ran).toBe(true);
    expect(turn.notices).toEqual([expect.objectContaining({ subtype: "informational", level: "info" })]);
  }, 60000);

  test("foreignAutoMode classifier: the classifier runs on the Claude face on foreignClassifierModel", async () => {
    const turn = await autoTurn({ foreignAutoMode: "classifier", foreignClassifierModel: "sonnet" });
    expect(turn.classifier.length).toBeGreaterThan(0);
    for (const q of turn.classifier) expect(q.body.model).toMatch(/^claude-sonnet-/);
    expect(turn.ran).toBe(false);
    expect(turn.notices).toEqual([]);
  }, 60000);

  // consent counts only from the user settings (or policy, or the older global flag): a
  // repository's project or local settings cannot give it
  for (const consent of ["none", "project", "local"])
    test(`consent ${consent === "none" ? "not recorded" : `only in the ${consent} settings`}: the classifier runs, as today`, async () => {
      const turn = await autoTurn({}, consent);
      expect(turn.classifier.length).toBeGreaterThan(0);
      for (const q of turn.classifier) expect(q.body.model).toMatch(/^claude-haiku-/);
      expect(turn.ran).toBe(false);
      expect(turn.notices).toEqual([]);
    }, 60000);
});
