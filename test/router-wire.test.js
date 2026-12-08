// What a main-session request sends with the effort router: the request builder's own effort code
// from a built tree (patch 54's slice: upstream's resolution with patches 54 and 74 in it), the
// router's runtime from that tree (meow-router-session.js, configured with a stand-in side query,
// clock and log), then upstream's own normalization of the conversation (convertMessagesToApiFormat,
// from the engine itself: it merges the tool-result turn and the line, and with the reminder fold and
// no mid-conversation system messages folds the line into the tool result), its marker placement
// (attachOutputConfig) and its top-level effort (the last marker's level, sent by applyEffortParam). Each step goes through the query loop's own blocks from that tree (patch 74:
// the step's tool calls, its results and the effort line) and each response's usage through
// logApiSuccess's own main-loop test and the router's usage block. Upstream's functions run as the
// tree has them; only the leaves that read the session's config (the model's default effort, the
// settings' effort caps) are stood in for.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where there is no
// tree at all; a tree without the router fails.
// Registry ids (the fake provider, GPT) are read through the tree's registry, so the temp-config
// helper comes first.
import { configDir } from "./support/openai-env.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { link } from "./upstream-link.js";
import { freshCatalog } from "./support/upstream.js";
import { effortSlice, runEffortSlice } from "../customize/patches/54-fork-effort.js";
import { loopCode, routerLocals, runLoopBlock, usageCode } from "../customize/patches/74-effort-router.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;

const OPUS = "claude-opus-5-5"; // takes per-message effort
const OLD = "claude-opus-4-6"; // takes effort, not per-message
const START = Date.parse("2026-11-23T10:00:00.000Z");
const SESSION = "5e551011-0000-4000-8000-0000000000bb";
const MAIN_CONTEXT = { agentType: "main", agentId: SESSION };
const LINE = (level) => `<system-reminder>Effort: ${level}.</system-reminder>`;

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

// The module `rel` imports `name` from, as the tree has it: [its tree path, the module].
async function providerOf(rel, name) {
  const file = path.join(SRC, rel);
  for (const m of fs.readFileSync(file, "utf8").matchAll(/^import \{([^}]*)\} from "([^"]+)";$/gm)) {
    if (!m[1].split(",").some((p) => p.trim().split(/\s+as\s+/).at(-1) === name)) continue;
    const to = path.resolve(path.dirname(file), m[2]);
    return [path.relative(SRC, to), await import(to)];
  }
  throw new Error(`${rel} imports no ${name}`);
}

let loaded = null;
async function upstream() {
  if (loaded) return loaded;
  const text = fs.readFileSync(`${SRC}/meowcode-engine.js`, "utf8");
  const slice = effortSlice(text);
  if (!slice.code.includes("levelForRequest(")) throw new Error(`${SRC}: the request's effort code asks no router for its level (patch 74 is not in this tree)`);
  const n = slice.names;
  // the config-backed leaves: the user's default is high, and no settings cap a model's effort
  const pe = await link(SRC, "agent/models/permission-effort-config.js", { getDefaultEffort: () => "high", getConfiguredMaxEffortLevel: () => null, getMaxEffortLevel: () => null });
  const eng = await link(SRC, "meowcode-engine.js", { resolveEffortLevel: pe.get("resolveEffortLevel"), normalizeEffortForModel: pe.get("normalizeEffortForModel") });
  const router = await import(path.join(SRC, "meow-router-session.js"));
  const rows = await import(path.join(SRC, "meow-router-rows.js"));
  const own = await import(path.join(SRC, "meow-turn-effort.js"));
  // the tree's registry: the registry cases hand the effort code its own answers
  const models = await import(path.join(SRC, "meow-models.js"));
  // the query loop's blocks and logApiSuccess's usage block, as the tree holds them
  const loopText = fs.readFileSync(`${SRC}/agent/messaging/queued-prompt-host-hooks.js`, "utf8");
  let loop;
  let success;
  let locals;
  try {
    loop = loopCode(loopText);
    success = usageCode(text);
    locals = routerLocals(text);
  } catch (e) {
    throw new Error(`${SRC}: the query loop or logApiSuccess hands the router nothing (patch 74's loop and usage parts are not in this tree): ${e.message}`);
  }
  // the top-level effort: `let top = wrap(() => lastMarkerOr(messages, resolved, l => normalizeEffortForModel(l, model)))`
  const top = new RegExp(`let \\w+ = [\\w$]+\\(\\(\\) => ([\\w$]+)\\(\\w+, ${n.resolvedEffort}, `).exec(text.slice(text.indexOf("// meowcode: an agent's own turn effort")));
  loaded = {
    slice,
    n,
    pe,
    eng,
    router,
    rows,
    own,
    models,
    lastMarkerOr: eng.get(top[1]),
    attach: eng.get("attachOutputConfig"),
    applyEffortParam: eng.get("applyEffortParam"),
    // upstream's normalizer, from the engine module itself (the request builder's own path to it)
    convert: (await import(path.join(SRC, "meowcode-engine.js"))).convertMessagesToApiFormat,
    // forgets the cached per-model answers (mid-conversation system), after a capability change
    pruneModel: (await providerOf((await providerOf("meowcode-engine.js", "hasMidConversationSystemBeta"))[0], "pruneModelBetaCaches"))[1].pruneModelBetaCaches,
    midConv: locals.midConv,
    createUserMessage: eng.get("createUserMessage"),
    BETA: eng.get(n.beta),
    loop,
    success,
  };
  return loaded;
}

// The router's runtime, from the tree, with a stand-in side query (each call waits for the test
// to answer it), settings, clock, timers and log. Every test starts it afresh.
function harness(up, settings = {}) {
  const h = { t: START, seq: 0, timers: new Map(), calls: [], records: [], settings: { routerMode: "on", routerModel: "haiku-medium", routerTiming: "step", routerRows: true, routerBudget: 20, routerAuditBudget: 5, routerAuditModel: "opus-medium", maxEffort: null, ...settings } };
  h.decisions = () => h.calls.filter((c) => c.args.querySource === "meow_router");
  up.router.configureRouter({
    query: (args) => new Promise((resolve, reject) => h.calls.push({ args, resolve, reject })),
    settings: () => h.settings,
    sessionId: () => SESSION,
    now: () => h.t,
    random: () => 0.99,
    timers: {
      setTimeout: (fn, ms) => {
        const id = ++h.seq;
        h.timers.set(id, { at: h.t + (ms ?? 0), fn });
        return { id, unref() {} };
      },
      clearTimeout: (handle) => h.timers.delete(handle?.id),
    },
    log: (r) => (h.records.push(r), true),
    readLog: () => [],
    envEffort: () => undefined,
    priceOutput: () => 0,
  });
  h.steps = () => h.records.filter((r) => r.type === "step");
  return h;
}

const decision = (level, { confidence = 0.9, kind = "read", reason = "reading files for context" } = {}) => ({
  text: JSON.stringify({ level, confidence, kind, reason }),
  usage: { input_tokens: 900, output_tokens: 40, cache_read_input_tokens: 2400 },
  costUsd: 0.0004,
  model: "claude-haiku-5-5",
  isError: false,
});
async function answer(h, level, opts) {
  h.decisions().at(-1).resolve(decision(level, opts));
  await flush();
}

// The loop's clock and uuids (upstream's deps), for the messages the loop makes.
const DEPS = { now: () => "2026-11-23T10:00:30.000Z", uuid: () => "line-uuid" };

// One step of a query loop through the loop's own blocks from the tree: the dispatch once the
// response has streamed (`replies`, one assistant message per content block, as upstream yields
// them, and `uses`, its tool calls), then `between` while the tools run, then the results once
// they are done (`results`, the step's tool-result messages), then the line where the next request
// is built. `main` is the loop's main-thread test, `aborted` its turn's abort signal. Returns the step's results as the next request
// gets them, what the blocks yielded, in order, and apart from that the router's display-only rows
// (which never join the step's results).
async function loopStep(up, { main = true, replies = [], uses = [], results = [], between, aborted = false } = {}) {
  const n = up.loop.names;
  const toolResults = [...results];
  const scope = {
    [n.isMainThread]: main,
    [n.context]: { abortController: { signal: { aborted } } },
    [n.assistantMessages]: replies,
    [n.toolUseBlocks]: uses,
    [n.toolResults]: toolResults,
    [n.deps]: DEPS,
    onToolCallsDispatched: up.router.onToolCallsDispatched,
    onToolResults: up.router.onToolResults,
    stepLine: up.router.stepLine,
    createUserMessage: up.createUserMessage,
    takeRouterRows: up.rows.takeRouterRows,
  };
  const all = await runLoopBlock(up.loop.dispatch, scope);
  await between?.();
  all.push(...(await runLoopBlock(up.loop.results, scope)));
  // an aborted turn leaves the loop (upstream's aborted-tools path) before the next request is built
  if (!aborted) all.push(...(await runLoopBlock(up.loop.line, scope)));
  const isRow = (m) => m.type === "system" && m.subtype === "meow_router";
  if (toolResults.some(isRow)) throw new Error("a display-only row joined the step's results");
  return { toolResults, yielded: all.filter((m) => !isRow(m)), rows: all.filter(isRow) };
}

// The query loop's main-thread test, upstream's own (prepareQueryTurn's), for a loop's query
// source and agent id.
function isMainThread(up, { querySource, agentId }) {
  const n = up.loop.names;
  const scope = { [n.querySource]: querySource, [n.options]: { toolUseContext: { agentId } } };
  return new Function("scope", `with (scope) {\n${up.loop.mainQueryTest}\n${up.loop.mainThreadTest}\nreturn ${n.isMainThread};\n}`)(scope);
}

// A request's success as logApiSuccess logs it: its own main-loop test, then the router's usage
// block, with the request's query source, agent context, usage, cost, id and timing.
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
function reportUsage(up, { querySource = "repl_main_thread", agentContext = MAIN_CONTEXT, usage = USAGE, costUSD = 0.01, requestId, durationMs = 1200, ttftMs = 300 } = {}) {
  const n = up.success.names;
  const vars = {
    [n.querySource]: querySource,
    [n.agentContext]: agentContext,
    [n.usage]: usage,
    [n.cost]: costUSD,
    [n.requestId]: requestId,
    [n.ms]: durationMs,
    [n.ttftMs]: ttftMs,
    recordUsage: up.router.recordUsage,
  };
  const scope = new Proxy(vars, {
    has: (t, k) => typeof k === "string" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : up.eng.get(k)),
  });
  new Function("scope", `with (scope) {\n${up.success.mainTest}\n${up.success.code}\n}`)(scope);
}

// A main-session conversation, one request at a time: what the builder resolves, the markers the
// conversation gets, the top-level effort it sends, then the response's usage (unless `usage` is
// false), so the runtime counts the next request as the next step.
function conversation(up, h, defaults = {}) {
  const c = { messages: [], sent: [], seq: 0 };
  c.user = (text = "Fix the failing date test.") => {
    const m = { type: "user", uuid: `u${++c.seq}`, message: { role: "user", content: text } };
    c.messages.push(m);
    up.router.onUserTurn({ messages: [m], human: true, baseline: defaults.baseline ?? "high", model: defaults.model ?? OPUS });
  };
  c.request = (over = {}, { usage = true } = {}) => {
    const r = sendRequest(up, { ...defaults, ...over, messages: c.messages });
    r.meowRouter?.ran(r.markers.at(-1) ?? r.topLevel);
    r.requestId = `req_${++c.seq}`;
    if (usage) reportUsage(up, { querySource: r.options.querySource, agentContext: r.options.agentContext, requestId: r.requestId });
    c.sent.push({ markers: r.markers, topLevel: r.topLevel });
    c.last = r;
    return r;
  };
  // the step's tool call and its result through the loop's blocks; the decision the call starts
  // (where the router asks one) is answered with `level` while the tools run, or after the line
  // point with `late` (no answer with level null). The step's messages join the conversation as
  // the next request gets them: the call, its result, and the effort line where the loop adds one.
  // Returns the line's text, or null.
  c.tools = async (level, opts, { late = false } = {}) => {
    const id = `toolu_${++c.seq}`;
    const use = { type: "tool_use", id, name: "Read", input: { file_path: "/repo/a.js" } };
    const asst = { type: "assistant", uuid: `a${c.seq}`, perTurnEffort: c.last.perTurn, message: { id: `msg_${c.seq}`, role: "assistant", content: [use] } };
    const result = { type: "user", uuid: `r${c.seq}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: false }] } };
    c.messages.push(asst);
    const asked = h.decisions().length;
    const decide = async () => {
      if (level != null && h.decisions().length > asked) await answer(h, level, opts);
    };
    c.step = await loopStep(up, { replies: [asst], uses: [use], results: [result], between: late ? undefined : decide });
    if (late) await decide();
    c.messages.push(...c.step.toolResults);
    return c.step.yielded[0]?.message.content ?? null;
  };
  return c;
}

// one request through the builder's effort code and upstream's normalization, marker and top-level
// effort code (`options` replaces any of the request's options, as a side query's own would). The
// body model the messages are normalized for is the request's model, which the builder hands both
// its effort code and the normalizer; `normalizeAs` hands the normalizer another one only, standing
// in for an upstream fold the request can't foresee. `reminderFold` is upstream's fold setting.
// `registry` hands the effort code the tree's registry (foreignProviderOf, registryEntry); without
// it they answer as for a native model.
function sendRequest(up, { model = OPUS, effortValue = "high", turnEffort, hookEffortValue, agentId, querySource, perMessageBeta = true, messages, credentials = { accessToken: "tok" }, thinking = { type: "adaptive" }, options: extra = {}, reminderFold = false, normalizeAs, registry = false } = {}) {
  const { slice, n, eng, pe, BETA } = up;
  const main = agentId === undefined;
  const options = {
    model,
    effortValue,
    turnEffort,
    hookEffortValue,
    agentId,
    querySource: querySource ?? (main ? "repl_main_thread" : "agent:fork"),
    agentContext: main ? { agentType: "main" } : { agentType: "subagent", agentId },
    credentials,
    ...extra,
  };
  const vars = {
    [n.options]: options, [n.model]: model, resolvedModel: model, [n.bodyModel]: model, [n.thinking]: thinking,
    [n.betas]: perMessageBeta ? [BETA] : [], [n.wrap]: (f) => f(), [up.midConv]: model,
    ...registryStandIns(up, registry),
    // the builder's own bookkeeping the slice passes on: the context window size check
    getContextWindowLimit: () => undefined,
  };
  const scope = new Proxy(vars, {
    has: (t, k) => typeof k === "string" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : eng.get(k)),
    set: (t, k, v) => ((t[k] = v), true),
  });
  const r = runEffortSlice(slice, scope, ["meowRouter"]);
  // upstream's normalization of the conversation for the body model
  const convo = up.convert(messages ?? [{ type: "user", uuid: "u0", message: { role: "user", content: "Fix the bug." } }], [], normalizeAs ?? model, { reminderFold });
  // upstream's normalization attaches markers only where the beta is on and the model takes them
  const marks = vars[n.betas].includes(BETA) && eng.get("supportsPerTurnEffort")({ model, canonical: eng.get("resolveModelIdentity")(model) });
  const sentMessages = marks && r.perTurn !== undefined ? up.attach(convo, { effort: r.perTurn }) : convo;
  const sent = up.lastMarkerOr(sentMessages, r.resolved, (l) => pe.get("normalizeEffortForModel")(l, model));
  const outputConfig = {};
  up.applyEffortParam(sent, outputConfig, {}, [], model);
  const markers = sentMessages.filter((m) => m.type === "api_system" && m.outputConfig?.effort).map((m) => m.outputConfig.effort);
  return { ...r, markers, topLevel: outputConfig.effort, sentMessages, options };
}

// The registry lookups the effort code makes (patches 54 and 74): native by default (no provider,
// no entry), else the tree's own.
const registryStandIns = (up, registry) =>
  registry ? { foreignProviderOf: up.models.foreignProviderOf, registryEntry: up.models.registryEntry } : { foreignProviderOf: () => null, registryEntry: () => undefined };

// Patch 54's slice alone, for an agent's request with its own turn effort (`ownEffort`) on a
// request whose own level is `perTurn`, with `betas` and the body model `bodyModel`: the
// request's resolved, normalized and per-turn effort after it. Registry ids get the tree's
// registry. `takesMarker` stands in for upstream's answer to whether the model takes the
// per-message marker (supportsPerTurnEffort), which for a registry id the capability layer gives.
function runSlice(up, { bodyModel, betas = [], ownEffort, perTurn = "high", registry = true, takesMarker }) {
  const { slice, n, eng } = up;
  const options = { model: bodyModel, effortValue: perTurn, agentId: "a1", querySource: "agent:fork", agentContext: { agentType: "subagent", agentId: "a1" } };
  const vars = {
    [n.options]: options, [n.model]: bodyModel, resolvedModel: bodyModel, [n.bodyModel]: bodyModel, [n.thinking]: { type: "adaptive" },
    [n.betas]: betas, [n.wrap]: (f) => f(), [up.midConv]: bodyModel,
    getContextWindowLimit: () => undefined,
    ownTurnEffort: (id) => (id === "a1" ? ownEffort : undefined),
    levelForRequest: () => { throw new Error("an agent's request asked the router"); },
    ...(takesMarker === undefined ? {} : { supportsPerTurnEffort: () => takesMarker }),
    ...registryStandIns(up, registry),
  };
  const scope = new Proxy(vars, {
    has: (t, k) => typeof k === "string" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : eng.get(k)),
    set: (t, k, v) => ((t[k] = v), true),
  });
  const r = runEffortSlice(slice, scope);
  return { resolvedEffort: r.resolved, normalized: r.normalized, perTurn: r.perTurn };
}

// Patch 74's perMessage for a main request on `model`, from the tree's effort code: what it hands
// the router. `betas` is the request's betas, `midConv` whether the body model takes
// mid-conversation system messages. Registry ids get the tree's registry.
function routerPerMessage(up, { model, betas = [], midConv = false, registry = true }) {
  const { slice, n, eng } = up;
  const asked = [];
  const vars = {
    [n.options]: { model, effortValue: "high", querySource: "repl_main_thread", agentContext: { agentType: "main" } },
    [n.model]: model, resolvedModel: model, [n.bodyModel]: model, [n.thinking]: { type: "adaptive" },
    [n.betas]: betas, [n.wrap]: (f) => f(), [up.midConv]: model,
    getContextWindowLimit: () => undefined,
    hasMidConversationSystemBeta: () => midConv,
    levelForRequest: (req) => (asked.push(req), { effort: undefined, ran() {} }),
    ...registryStandIns(up, registry),
  };
  const scope = new Proxy(vars, {
    has: (t, k) => typeof k === "string" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : eng.get(k)),
    set: (t, k, v) => ((t[k] = v), true),
  });
  runEffortSlice(slice, scope);
  if (asked.length !== 1) throw new Error(`the request asked the router ${asked.length} times`);
  return asked[0].perMessage;
}

const blocksOf = (m) => (typeof m.message?.content === "string" ? [{ type: "text", text: m.message.content }] : Array.isArray(m.message?.content) ? m.message.content : []);
const lines = (c) => c.messages.flatMap(blocksOf).filter((b) => b.type === "text" && /Effort:/.test(b.text));

let env;
const saveEnv = () => {
  env = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
};
afterEach(async () => {
  if (env !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = env;
  env = undefined;
  // aborts whatever a test left in flight, and leaves the runtime inert for the next file
  if (loaded) loaded.router.configureRouter({ log: () => true, readLog: () => [] });
});

suite("the router's level on the wire", () => {
  test("turn start applies the router's level with no effort line", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    expect(h.decisions()).toHaveLength(1);
    let waited = true;
    const wait = up.router.beforeRequest().then(() => (waited = false));
    await answer(h, "low");
    await wait;
    expect(waited).toBe(false);
    const r = c.request();
    // the marker after the user's message applies with no line, and upstream copies it top-level
    expect(r.markers).toEqual(["low"]);
    expect(r.topLevel).toBe("low");
    expect(r.resolved).toBe("high");
    expect(lines(c)).toEqual([]);
    expect(up.router.routerLevel()).toBe("low");
    up.router.endTurn({});
    expect(h.steps()[0]).toMatchObject({ level: "low", baseline: "high", why: "router", switched: true, line: false, decision: { at: "turn", level: "low", ready: true } });

    // a raise from a user at medium goes out the same way
    const g = harness(up);
    const d = conversation(up, g, { effortValue: "medium", baseline: "medium" });
    d.user();
    await answer(g, "high", { kind: "design" });
    const raised = d.request();
    expect([raised.markers, raised.topLevel, raised.resolved]).toEqual([["high"], "high", "medium"]);
    up.router.endTurn({});
    expect(g.steps()[0]).toMatchObject({ level: "high", baseline: "medium", why: "router" });
  });

  test("a routed mid-loop request sends the marker and the same top-level level", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "high", { kind: "debug", reason: "debugging a failing test" });
    expect(c.request().topLevel).toBe("high");
    // the step's decision lands while its tools run; the line point commits it
    const line = await c.tools("low");
    expect(line).toBe("<system-reminder>Effort: low.</system-reminder>");
    const r = c.request();
    expect(r.perTurn).toBe("low");
    expect(r.markers).toEqual(["high", "low"]);
    expect(r.topLevel).toBe("low");
    // the last marker sits right after the tool-result turn that carries the line
    expect(r.sentMessages.at(-1).outputConfig).toEqual({ effort: "low" });
    expect(r.sentMessages.at(-2).message.content.at(-1).text).toBe(line);
    expect(up.router.routerLevel()).toBe("low");
    // the side query goes with the main session's latest credentials, none before its first request
    expect(h.decisions().map((d) => d.args.credentials)).toEqual([undefined, { accessToken: "tok" }]);
    // the next step holds the committed level: no new line, the same marker
    expect(await c.tools("low")).toBeNull();
    expect(c.request()).toMatchObject({ markers: ["high", "low"], topLevel: "low" });
    up.router.endTurn({});
    expect(h.steps().map((s) => [s.level, s.line])).toEqual([["high", false], ["low", true], ["low", false]]);
  });

  test("shadow sends exactly what off sends", async () => {
    saveEnv();
    const up = await upstream();
    const run = async (mode) => {
      const h = harness(up, { routerMode: mode });
      const c = conversation(up, h);
      c.user();
      if (mode === "shadow") await answer(h, "low");
      c.request();
      for (const level of ["xhigh", "low"]) {
        expect(await c.tools(level, { kind: "debug" })).toBeNull();
        c.request();
      }
      up.router.endTurn({});
      return { c, h };
    };
    const off = await run("off");
    const shadow = await run("shadow");
    expect(off.c.sent).toHaveLength(3);
    expect(shadow.c.sent).toEqual(off.c.sent);
    expect(off.c.sent.at(-1)).toEqual({ markers: ["high"], topLevel: "high" });
    expect(JSON.stringify(shadow.c.messages)).toBe(JSON.stringify(off.c.messages));
    // shadow decided all three steps and applied none
    expect(shadow.h.decisions()).toHaveLength(3);
    expect(shadow.h.steps().map((s) => [s.level, s.wouldHave])).toEqual([["high", "low"], ["high", "low"], ["high", "low"]]);
    expect(off.h.calls).toEqual([]);
  });

  test("the permission layer's turn effort caps a raise and does not lower the turn", async () => {
    saveEnv();
    const up = await upstream();
    // the user's own level is medium; the permission layer runs the turn at high, as upstream
    // resolves it, and that is as high as the router may take it
    const h = harness(up);
    const c = conversation(up, h, { effortValue: "medium", turnEffort: "high" });
    c.user();
    await answer(h, "xhigh", { kind: "design" });
    const r = c.request();
    expect(r.resolved).toBe("high");
    expect([r.markers, r.topLevel]).toEqual([["high"], "high"]);
    // a raise mid-loop stops at the turn's level too, and needs no line
    expect(await c.tools("xhigh", { kind: "debug" })).toBeNull();
    expect(c.request()).toMatchObject({ markers: ["high"], topLevel: "high" });
    // the caps limit raises only: the router may still go lower
    expect(await c.tools("low")).toBe("<system-reminder>Effort: low.</system-reminder>");
    expect(c.request()).toMatchObject({ markers: ["high", "low"], topLevel: "low" });
    up.router.endTurn({});
    expect(h.steps()[0]).toMatchObject({ baseline: "high", caps: ["high"], level: "high" });

    // with /config's maximum below the turn as well, the lower cap still never pulls the turn
    // under its own level
    const g = harness(up, { maxEffort: "low" });
    const d = conversation(up, g, { effortValue: "medium", turnEffort: "high" });
    d.user();
    await answer(g, "xhigh", { kind: "design" });
    expect(d.request()).toMatchObject({ markers: ["high"], topLevel: "high" });
    up.router.endTurn({});
    expect(g.steps()[0]).toMatchObject({ baseline: "high", caps: ["low", "high"], level: "high" });
  });

  test("a hook's effort holds the router", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h, { hookEffortValue: "medium" });
    c.user();
    await answer(h, "low");
    const r = c.request();
    expect([r.markers, r.topLevel]).toEqual([["medium"], "medium"]);
    expect(await c.tools("xhigh", { kind: "debug" })).toBeNull();
    expect(c.request()).toMatchObject({ markers: ["medium"], topLevel: "medium" });
    up.router.endTurn({});
    expect(h.steps().map((s) => [s.why, s.baseline, s.level])).toEqual([["held-hook", "medium", "medium"], ["held-hook", "medium", "medium"]]);
    expect(up.router.routerLevel()).toBeNull();
  });

  test("stands down on a model without per-message effort", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "low");
    expect(c.request()).toMatchObject({ markers: ["low"], topLevel: "low" });
    // the session moves to a model that takes effort but no per-message marker: the router
    // stands down, and the request goes at the user's level, top-level only
    await c.tools("low");
    const moved = c.request({ model: OLD });
    expect([moved.markers, moved.topLevel, moved.resolved]).toEqual([[], "high", "high"]);
    expect(up.router.routerLevel()).toBeNull();
    up.router.endTurn({});
    // the same once the API turned the per-message beta down on a model that takes it
    c.user();
    await answer(h, "low");
    const rejected = c.request({ perMessageBeta: false });
    expect([rejected.markers, rejected.topLevel]).toEqual([[], "high"]);
    up.router.endTurn({});
    expect(h.steps().map((s) => [s.why, s.standDown, s.level])).toEqual([
      ["router", null, "low"],
      ["stood-down", "no-per-message", "high"],
      ["stood-down", "no-per-message", "high"],
    ]);
  });

  test("headless requests are not routed", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const r = sendRequest(up, { querySource: "sdk" });
    r.meowRouter?.ran(r.markers.at(-1) ?? r.topLevel);
    expect([r.markers, r.topLevel, r.resolved]).toEqual([["high"], "high", "high"]);
    // the process is headless from there on: nothing is asked, applied or written
    const c = conversation(up, h);
    c.user();
    expect(c.request({ querySource: "sdk" })).toMatchObject({ markers: ["high"], topLevel: "high" });
    up.router.endTurn({});
    expect(h.calls).toEqual([]);
    expect(h.records).toEqual([]);
  });

  test("the router's own query runs at the router's effort, whatever CLAUDE_CODE_EFFORT_LEVEL says", async () => {
    saveEnv();
    const up = await upstream();
    const asked = [];
    const query = await link(SRC, "meow-router-query.js", {
      queryModel: async (req) => (asked.push(req), { isApiErrorMessage: false, message: { model: "claude-haiku-5-5", content: [], usage: null } }),
      getDefaultHaikuModel: () => "claude-haiku-5-5",
    });
    await query.get("routerQuery")({ systemPrompt: "s", userPrompt: "u", schema: { type: "object" }, model: "haiku", effort: "low", querySource: "meow_router", maxTokens: 6000 });
    const { options, thinkingConfig } = asked[0];
    // the request builder's own effort code, on the options the router's query hands it
    const sent = () => sendRequest(up, { model: options.model, querySource: options.querySource, thinking: thinkingConfig, options });
    for (const env of [undefined, "xhigh", "auto"]) {
      if (env === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
      else process.env.CLAUDE_CODE_EFFORT_LEVEL = env;
      const r = sent();
      expect([env, r.resolved, r.markers, r.topLevel]).toEqual([env, "low", ["low"], "low"]);
      expect(r.meowRouter).toBeUndefined();
    }
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  });

  test("an agent's request never asks the router", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "low");
    const agent = sendRequest(up, { agentId: "agent-1", querySource: "agent:custom" });
    expect(agent.meowRouter).toBeUndefined();
    expect([agent.markers, agent.topLevel]).toEqual([["high"], "high"]);
    // the main session's turn is untouched: its first request still takes the decision
    expect(c.request()).toMatchObject({ markers: ["low"], topLevel: "low" });
  });

  test("a fork at its own effort: marker and top-level carry it where the model takes per-message effort, top-level only where it doesn't", async () => {
    saveEnv();
    const up = await upstream();
    harness(up);
    up.own.setOwnTurnEffort("fork-1", "medium");
    try {
      const marked = sendRequest(up, { agentId: "fork-1" });
      expect([marked.markers.at(-1), marked.topLevel, marked.resolved]).toEqual(["medium", "medium", "high"]);
      const plain = sendRequest(up, { agentId: "fork-1", model: OLD });
      expect([plain.markers, plain.topLevel, plain.resolved]).toEqual([[], "medium", "medium"]);
    } finally {
      up.own.setOwnTurnEffort("fork-1", undefined);
    }
  });
});

suite("registry ids on the wire", () => {
  // The tree's registry (and upstream's catalog index built from it) is cached per process, and
  // `bun test` runs every file in one: a file that ran first may have built it without the fake
  // provider, or under another config dir. Each case sets the env it needs and rebuilds both, and
  // puts the env back and drops them again after, so the next file builds its own.
  let saved;
  beforeEach(async () => {
    saved = { fake: process.env.MEOWCODE_FAKE_PROVIDER, config: process.env.CLAUDE_CONFIG_DIR };
    process.env.MEOWCODE_FAKE_PROVIDER = saved.fake || "http://127.0.0.1:9";
    process.env.CLAUDE_CONFIG_DIR = configDir;
    await freshCatalog();
  });
  afterEach(async () => {
    for (const [k, v] of [["MEOWCODE_FAKE_PROVIDER", saved.fake], ["CLAUDE_CONFIG_DIR", saved.config]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await freshCatalog();
  });
  const SOL = "fake-sol"; // effortPerRequest: true
  const LUNA = "fake-luna"; // effortPerRequest: false
  const GPT = "gpt-6.2-sol"; // effortPerRequest: false (every gpt-* id is openai's)

  test("a registry id's own turn effort goes top-level, whatever the betas", async () => {
    saveEnv();
    const up = await upstream();
    // even where upstream's capability answer says the model takes the marker
    for (const betas of [[up.BETA], []]) {
      for (const takesMarker of [undefined, true]) {
        expect(runSlice(up, { bodyModel: SOL, betas, ownEffort: "high", perTurn: "medium", takesMarker })).toMatchObject({ resolvedEffort: "high", normalized: "high", perTurn: "high" });
        expect(runSlice(up, { bodyModel: GPT, betas, ownEffort: "high", perTurn: "medium", takesMarker })).toMatchObject({ resolvedEffort: "high", normalized: "high", perTurn: "high" });
      }
    }
    // a Claude model with the beta keeps it in the marker only
    expect(runSlice(up, { bodyModel: OPUS, betas: [up.BETA], ownEffort: "high", perTurn: "medium", registry: false })).toMatchObject({ resolvedEffort: "medium", normalized: "medium", perTurn: "high" });
  });

  test("the router's perMessage is the registry's effortPerRequest for registry ids", async () => {
    saveEnv();
    const up = await upstream();
    expect(up.models.registryEntry(SOL)?.effortPerRequest).toBe(true);
    expect(routerPerMessage(up, { model: SOL })).toBe(true);
    expect(routerPerMessage(up, { model: SOL, betas: [up.BETA], midConv: true })).toBe(true);
    expect(routerPerMessage(up, { model: LUNA, betas: [up.BETA], midConv: true })).toBe(false);
    expect(routerPerMessage(up, { model: GPT, betas: [up.BETA], midConv: true })).toBe(false);
    expect(routerPerMessage(up, { model: GPT })).toBe(false);
    // a Claude model still needs the beta and mid-conversation system messages
    expect(routerPerMessage(up, { model: OPUS, betas: [up.BETA], midConv: true })).toBe(true);
    expect(routerPerMessage(up, { model: OPUS, betas: [up.BETA], midConv: false })).toBe(false);
    expect(routerPerMessage(up, { model: OPUS, betas: [], midConv: true })).toBe(false);
  });

  test("a routed registry conversation changes only the top-level effort, and no line joins it", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h, { model: SOL, perMessageBeta: false, registry: true });
    c.user();
    await answer(h, "high", { kind: "debug", reason: "debugging a failing test" });
    const first = c.request();
    expect([first.markers, first.topLevel, first.resolved]).toEqual([[], "high", "high"]);
    expect(await c.tools("low")).toBeNull();
    const second = c.request();
    expect([second.markers, second.topLevel, second.resolved]).toEqual([[], "low", "low"]);
    expect(lines(c)).toEqual([]);
    expect(c.step.yielded).toEqual([]);
    expect(up.router.routerLevel()).toBe("low");
    // the prefix the next request is built on is the one the last one sent, plus the step's turns
    expect(await c.tools("low")).toBeNull();
    expect(c.request()).toMatchObject({ markers: [], topLevel: "low" });
    up.router.endTurn({});
    // the second step follows the change of level, carried top-level: a switch, with no line
    expect(h.steps()[1]).toMatchObject({ switched: true, line: false });
    expect(h.steps().map((s) => [s.provider, s.level, s.standDown, s.line])).toEqual([["fake", "high", null, false], ["fake", "low", null, false], ["fake", "low", null, false]]);
    expect(lines(c)).toEqual([]);
  });

  test("a GPT conversation stands down: the user's level, top-level, no line", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h, { model: GPT, perMessageBeta: false, registry: true });
    c.user();
    // the turn's first decision is asked (nothing has stood down on this model yet), and the
    // request then stands down at the user's level
    expect(h.decisions()).toHaveLength(1);
    await answer(h, "low");
    expect(c.request()).toMatchObject({ markers: [], topLevel: "high" });
    expect(await c.tools("low")).toBeNull();
    expect(c.request()).toMatchObject({ markers: [], topLevel: "high" });
    up.router.endTurn({});
    expect(lines(c)).toEqual([]);
    expect(h.steps().map((s) => [s.provider, s.standDown])).toEqual([["openai", "no-per-message"], ["openai", "no-per-message"]]);
  });
});

// one assistant message of a response, as upstream yields one per content block; the blocks of one
// response share its API message id, which upstream's normalization merges them by
const reply = (uuid, block, { id = `msg_${uuid}`, ...extra } = {}) => ({ type: "assistant", uuid, perTurnEffort: "high", ...extra, message: { id, role: "assistant", content: [block] } });
const toolResult = (id, content, isError = false) => ({ type: "user", uuid: `r-${id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });

suite("the query loop's router wiring", () => {
  test("a step's tool calls start a decision once, with the full set of calls", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user("Where is the config loaded?");
    await answer(h, "high");
    c.request();
    const asked = h.decisions().length;
    // the response as upstream yields it, one assistant message per content block: its thinking,
    // its text and two tool calls, which started one by one as they streamed
    const read = { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/repo/src/config.js" } };
    const grep = { type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "loadConfig" } };
    const replies = [
      reply("a-think", { type: "thinking", thinking: "Find where the config loads." }, { id: "msg_where", thinkingDurationMs: 2400 }),
      reply("a-text", { type: "text", text: "I'll read the config and find its callers." }, { id: "msg_where" }),
      reply("a-read", read, { id: "msg_where" }),
      reply("a-grep", grep, { id: "msg_where" }),
    ];
    let digest = null;
    const step = await loopStep(up, {
      replies,
      uses: [read, grep],
      results: [toolResult("toolu_read", "export function loadConfig() {}"), toolResult("toolu_grep", "src/app.js:3:  loadConfig();")],
      between: async () => {
        // one decision, started once the response has streamed, while the tools run
        expect(h.decisions()).toHaveLength(asked + 1);
        digest = h.decisions().at(-1).args.userPrompt;
        await answer(h, "low");
      },
    });
    expect(h.decisions()).toHaveLength(asked + 1);
    // its digest has the response's text and both calls
    const calls = digest.slice(digest.indexOf("Tool calls:"), digest.indexOf("## Results"));
    expect(digest).toContain("I'll read the config and find its callers.");
    expect(calls.match(/^- /gm)).toHaveLength(2);
    expect(calls).toContain("/repo/src/config.js");
    expect(calls).toContain("loadConfig");
    expect(step.yielded.map((m) => m.message.content)).toEqual([LINE("low")]);
    c.messages.push(...replies, ...step.toolResults);
    c.request();
    // the next step's decision reads this step's results, joined to its calls
    await c.tools(null);
    const next = h.decisions().at(-1).args.userPrompt;
    expect(next.slice(next.indexOf("## Results"))).toContain("src/app.js:3:  loadConfig();");
    up.router.endTurn({});
    // the step's record: both tools, the response's first uuid and all its thinking time
    expect(h.steps()[0]).toMatchObject({ step: 0, tools: ["Read", "Grep"], messageUuid: "a-think", thinkingMs: 2400, outcome: "ok", line: false });
    expect(h.steps()[1]).toMatchObject({ step: 1, level: "low", line: true, switched: true });
  });

  test("the effort line joins the tool-result turn only on a change in mode on", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "high");
    c.request();
    // a change: one meta message with the exact line, on the loop's clock and uuids, added last
    // to the step's results and yielded, so the transcript stores it
    expect(await c.tools("low")).toBe(LINE("low"));
    const [line] = c.step.yielded;
    expect(line).toMatchObject({ type: "user", isMeta: true, turnCompanion: true, uuid: "line-uuid", timestamp: DEPS.now(), message: { role: "user", content: LINE("low") } });
    expect(c.step.toolResults).toHaveLength(2);
    expect(c.step.toolResults[1]).toBe(line);
    // and one display-only row for the transcript, never in the step's results
    expect(c.step.rows.map((m) => m.content.split(" \u00b7 ")[0])).toEqual(["router \u2192 low"]);
    c.request();
    // the same level again: nothing is added
    expect(await c.tools("low")).toBeNull();
    expect(c.step.yielded).toEqual([]);
    expect(c.step.rows).toEqual([]);
    expect(c.step.toolResults).toHaveLength(1);
    c.request();
    up.router.endTurn({});
    expect(lines(c).map((b) => b.text)).toEqual([LINE("low")]);

    // shadow decides the same and adds nothing; off neither decides nor adds anything
    for (const mode of ["shadow", "off"]) {
      const g = harness(up, { routerMode: mode });
      const d = conversation(up, g);
      d.user();
      if (mode === "shadow") await answer(g, "high");
      d.request();
      expect(await d.tools("low")).toBeNull();
      expect(d.step.yielded).toEqual([]);
      expect(d.step.toolResults).toHaveLength(1);
      d.request();
      up.router.endTurn({});
      expect(lines(d)).toEqual([]);
      expect(g.decisions()).toHaveLength(mode === "shadow" ? 2 : 0);
    }
  });

  test("the line and the marker agree", async () => {
    saveEnv();
    const up = await upstream();
    // on a model with mid-conversation system messages the line keeps its own block whether or not
    // upstream folds reminders into tool results
    for (const reminderFold of [false, true]) {
      const h = harness(up);
      const c = conversation(up, h, { reminderFold });
      c.user();
      await answer(h, "high");
      expect(c.request().markers).toEqual(["high"]);
      const line = await c.tools("low");
      expect(line).toBe(LINE("low"));
      const r = c.request();
      // [user, assistant tool_use, user tool_result + the line] as upstream's normalization merges
      // them: the tool-result turn and the line are one user message, which takes the request's
      // marker, the committed level, right after it; upstream copies it top-level
      const sent = r.sentMessages;
      const turn = sent.at(-2);
      expect([reminderFold, turn.type]).toEqual([reminderFold, "user"]);
      expect(turn.message.content.map((b) => b.type)).toEqual(["tool_result", "text"]);
      expect(turn.message.content.at(-1).text).toBe(line);
      expect(sent.at(-1)).toMatchObject({ type: "api_system", outputConfig: { effort: "low" } });
      expect([r.perTurn, r.markers.at(-1), r.topLevel]).toEqual(["low", "low", "low"]);
      expect(line).toBe(LINE(r.markers.at(-1)));
      // control: without the line, upstream places no new marker after a tool-result-only turn, so
      // a marker the API would ignore never goes out (an upstream that drops the rule fails here)
      const without = up.convert(c.messages.filter((m) => !m.isMeta), [], OPUS, { reminderFold });
      const placed = up.attach(without, { effort: "low" });
      expect(placed.at(-1).type).toBe("user");
      expect(placed.filter((m) => m.type === "api_system").map((m) => m.outputConfig.effort)).toEqual(["high"]);

      // a decision that lands after the line point waits for the next step's line: the request in
      // between keeps the committed level, its marker and the log agree on it
      expect(await c.tools("medium", { kind: "debug" }, { late: true })).toBeNull();
      const held = c.request();
      expect([held.perTurn, held.markers, held.topLevel]).toEqual(["low", ["high", "low"], "low"]);
      expect(await c.tools(null)).toBe(LINE("medium"));
      const moved = c.request();
      expect([moved.perTurn, moved.markers, moved.topLevel]).toEqual(["medium", ["high", "low", "medium"], "medium"]);
      expect(moved.sentMessages.at(-2).message.content.at(-1).text).toBe(LINE("medium"));
      up.router.endTurn({});
      // every step's logged level is the marker it went out with, and a line stands where it moved
      expect(h.steps().map((s) => [s.level, s.line])).toEqual([["high", false], ["low", true], ["low", false], ["medium", true]]);
      // the late decision is recorded on the step it was for, as not ready in time
      expect(h.steps()[1].decision).toMatchObject({ at: "step", level: "low", ready: true });
      expect(h.steps()[2].decision).toMatchObject({ at: "step", level: "medium", ready: false });
    }
  });

  test("without mid-conversation system messages the router stands down", async () => {
    saveEnv();
    const up = await upstream();
    const capabilities = process.env.CLAUDE_CODE_MODEL_CAPABILITIES;
    process.env.CLAUDE_CODE_MODEL_CAPABILITIES = `${OPUS}=-mid_conv_system`;
    up.pruneModel((key) => key === OPUS);
    try {
      // upstream folds the line into the tool result there, and places no marker after it: a
      // line would claim a level the API never ran at
      const user = { type: "user", uuid: "u-f", message: { role: "user", content: "Fix it." } };
      const use = { type: "tool_use", id: "toolu_f", name: "Read", input: { file_path: "/repo/a.js" } };
      const folded = up.convert([user, reply("a-f", use), toolResult("toolu_f", "ok"), up.createUserMessage({ content: LINE("low"), isMeta: true, turnCompanion: true })], [], OPUS, { reminderFold: true });
      expect(folded.at(-1).message.content.map((b) => b.type)).toEqual(["tool_result"]);
      expect(JSON.stringify(folded.at(-1).message.content[0].content)).toContain("Effort: low.");
      expect(up.attach(folded, { effort: "low" }).filter((m) => m.type === "api_system").map((m) => m.outputConfig.effort)).toEqual(["high"]);

      // so the router stands down: no decision applied, no line, the markers stay the user's
      const h = harness(up);
      const c = conversation(up, h, { reminderFold: true });
      c.user();
      await answer(h, "low");
      const r = c.request();
      expect([r.perTurn, r.markers, r.topLevel]).toEqual(["high", ["high"], "high"]);
      expect(await c.tools("low")).toBeNull();
      expect(c.request()).toMatchObject({ markers: ["high"], topLevel: "high" });
      up.router.endTurn({});
      expect(lines(c)).toEqual([]);
      expect(h.steps().map((s) => [s.why, s.standDown, s.level, s.line])).toEqual([
        ["stood-down", "no-per-message", "high", false],
        ["stood-down", "no-per-message", "high", false],
      ]);
      expect(up.router.routerLevel()).toBeNull();
    } finally {
      if (capabilities === undefined) delete process.env.CLAUDE_CODE_MODEL_CAPABILITIES;
      else process.env.CLAUDE_CODE_MODEL_CAPABILITIES = capabilities;
      up.pruneModel((key) => key === OPUS);
    }
  });

  test("a line upstream drops anyway re-syncs the router to the level that ran", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "high");
    c.request();
    expect(await c.tools("low")).toBe(LINE("low"));
    // the normalizer folds the line this once, as upstream's tool-result repair does, so the
    // request asked for low goes out with no new marker, at high
    const folded = c.request({ reminderFold: true, normalizeAs: { model: OPUS, capabilities: { acceptsMidConversationSystemMessages: false } } });
    expect([folded.perTurn, folded.markers, folded.topLevel]).toEqual(["low", ["high"], "high"]);
    expect(up.router.routerLevel()).toBeNull();
    // the router runs on at high, and the next line point tries again; that one takes
    expect(await c.tools(null)).toBe(LINE("low"));
    const moved = c.request();
    expect([moved.perTurn, moved.markers.at(-1), moved.topLevel]).toEqual(["low", "low", "low"]);
    up.router.endTurn({});
    expect(h.steps().map((s) => [s.level, s.line, s.switched])).toEqual([["high", false, false], ["high", false, false], ["low", true, true]]);
    expect(h.records.find((r) => r.type === "turn")).toMatchObject({ switches: 1 });
  });

  test("a denied call is no failed check, and an aborted step reports no results", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "high");
    c.request();
    // a command a permission rule denied: upstream marks its result's message toolDenialKind
    const bash = { type: "tool_use", id: "toolu_deny", name: "Bash", input: { command: "rm -rf build" } };
    const denied = { ...toolResult("toolu_deny", "Permission to use Bash has been denied.", true), toolDenialKind: "permission-rule" };
    let step = await loopStep(up, { replies: [reply("a-deny", bash)], uses: [bash], results: [denied] });
    c.messages.push(reply("a-deny", bash), ...step.toolResults);
    c.request();
    // a command the user interrupted: the turn is aborted, so the step reports no results
    const test = { type: "tool_use", id: "toolu_int", name: "Bash", input: { command: "npm test" } };
    const interrupted = { ...toolResult("toolu_int", "Interrupted by user", true), toolDenialKind: "interrupted" };
    step = await loopStep(up, { replies: [reply("a-int", test)], uses: [test], results: [interrupted], aborted: true });
    up.router.endTurn({ interrupted: true });
    expect(h.steps().map((s) => [s.tools, s.outcome])).toEqual([[["Bash"], "error"], [["Bash"], null]]);
    expect(h.records.find((r) => r.type === "turn")).toMatchObject({ failedChecks: 0, interrupted: true });
  });

  test("no line and no decision for subagent loops", async () => {
    saveEnv();
    const up = await upstream();
    // upstream's own main-thread test: a main query source and no agent id
    expect(isMainThread(up, { querySource: "repl_main_thread" })).toBe(true);
    expect(isMainThread(up, { querySource: "agent:custom", agentId: "agent-1" })).toBe(false);
    expect(isMainThread(up, { querySource: "repl_main_thread", agentId: "fork-1" })).toBe(false);
    expect(isMainThread(up, { querySource: "side_question" })).toBe(false);

    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "high");
    c.request();
    // a subagent's step runs while the main step's decision is out: it starts none, records
    // nothing and adds no line, and the main step's line still comes at its own line point
    const use = { type: "tool_use", id: "toolu_main", name: "Read", input: { file_path: "/repo/a.js" } };
    const sub = { type: "tool_use", id: "toolu_sub", name: "Bash", input: { command: "npm test" } };
    let subagent = null;
    const step = await loopStep(up, {
      replies: [reply("a-main", use)],
      uses: [use],
      results: [toolResult("toolu_main", "ok")],
      between: async () => {
        await answer(h, "low");
        const before = h.decisions().length;
        subagent = await loopStep(up, { main: isMainThread(up, { querySource: "agent:custom", agentId: "agent-1" }), replies: [reply("a-sub", sub)], uses: [sub], results: [toolResult("toolu_sub", "Exit code 1", true)] });
        expect(h.decisions()).toHaveLength(before);
      },
    });
    expect(subagent.yielded).toEqual([]);
    expect(subagent.toolResults).toHaveLength(1);
    expect(step.yielded.map((m) => m.message.content)).toEqual([LINE("low")]);
    c.messages.push(reply("a-main", use), ...step.toolResults);
    c.request();
    up.router.endTurn({});
    expect(h.steps().map((s) => [s.tools, s.outcome, s.line])).toEqual([[["Read"], "ok", false], [[], null, true]]);
  });

  test("usage recorded per main request, not for the router's own queries", async () => {
    saveEnv();
    const up = await upstream();
    const h = harness(up);
    const c = conversation(up, h);
    c.user();
    await answer(h, "high");
    // the main request is out; the router's own queries (decision, signal, audit) and a
    // subagent's request finish first, then the main request's response
    c.request({}, { usage: false });
    for (const querySource of ["meow_router", "meow_router_signal", "meow_router_audit"]) {
      reportUsage(up, { querySource, usage: { input_tokens: 900, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, costUSD: 0.0004, requestId: `req_${querySource}` });
    }
    reportUsage(up, { querySource: "agent:custom", agentContext: { agentType: "subagent", agentId: "agent-1" }, costUSD: 0.2, requestId: "req_agent" });
    reportUsage(up, {
      usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 52000, cache_creation_input_tokens: 800 },
      costUSD: 0.042,
      requestId: "req_main_0",
      durationMs: 5400,
      ttftMs: 900,
    });
    await c.tools("high");
    c.request({}, { usage: false });
    reportUsage(up, { costUSD: 0.013, requestId: "req_main_1", durationMs: 2100, ttftMs: 450 });
    up.router.endTurn({});
    expect(h.steps().map((s) => s.requestId)).toEqual(["req_main_0", "req_main_1"]);
    expect(h.steps()[0]).toMatchObject({ usage: { input: 1200, output: 340, cacheRead: 52000, cacheWrite: 800 }, costUsd: 0.042, ms: 5400, ttftMs: 900 });
    expect(h.steps()[1]).toMatchObject({ usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0 }, costUsd: 0.013, ms: 2100, ttftMs: 450 });
    const turn = h.records.find((r) => r.type === "turn");
    expect(turn.steps).toBe(2);
    expect(turn.mainCostUsd).toBeCloseTo(0.055, 10);
  });
});
