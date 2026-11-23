// What a main-session request sends with the effort router: the request builder's own effort code
// from a built tree (patch 54's slice: upstream's resolution with patches 54 and 74 in it), the
// router's runtime from that tree (meow-router-session.js, configured with a stand-in side query,
// clock and log), then upstream's marker placement (attachOutputConfig) and its top-level effort
// (the last marker's level, sent by applyEffortParam). Upstream's functions run as the tree has
// them; only the leaves that read the session's config (the model's default effort, the settings'
// effort caps) are stood in for.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where there is no
// tree at all; a tree without the router fails.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { link } from "./upstream-link.js";
import { effortSlice, runEffortSlice } from "../customize/patches/54-fork-effort.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;

const OPUS = "claude-opus-5-5"; // takes per-message effort
const OLD = "claude-opus-4-6"; // takes effort, not per-message
const START = Date.parse("2026-11-23T10:00:00.000Z");
const SESSION = "5e551011-0000-4000-8000-0000000000bb";

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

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
  const own = await import(path.join(SRC, "meow-turn-effort.js"));
  // the top-level effort: `let top = wrap(() => lastMarkerOr(messages, resolved, l => normalizeEffortForModel(l, model)))`
  const top = new RegExp(`let \\w+ = [\\w$]+\\(\\(\\) => ([\\w$]+)\\(\\w+, ${n.resolvedEffort}, `).exec(text.slice(text.indexOf("// meowcode: an agent's own turn effort")));
  loaded = {
    slice,
    n,
    pe,
    eng,
    router,
    own,
    lastMarkerOr: eng.get(top[1]),
    attach: eng.get("attachOutputConfig"),
    applyEffortParam: eng.get("applyEffortParam"),
    BETA: eng.get(n.beta),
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

// A main-session conversation, one request at a time: what the builder resolves, the markers the
// conversation gets, the top-level effort it sends, then the response's usage, so the runtime
// counts the next request as the next step.
function conversation(up, h, defaults = {}) {
  const c = { messages: [], sent: [], seq: 0 };
  c.user = (text = "Fix the failing date test.") => {
    const m = { type: "user", uuid: `u${++c.seq}`, message: { role: "user", content: text } };
    c.messages.push(m);
    up.router.onUserTurn({ messages: [m], human: true, baseline: defaults.baseline ?? "high", model: defaults.model ?? OPUS });
  };
  c.request = (over = {}) => {
    const r = sendRequest(up, { ...defaults, ...over, messages: c.messages });
    r.meowRouter?.ran(r.markers.at(-1) ?? r.topLevel);
    up.router.recordUsage({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }, costUsd: 0.01, requestId: `req_${++c.seq}` });
    c.sent.push({ markers: r.markers, topLevel: r.topLevel });
    c.last = r;
    return r;
  };
  // the step's tool call and its result; the decision the call starts (where the router asks one)
  // is answered with `level` while the tools run; the effort line, when the runtime gives one,
  // joins the tool-result turn as the query loop will add it (Task 10)
  c.tools = async (level, opts) => {
    const id = `toolu_${++c.seq}`;
    const asst = { type: "assistant", uuid: `a${c.seq}`, perTurnEffort: c.last.perTurn, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: "/repo/a.js" } }] } };
    c.messages.push(asst);
    const asked = h.decisions().length;
    up.router.onToolCallsDispatched({ assistantText: "", toolUses: asst.message.content, messageUuid: asst.uuid, thinkingMs: 0 });
    if (h.decisions().length > asked) await answer(h, level, opts);
    up.router.onToolResults({ results: [{ tool_use_id: id, name: "Read", content: "ok", is_error: false }] });
    const line = up.router.stepLine();
    const content = [{ type: "tool_result", tool_use_id: id, content: "ok" }];
    if (line) content.push({ type: "text", text: line });
    c.messages.push({ type: "user", uuid: `r${c.seq}`, message: { role: "user", content } });
    return line;
  };
  return c;
}

// one request through the builder's effort code and upstream's marker and top-level effort code
// (`options` replaces any of the request's options, as a side query's own would)
function sendRequest(up, { model = OPUS, effortValue = "high", turnEffort, hookEffortValue, agentId, querySource, perMessageBeta = true, messages, credentials = { accessToken: "tok" }, thinking = { type: "adaptive" }, options: extra = {} } = {}) {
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
    [n.betas]: perMessageBeta ? [BETA] : [], [n.wrap]: (f) => f(),
    // the builder's own bookkeeping the slice passes on: the context window size check
    getContextWindowLimit: () => undefined,
  };
  const scope = new Proxy(vars, {
    has: (t, k) => typeof k === "string" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : eng.get(k)),
    set: (t, k, v) => ((t[k] = v), true),
  });
  const r = runEffortSlice(slice, scope, ["meowRouter"]);
  const convo = messages ?? [{ type: "user", message: { role: "user", content: "Fix the bug." } }];
  // upstream's normalization attaches markers only where the beta is on and the model takes them
  const marks = vars[n.betas].includes(BETA) && eng.get("supportsPerTurnEffort")({ model, canonical: eng.get("resolveModelIdentity")(model) });
  const sentMessages = marks && r.perTurn !== undefined ? up.attach(convo, { effort: r.perTurn }) : convo;
  const sent = up.lastMarkerOr(sentMessages, r.resolved, (l) => pe.get("normalizeEffortForModel")(l, model));
  const outputConfig = {};
  up.applyEffortParam(sent, outputConfig, {}, [], model);
  const markers = sentMessages.filter((m) => m.type === "api_system" && m.outputConfig?.effort).map((m) => m.outputConfig.effort);
  return { ...r, markers, topLevel: outputConfig.effort, sentMessages };
}

const lines = (c) => c.messages.flatMap((m) => (Array.isArray(m.message.content) ? m.message.content : [])).filter((b) => b.type === "text" && /Effort:/.test(b.text));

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
