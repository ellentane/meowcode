// What a routed main-session request sends: the request builder's own effort code from a built
// tree (patch 54's slice: upstream's resolution with patches 54 and 62 in it), then upstream's
// marker placement (attachOutputConfig) and its top-level effort (the last marker's level, sent
// by applyEffortParam). Upstream's functions run as the tree has them; only the leaves that read
// the session's config (the model's default effort, the settings' effort caps) are stood in for.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { link } from "./upstream-link.js";
import { effortSlice, runEffortSlice } from "../customize/patches/54-fork-effort.js";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-route.js`) && fs.existsSync(`${SRC}/meowcode-engine.js`) && fs.readFileSync(`${SRC}/meowcode-engine.js`, "utf8").includes("// meowcode: an agent's own turn effort");
const suite = present ? describe : describe.skip;

const OPUS = "claude-opus-5-5"; // takes per-message effort
const OLD = "claude-opus-4-6"; // takes effort, not per-message

async function setup() {
  const text = fs.readFileSync(`${SRC}/meowcode-engine.js`, "utf8");
  const slice = effortSlice(text);
  const n = slice.names;
  // the config-backed leaves: the user's default is high, and no settings cap a model's effort
  const pe = await link(SRC, "agent/models/permission-effort-config.js", { getDefaultEffort: () => "high", getConfiguredMaxEffortLevel: () => null, getMaxEffortLevel: () => null });
  const eng = await link(SRC, "meowcode-engine.js", { resolveEffortLevel: pe.get("resolveEffortLevel"), normalizeEffortForModel: pe.get("normalizeEffortForModel") });
  const route = await import(`${SRC}/meow-route.js`);
  const own = await import(`${SRC}/meow-turn-effort.js`);
  // the top-level effort: `let top = wrap(() => lastMarkerOr(messages, resolved, l => normalizeEffortForModel(l, model)))`
  const top = new RegExp(`let \\w+ = [\\w$]+\\(\\(\\) => ([\\w$]+)\\(\\w+, ${n.resolvedEffort}, `).exec(text.slice(text.indexOf("// meowcode: an agent's own turn effort")));
  const lastMarkerOr = eng.get(top[1]);
  const attach = eng.get("attachOutputConfig");
  const applyEffortParam = eng.get("applyEffortParam");
  const BETA = eng.get(n.beta);

  // one main-session (or agent) request: what the builder resolves, the markers the conversation
  // gets, and the top-level effort it sends
  function request({ model = OPUS, effortValue = "high", agentId, perMessageBeta = true } = {}) {
    const main = agentId === undefined;
    const options = { model, effortValue, agentId, querySource: main ? "repl_main_thread" : "agent:fork", agentContext: main ? { agentType: "main" } : { agentType: "subagent", agentId } };
    const vars = { [n.options]: options, [n.model]: model, resolvedModel: model, [n.bodyModel]: model, [n.thinking]: { type: "adaptive" }, [n.betas]: perMessageBeta ? [BETA] : [], [n.wrap]: (f) => f(),
      // the builder's own bookkeeping the slice passes on: the context window size check
      getContextWindowLimit: () => undefined };
    const scope = new Proxy(vars, {
      has: (t, k) => typeof k === "string" && (k in t || !(k in globalThis)),
      get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : eng.get(k)),
      set: (t, k, v) => ((t[k] = v), true),
    });
    const r = runEffortSlice(slice, scope, ["meowRoute"]);
    // the conversation so far: the user's turn at the user's level, then a tool round trip
    const user = { type: "user", message: { role: "user", content: "Fix the bug." } };
    const asst = { type: "assistant", perTurnEffort: "high", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Route", input: {} }] } };
    const result = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "<system-reminder>Route</system-reminder>" }] } };
    // upstream's normalization attaches markers only where the beta is on and the model takes them
    const marks = vars[n.betas].includes(BETA) && eng.get("supportsPerTurnEffort")({ model, canonical: eng.get("resolveModelIdentity")(model) });
    const messages = marks && r.perTurn !== undefined ? attach([user, asst, result], { effort: r.perTurn }) : [user, asst, result];
    const sent = lastMarkerOr(messages, r.resolved, (l) => pe.get("normalizeEffortForModel")(l, model));
    const outputConfig = {};
    applyEffortParam(sent, outputConfig, {}, [], model);
    const markers = messages.filter((m) => m.type === "api_system" && m.outputConfig?.effort).map((m) => m.outputConfig.effort);
    // patch 62, once the body is built: the level the request went out at, its last marker's, else its top-level effort
    r.meowRoute?.ran(markers.at(-1) ?? outputConfig.effort);
    return { ...r, markers, topLevel: outputConfig.effort };
  }
  return { request, route, own };
}

suite("a routed request on the wire", () => {
  test("main session at high, routed to low, on a model with per-message effort: the last marker and the top-level effort are both low", async () => {
    const { request, route } = await setup();
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    route.routeEvent({ type: "user_turn" });
    try {
      request();
      await route.RouteTool.create({}).call({ effort: "low", reason: "a lookup" });
      expect(route.routedEffort()).toBeNull(); // not shown before a request has run at it
      const r = request();
      expect(r.markers.at(-1)).toBe("low");
      // upstream copies the last marker's level top-level (since 2.1.312): the user's level is not what is sent
      expect(r.topLevel).toBe("low");
      expect(r.resolved).toBe("high");
      expect(route.routedEffort()).toBe("low");
    } finally {
      route.routeEvent({ type: "user_turn" });
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
  test("a route in force when the session moves to a model without per-message effort: it ends, and the top-level effort stays the user's", async () => {
    const { request, route } = await setup();
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    route.routeEvent({ type: "user_turn" });
    try {
      request();
      await route.RouteTool.create({}).call({ effort: "low", reason: "a lookup" });
      expect(request().topLevel).toBe("low");
      const moved = request({ model: OLD });
      expect([moved.markers, moved.topLevel, moved.resolved]).toEqual([[], "high", "high"]);
      expect(route.routedEffort()).toBeNull();
      await expect(route.RouteTool.create({}).call({ effort: "low", reason: "a lookup" })).rejects.toThrow(route.NO_PER_MESSAGE);
      // the same once the API turned the per-message beta down on a model that takes it
      const back = request();
      expect(back.topLevel).toBe("high");
      await route.RouteTool.create({}).call({ effort: "low", reason: "a lookup" });
      const rejected = request({ perMessageBeta: false });
      expect([rejected.markers, rejected.topLevel]).toEqual([[], "high"]);
    } finally {
      route.routeEvent({ type: "user_turn" });
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
  test("nothing routed: the marker and the top-level effort are the user's", async () => {
    const { request, route } = await setup();
    route.routeEvent({ type: "user_turn" });
    const r = request();
    expect(r.markers.at(-1)).toBe("high");
    expect(r.topLevel).toBe("high");
  });
  test("a fork at its own effort: marker and top-level carry it where the model takes per-message effort, top-level only where it doesn't", async () => {
    const { request, own } = await setup();
    own.setOwnTurnEffort("fork-1", "medium");
    try {
      const marked = request({ agentId: "fork-1" });
      expect([marked.markers.at(-1), marked.topLevel, marked.resolved]).toEqual(["medium", "medium", "high"]);
      const plain = request({ agentId: "fork-1", model: OLD });
      expect([plain.markers, plain.topLevel, plain.resolved]).toEqual([[], "medium", "medium"]);
    } finally {
      own.setOwnTurnEffort("fork-1", undefined);
    }
  });
});
