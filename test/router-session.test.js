// The effort router's runtime (meow-router-session.js), driven the way the request builder, the
// query loop and the turn controller will drive it, with stand-ins for the side query, the
// settings, the session id, the clock, the timers and the log.
// Registry ids (GPT, the fake provider) are read through the registry, so the temp-config helper
// comes first.
import "./support/openai-env.js";
import { cleanProviders } from "./support/openai-env.js";
import { configDir, seedGoogle } from "./support/gemini-env.js";
import { _resetRegistry } from "../customize/added/src/meow-models.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EFFORT_LINE,
  beforeRequest,
  configureRouter,
  endTurn,
  levelForRequest,
  onReset,
  onToolCallsDispatched,
  onToolResults,
  onUserTurn,
  recordUsage,
  routerLevel,
  runAudits,
  stepLine,
  subscribeRouterLevel,
  takeRouterChanges,
} from "../customize/added/src/meow-router-session.js";
import { stepRecord, turnRecord } from "../customize/added/src/meow-router-log.js";
import { transcriptSteps } from "../customize/added/src/meow-router-quality.js";
import { THRESHOLDS } from "../customize/added/src/meow-router.js";
import * as digestModule from "../customize/added/src/meow-router-digest.js";

const START = Date.parse("2026-11-23T10:00:00.000Z");
const iso = (t) => new Date(t).toISOString();
const SESSION = "5e551011-0000-4000-8000-0000000000aa";
const MODEL = "claude-opus-5-5";
const FIXTURE = path.join(import.meta.dir, "fixtures", "router", "transcript.jsonl");
const FIXTURE_SESSION = "5e551011-0000-4000-8000-000000000001";

// lets every pending promise callback run
const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

// A router configured with stand-ins. `h.calls` holds every side query, each with resolve and
// reject; `h.records` every record written; `h.history` other sessions' records in the log.
function harness({ settings = {}, history = [] } = {}) {
  const h = {
    t: START,
    timers: new Map(),
    seq: 0,
    calls: [],
    records: [],
    history: [...history],
    reads: 0,
    session: SESSION,
    env: undefined,
    rand: 0.99,
    msg: 0,
    settings: {
      routerMode: "on",
      routerModel: "haiku-medium",
      routerTiming: "step",
      routerRows: true,
      routerBudget: 20,
      routerAuditBudget: 5,
      routerAuditModel: "opus-medium",
      maxEffort: null,
      ...settings,
    },
  };
  // runs the timers that fall due, in time order, moving the clock as it goes
  h.advance = (ms) => {
    const end = h.t + ms;
    for (;;) {
      let next = null;
      for (const [id, x] of h.timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
      if (!next) break;
      h.timers.delete(next[0]);
      h.t = next[1].at;
      next[1].fn();
    }
    h.t = end;
  };
  const byType = (type) => () => h.records.filter((r) => r.type === type);
  const bySource = (source) => () => h.calls.filter((c) => c.args.querySource === source);
  h.steps = byType("step");
  h.turns = byType("turn");
  h.sessions = byType("session");
  h.signalRecords = byType("signal");
  h.auditRecords = byType("audit");
  h.decisions = bySource("meow_router");
  h.signals = bySource("meow_router_signal");
  h.audits = bySource("meow_router_audit");
  configureRouter({
    query: (args) => new Promise((resolve, reject) => h.calls.push({ args, resolve, reject })),
    settings: () => h.settings,
    sessionId: () => h.session,
    now: () => h.t,
    random: () => h.rand,
    timers: {
      setTimeout: (fn, ms) => {
        const id = ++h.seq;
        h.timers.set(id, { at: h.t + Math.max(0, ms ?? 0), fn });
        return { id, unref() {} };
      },
      clearTimeout: (handle) => h.timers.delete(handle?.id),
    },
    log: (r) => {
      h.records.push(r);
      return true;
    },
    envEffort: () => h.env,
    priceOutput: (model, tokens) => tokens * 0.00002,
    readLog: () => {
      h.reads += 1;
      return [...h.history, ...h.records];
    },
  });
  return h;
}

function userTurn(h, { uuid = `u${++h.msg}`, text = "Fix the failing date test", human = true, baseline = "high", model = MODEL } = {}) {
  const messages = [{ type: "user", uuid, message: { role: "user", content: text } }];
  onUserTurn({ messages, human, baseline, model });
  return uuid;
}

function request(h, over = {}) {
  return levelForRequest({
    model: MODEL,
    baseline: "high",
    perMessage: true,
    levelFor: (l) => l,
    ceiling: "max",
    turnEffort: undefined,
    hookEffort: undefined,
    querySource: "repl_main_thread",
    credentials: { token: "t" },
    ...over,
  });
}

// one main request through its response: the level it asks for, ran(), and its usage
function send(h, over = {}, { requestId = `req_${++h.msg}`, output = 200 } = {}) {
  const r = request(h, over);
  r.ran(r.effort ?? ("baseline" in over ? over.baseline : "high"));
  recordUsage({
    usage: { input_tokens: 1000, output_tokens: output, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 },
    costUsd: 0.05,
    requestId,
    ms: 4000,
    ttftMs: 900,
  });
  return r;
}

function dispatch(h, tools = [{ name: "Read", input: { file_path: "/repo/a.js" } }], messageUuid = `msg_${++h.msg}`) {
  const toolUses = tools.map((t, i) => ({ type: "tool_use", id: `tu_${h.msg}_${i}`, ...t }));
  onToolCallsDispatched({ assistantText: "Let me look.", toolUses, messageUuid, thinkingMs: 1500 });
  return toolUses;
}

function results(toolUses, outs = []) {
  onToolResults({
    results: toolUses.map((u, i) => ({
      tool_use_id: u.id,
      name: u.name,
      content: outs[i]?.content ?? "ok",
      is_error: outs[i]?.is_error ?? false,
    })),
  });
}

const reply = (level, { confidence = 0.9, kind = "read", reason = "reading files for context", costUsd = 0.0004 } = {}) => ({
  text: JSON.stringify({ level, confidence, kind, reason }),
  usage: { input_tokens: 900, output_tokens: 40, cache_read_input_tokens: 2400 },
  costUsd,
  model: "claude-haiku-5-5",
  isError: false,
});

async function answer(call, value) {
  call.resolve(value);
  await flush();
}

let saved;
let dir;
beforeEach(() => {
  saved = { config: process.env.CLAUDE_CONFIG_DIR, home: process.env.HOME };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-session-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.HOME = dir;
});
afterEach(() => {
  // aborts whatever a test left in flight, so no router call outlives it
  configureRouter({ log: () => true, readLog: () => [] });
  for (const [k, v] of [["CLAUDE_CONFIG_DIR", saved.config], ["HOME", saved.home]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("deciding and applying", () => {
  test("shadow never waits or changes a request", async () => {
    const h = harness({ settings: { routerMode: "shadow" } });
    userTurn(h);
    expect(h.decisions()).toHaveLength(1);
    let waiting = true;
    beforeRequest().then(() => (waiting = false));
    await flush();
    expect(waiting).toBe(false);
    expect(h.timers.size).toBe(0);

    await answer(h.decisions()[0], reply("low"));
    expect(send(h).effort).toBeUndefined();
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBeUndefined();
    tu = dispatch(h);
    await answer(h.decisions()[2], reply("xhigh", { kind: "debug", reason: "debugging a failing test" }));
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBeUndefined();
    endTurn({ interrupted: false, lastReply: "Done." });

    const steps = h.steps();
    expect(steps.map((s) => s.level)).toEqual(["high", "high", "high"]);
    expect(steps.map((s) => s.wouldHave)).toEqual(["low", "low", "xhigh"]);
    expect(steps.map((s) => s.switched)).toEqual([true, false, true]);
    expect(steps.every((s) => s.why === "user" && s.line === false && s.mode === "shadow")).toBe(true);
    expect(h.turns()[0]).toMatchObject({ levels: { high: 3 }, wouldHave: { low: 2, xhigh: 1 }, down: false, up: false });
    expect(takeRouterChanges()).toEqual([]);
    expect(routerLevel()).toBeNull();
  });

  test("turn start waits up to 1500 ms then runs at the user's level", async () => {
    const h = harness();
    userTurn(h);
    let done = false;
    beforeRequest().then(() => (done = true));
    h.advance(THRESHOLDS.turnStartWaitMs - 1);
    await flush();
    expect(done).toBe(false);
    h.advance(1);
    await flush();
    expect(done).toBe(true);
    expect(send(h).effort).toBeUndefined();
    // it comes back after the request went out: recorded as late, never applied to it
    await answer(h.decisions()[0], reply("low"));
    endTurn({});
    expect(h.steps()[0]).toMatchObject({ level: "high", switched: false, decision: { at: "turn", level: "low", ready: false } });

    // a decision inside the budget ends the wait as it lands and sets the first request's level
    userTurn(h);
    done = false;
    beforeRequest().then(() => (done = true));
    h.advance(400);
    await answer(h.decisions()[1], reply("low"));
    expect(done).toBe(true);
    expect(send(h).effort).toBe("low");
    endTurn({});
    expect(h.steps()[1]).toMatchObject({
      level: "low",
      why: "router",
      switched: true,
      line: false,
      decision: { at: "turn", level: "low", ready: true, latencyMs: 400 },
    });

    // an older call aborted as the next turn starts doesn't end that turn's wait
    userTurn(h);
    await answer(h.decisions()[2], reply("high"));
    send(h);
    dispatch(h);
    userTurn(h);
    done = false;
    beforeRequest().then(() => (done = true));
    await flush();
    expect(h.decisions()[3].args.signal.aborted).toBe(true);
    expect(done).toBe(false);
    h.advance(THRESHOLDS.turnStartWaitMs);
    await flush();
    expect(done).toBe(true);
  });

  test("mid-loop never waits and applies a ready decision with one effort line", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high", { kind: "edit" }));
    await beforeRequest();
    send(h);
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    expect(stepLine()).toBe("<system-reminder>Effort: low.</system-reminder>");

    let waiting = true;
    beforeRequest().then(() => (waiting = false));
    await flush();
    expect(waiting).toBe(false);
    expect(h.timers.size).toBe(0);
    expect(send(h).effort).toBe("low");
    expect(routerLevel()).toBe("low");
    tu = dispatch(h);
    await answer(h.decisions()[2], reply("low"));
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBe("low");
    endTurn({});

    const steps = h.steps();
    expect(steps.map((s) => s.line)).toEqual([false, true, false]);
    expect(steps.map((s) => s.level)).toEqual(["high", "low", "low"]);
    expect(steps[1]).toMatchObject({ switched: true, why: "router", decision: { at: "step", level: "low", ready: true } });
    expect(takeRouterChanges()).toEqual([{ level: "low", kind: "read", reason: "reading files for context" }]);
    expect(takeRouterChanges()).toEqual([]);
  });

  test("each step records the kind of the decision in force", async () => {
    for (const mode of ["on", "shadow"]) {
      const h = harness({ settings: { routerMode: mode, routerTiming: "points" } });
      userTurn(h);
      await answer(h.decisions()[0], reply("low", { kind: "read" }));
      send(h);
      let tu = dispatch(h);
      // step 1's own decision is unsure: discarded, so read stays in force
      await answer(h.decisions()[1], reply("high", { confidence: 0.5, kind: "debug" }));
      results(tu);
      stepLine();
      send(h);
      // no decision point: step 2 has no decision of its own
      tu = dispatch(h);
      results(tu);
      stepLine();
      send(h);
      // a hook holds the next turn: no kind
      endTurn({});
      userTurn(h);
      send(h, { hookEffort: "medium" });
      endTurn({});
      expect(h.steps().map((s) => [s.decision?.kind ?? null, s.kind])).toEqual([
        ["read", "read"],
        ["debug", "read"],
        [null, "read"],
        [null, null],
      ]);
    }
  });

  test("a decision after the line point waits a step", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    let tu = dispatch(h);
    results(tu);
    expect(stepLine()).toBeNull();
    // lands after the line point: the next request still runs at the committed level
    await answer(h.decisions()[1], reply("low"));
    expect(send(h).effort).toBeUndefined();
    tu = dispatch(h);
    results(tu);
    expect(h.decisions()[1].args.signal.aborted).toBe(false);
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    // the request after the line runs at exactly the level the line names
    expect(send(h).effort).toBe("low");
    endTurn({});

    const steps = h.steps();
    expect(steps[1]).toMatchObject({ level: "high", line: false, switched: false, decision: { at: "step", level: "low", ready: false } });
    expect(steps[2]).toMatchObject({ level: "low", line: true, switched: true });
  });

  test("a line the request didn't carry re-syncs the level and claims no switch", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    // upstream dropped the line's marker (its tool-result repair folds the reminder), so the
    // request asked for low goes out at high: the router re-syncs and takes the line's row back
    let r = request(h);
    expect(r.effort).toBe("low");
    r.ran("high");
    recordUsage({ usage: { input_tokens: 10, output_tokens: 5 }, costUsd: 0.01, requestId: "req_folded", ms: 1000, ttftMs: 200 });
    expect(routerLevel()).toBeNull();
    expect(takeRouterChanges()).toEqual([]);
    // the policy still wants low, so the next line point tries again, and that one takes
    tu = dispatch(h);
    await answer(h.decisions()[2], reply("low"));
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    expect(takeRouterChanges()).toEqual([{ level: "low", kind: null, reason: null }]);
    expect(send(h).effort).toBe("low");
    expect(routerLevel()).toBe("low");
    // a row the display already took is followed by one for the level that ran
    tu = dispatch(h);
    await answer(h.decisions()[3], reply("medium", { kind: "debug", reason: "debugging a failure" }));
    results(tu, [{ content: "Exit code 1", is_error: true }]);
    expect(stepLine()).toBe(EFFORT_LINE("medium"));
    expect(takeRouterChanges()).toEqual([{ level: "medium", kind: "debug", reason: "debugging a failure" }]);
    r = request(h);
    expect(r.effort).toBe("medium");
    r.ran("low");
    expect(takeRouterChanges()).toEqual([{ level: "low", kind: null, reason: null }]);
    expect(routerLevel()).toBe("low");
    // a retry of that step asks for the level that ran, and nothing is re-synced twice
    r = request(h);
    expect(r.effort).toBe("low");
    r.ran("low");
    expect(takeRouterChanges()).toEqual([]);
    recordUsage({ usage: { input_tokens: 10, output_tokens: 5 }, costUsd: 0.01, requestId: "req_folded_2", ms: 1000, ttftMs: 200 });
    endTurn({});

    const steps = h.steps();
    expect(steps.map((st) => [st.level, st.line, st.switched])).toEqual([
      ["high", false, false],
      ["high", false, false],
      ["low", true, true],
      ["low", false, false],
    ]);
    expect(steps[1]).toMatchObject({ why: "router", decision: { level: "low", ready: true } });
    expect(h.turns()[0]).toMatchObject({ switches: 1, levels: { high: 2, low: 2 } });
  });

  test("a denied or cancelled call is no failed check", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    // an edit, then calls that never ran: a command a permission rule denied, an edit the user
    // rejected and a command the user interrupted, each an error carrying upstream's marker
    let tu = dispatch(h, [
      { name: "Edit", input: { file_path: "/repo/a.js" } },
      { name: "Bash", input: { command: "npm test" } },
      { name: "Edit", input: { file_path: "/repo/b.js" } },
      { name: "Bash", input: { command: "npm run build" } },
    ]);
    onToolResults({
      results: [
        { tool_use_id: tu[0].id, name: "Edit", content: "ok", is_error: false },
        { tool_use_id: tu[1].id, name: "Bash", content: "Permission to use Bash has been denied.", is_error: true, toolDenialKind: "permission-rule" },
        { tool_use_id: tu[2].id, name: "Edit", content: "The user doesn't want to proceed with this tool use.", is_error: true, toolDenialKind: "user-rejected" },
        { tool_use_id: tu[3].id, name: "Bash", content: "Interrupted by user", is_error: true, toolDenialKind: "interrupted" },
      ],
    });
    stepLine();
    send(h);
    // the same file edited again: not a redo, since nothing failed in between
    tu = dispatch(h, [{ name: "Edit", input: { file_path: "/repo/a.js" } }]);
    results(tu);
    stepLine();
    send(h);
    // a command that ran and failed is a failed check, and the edit after it a redo
    tu = dispatch(h, [{ name: "Bash", input: { command: "npm test" } }]);
    results(tu, [{ content: "Exit code 1\n1 failing", is_error: true }]);
    stepLine();
    send(h);
    tu = dispatch(h, [{ name: "Edit", input: { file_path: "/repo/a.js" } }]);
    results(tu);
    stepLine();
    send(h);
    endTurn({});
    expect(h.turns()[0]).toMatchObject({ failedChecks: 1, redo: 1 });
    // nor a failed step: each step's decision counts the failed steps so far, and only the
    // command that ran and failed is one
    const failed = h.decisions().slice(1).map((d) => /, (\d+) failed\./.exec(d.args.userPrompt)?.[1]);
    expect(failed).toEqual(["0", "0", "0", "1"]);
    // the denials' is_error still makes their step's outcome an error, as the transcript has it
    expect(h.steps().map((st) => st.outcome)).toEqual(["error", "ok", "error", "ok", null]);
  });

  test("test counts and exit codes are read from shell tools only", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    const step = (tools, outs) => {
      const tu = dispatch(h, tools);
      onToolResults({ results: tu.map((u, i) => ({ tool_use_id: u.id, name: u.name, ...outs[i] })) });
      stepLine();
      send(h);
    };
    const read = [{ name: "Read", input: { file_path: "/repo/notes.md" } }];
    const bash = [{ name: "Bash", input: { command: "bun test" } }];
    // a file that mentions failures, and one whose first line reads like an exit code
    step(read, [{ content: "summary: 3 failed attempts were logged", is_error: false }]);
    step(read, [{ content: "Exit code 1\nfrom an old log" }]);
    // a command whose output prints "Exit code" on a later line, with no is_error
    step(bash, [{ content: "echo done\nExit code 1" }]);
    // a command that reports failing tests, and one whose first line is a non-zero exit code
    step(bash, [{ content: "12 pass\n2 failed", is_error: false }]);
    step(bash, [{ content: "Exit code 2\nmake: *** [all] Error 2" }]);
    endTurn({});
    expect(h.steps().map((st) => st.outcome)).toEqual(["ok", "ok", "ok", "test-fail", "error", null]);
    expect(h.turns()[0].failedChecks).toBe(2);
    // the failed steps so far, as each next decision's digest counts them
    const failed = h.decisions().slice(1).map((d) => /, (\d+) failed\./.exec(d.args.userPrompt)?.[1]);
    expect(failed).toEqual(["0", "0", "0", "0", "1"]);
  });

  test("a denial on its own neither asks under points timing nor raises the level past a hold", async () => {
    const denied = (tu) => onToolResults({ results: [{ tool_use_id: tu[0].id, name: "Bash", content: "Permission to use Bash has been denied.", is_error: true, toolDenialKind: "permission-rule" }] });
    const bash = [{ name: "Bash", input: { command: "npm test" } }];

    // points timing asks at a decision point: a changed kind of work, a failed step, every 8 steps
    const h = harness({ settings: { routerTiming: "points" } });
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    let tu = dispatch(h, bash); // step 0 is a decision point
    await answer(h.decisions()[1], reply("high"));
    denied(tu);
    stepLine();
    send(h);
    dispatch(h, bash); // the same kind of work after a denial: no decision point
    expect(h.decisions()).toHaveLength(2);
    endTurn({});
    // the same after a command that ran and failed: a decision point
    userTurn(h);
    await answer(h.decisions()[2], reply("high"));
    send(h);
    tu = dispatch(h, bash);
    await answer(h.decisions()[3], reply("high"));
    results(tu, [{ content: "Exit code 1\n1 failing", is_error: true }]);
    stepLine();
    send(h);
    dispatch(h, bash);
    expect(h.decisions()).toHaveLength(5);
    endTurn({});

    // a switch holds the level for two steps; only a failed step may raise it inside the hold
    const g = harness();
    userTurn(g);
    await answer(g.decisions()[0], reply("low"));
    expect(send(g).effort).toBe("low");
    tu = dispatch(g, bash);
    await answer(g.decisions()[1], reply("high", { kind: "debug", reason: "debugging a failure" }));
    denied(tu);
    expect(stepLine()).toBeNull();
    expect(send(g).effort).toBe("low");
    endTurn({});
    userTurn(g);
    await answer(g.decisions()[2], reply("low"));
    expect(send(g).effort).toBe("low");
    tu = dispatch(g, bash);
    await answer(g.decisions()[3], reply("high", { kind: "debug", reason: "debugging a failure" }));
    results(tu, [{ content: "Exit code 1\n1 failing", is_error: true }]);
    expect(stepLine()).toBe(EFFORT_LINE("high"));
    endTurn({});
  });

  test("a raise inside the hold applies at the line where the hold ends, and that request runs at it", async () => {
    const debug = { kind: "debug", reason: "debugging a failure" };
    // points timing: the second read is no decision point, so no newer decision comes
    const h = harness({ settings: { routerTiming: "points" } });
    userTurn(h);
    await answer(h.decisions()[0], reply("low"));
    expect(send(h).effort).toBe("low"); // the turn-start switch holds two steps
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("xhigh", debug));
    results(tu);
    expect(stepLine()).toBeNull(); // inside the hold: the raise waits
    expect(send(h).effort).toBe("low");
    tu = dispatch(h);
    expect(h.decisions()).toHaveLength(2);
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("xhigh")); // the hold is over: the raise applies here
    expect(takeRouterChanges()).toEqual([
      { level: "low", kind: "read", reason: "reading files for context" },
      { level: "xhigh", ...debug },
    ]);
    // the line and the marker agree on the request after the line
    const r = request(h);
    expect(r.effort).toBe("xhigh");
    r.ran("xhigh");
    expect(routerLevel()).toBe("xhigh");
    recordUsage({ usage: { input_tokens: 1, output_tokens: 1 }, costUsd: 0.01, requestId: "req_after", ms: 10, ttftMs: 5 });
    endTurn({});
    expect(h.steps().map((s) => [s.level, s.switched, s.line, s.switchWhy, s.kind])).toEqual([
      ["low", true, false, "decision", "read"],
      ["low", false, false, null, "read"],
      ["xhigh", true, true, "held-raise", "debug"],
    ]);
    expect(h.turns()[0].switches).toBe(2);

    // in shadow it moves the level the router would have set, at the same step, with no line
    const g = harness({ settings: { routerMode: "shadow", routerTiming: "points" } });
    userTurn(g);
    await answer(g.decisions()[0], reply("low"));
    send(g);
    tu = dispatch(g);
    await answer(g.decisions()[1], reply("xhigh", debug));
    results(tu);
    expect(stepLine()).toBeNull();
    send(g);
    results(dispatch(g));
    expect(stepLine()).toBeNull();
    send(g);
    endTurn({});
    expect(g.steps().map((s) => [s.level, s.wouldHave, s.switched, s.switchWhy])).toEqual([
      ["high", "low", true, "decision"],
      ["high", "low", false, null],
      ["high", "xhigh", true, "held-raise"],
    ]);
  });

  test("a decision back at the line where the hold ends replaces the raise that waited", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("low"));
    send(h);
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("xhigh", { kind: "debug", reason: "debugging a failure" }));
    results(tu);
    expect(stepLine()).toBeNull();
    send(h);
    tu = dispatch(h);
    // newer, and confident that low still fits
    await answer(h.decisions()[2], reply("low"));
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBe("low");
    results(dispatch(h));
    expect(stepLine()).toBeNull(); // nothing waits any more
    expect(send(h).effort).toBe("low");
    endTurn({});
    expect(h.steps().map((s) => s.switchWhy)).toEqual(["decision", null, null, null]);

    // an /effort change clears a raise that waited: the turn returns to the user's new level
    const g = harness({ settings: { routerTiming: "points" } });
    userTurn(g);
    await answer(g.decisions()[0], reply("low"));
    send(g);
    tu = dispatch(g);
    await answer(g.decisions()[1], reply("xhigh"));
    results(tu);
    expect(stepLine()).toBeNull();
    // this request still runs at the level the API applies, until the next line
    expect(send(g, { baseline: "medium" }).effort).toBe("low");
    results(dispatch(g, [{ name: "Read", input: { file_path: "/repo/b.js" } }]));
    expect(g.decisions()).toHaveLength(2);
    expect(stepLine()).toBe(EFFORT_LINE("medium"));
    expect(send(g, { baseline: "medium" }).effort).toBeUndefined();
    results(dispatch(g));
    expect(stepLine()).toBeNull();
    endTurn({});

    // and a new turn clears it too
    const k = harness({ settings: { routerTiming: "points" } });
    userTurn(k);
    await answer(k.decisions()[0], reply("low"));
    send(k);
    tu = dispatch(k);
    await answer(k.decisions()[1], reply("xhigh"));
    results(tu);
    expect(stepLine()).toBeNull();
    send(k);
    endTurn({});
    userTurn(k);
    expect(send(k).effort).toBeUndefined(); // the turn-start decision is still out: the user's level
    results(dispatch(k));
    expect(stepLine()).toBeNull();
    expect(send(k).effort).toBeUndefined();
    endTurn({});
  });

  test("a held raise takes the caps and ceiling in force where it applies", async () => {
    const debug = { kind: "debug", reason: "debugging a failure" };
    // mode on, points timing: the turn starts low (a hold of two steps) and an xhigh raise waits
    const heldRaise = async (h) => {
      userTurn(h);
      await answer(h.decisions()[0], reply("low"));
      expect(send(h).effort).toBe("low");
      const tu = dispatch(h);
      await answer(h.decisions()[1], reply("xhigh", debug));
      results(tu);
      expect(stepLine()).toBeNull();
    };

    // the user's maximum is tightened while the hold runs: the raise stops at it
    const h = harness({ settings: { routerTiming: "points" } });
    await heldRaise(h);
    h.settings.maxEffort = "high";
    send(h);
    results(dispatch(h));
    expect(stepLine()).toBe(EFFORT_LINE("high"));
    expect(send(h).effort).toBeUndefined(); // high is the user's own level: no override, not xhigh
    endTurn({});
    expect(h.steps().at(-1)).toMatchObject({ caps: ["high"], level: "high", switchWhy: "held-raise" });

    // a model change lowers the ceiling while the hold runs: the raise stops under it
    const g = harness({ settings: { routerTiming: "points" } });
    await heldRaise(g);
    send(g, { ceiling: "medium" });
    results(dispatch(g));
    expect(stepLine()).toBe(EFFORT_LINE("medium"));
    expect(send(g, { ceiling: "medium" }).effort).toBe("medium");
    endTurn({});

    // and a raise the new ceiling leaves no higher than the level in force is dropped
    const k = harness({ settings: { routerTiming: "points" } });
    await heldRaise(k);
    send(k, { ceiling: "low" });
    results(dispatch(k));
    expect(stepLine()).toBeNull();
    send(k);
    results(dispatch(k));
    expect(stepLine()).toBeNull();
    expect(send(k).effort).toBe("low");
    endTurn({});
  });

  test("a stand-down drops a held raise", async () => {
    const debug = { kind: "debug", reason: "debugging a failure" };
    const heldRaise = async (h) => {
      userTurn(h);
      await answer(h.decisions()[0], reply("low"));
      expect(send(h).effort).toBe("low");
      const tu = dispatch(h);
      await answer(h.decisions()[1], reply("xhigh", debug));
      results(tu);
      expect(stepLine()).toBeNull();
    };

    // the router is off for a step while the hold runs out, then on again in the same turn:
    // the raise decided before it stood down never applies; the router resumes at its own level
    const h = harness({ settings: { routerTiming: "points" } });
    await heldRaise(h);
    h.settings.routerMode = "off";
    send(h);
    results(dispatch(h));
    expect(stepLine()).toBe(EFFORT_LINE("high")); // back to the user's level
    h.settings.routerMode = "on";
    send(h);
    results(dispatch(h));
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    expect(send(h).effort).toBe("low");
    endTurn({});
  });

  test("a line that retries a held raise after one that didn't take keeps its reason", async () => {
    const debug = { kind: "debug", reason: "debugging a failure" };
    const heldRaise = async (h) => {
      userTurn(h);
      await answer(h.decisions()[0], reply("low"));
      expect(send(h).effort).toBe("low");
      const tu = dispatch(h);
      await answer(h.decisions()[1], reply("xhigh", debug));
      results(tu);
      expect(stepLine()).toBeNull();
    };
    const g = harness({ settings: { routerTiming: "points" } });
    await heldRaise(g);
    send(g);
    results(dispatch(g));
    expect(stepLine()).toBe(EFFORT_LINE("xhigh"));
    const r = request(g);
    r.ran("low"); // upstream dropped the line's marker
    recordUsage({ usage: { input_tokens: 1, output_tokens: 1 }, costUsd: 0.01, requestId: "req_missed", ms: 10, ttftMs: 5 });
    results(dispatch(g));
    expect(stepLine()).toBe(EFFORT_LINE("xhigh"));
    expect(send(g).effort).toBe("xhigh");
    endTurn({});
    expect(g.steps().map((s) => [s.level, s.switched, s.line, s.switchWhy])).toEqual([
      ["low", true, false, "decision"],
      ["low", false, false, null],
      ["low", false, false, null],
      ["xhigh", true, true, "held-raise"],
    ]);
  });

  test("drops a decision from an ended turn", async () => {
    const h = harness();
    // still in flight when the user interrupts
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    dispatch(h);
    const late = h.decisions()[1];
    endTurn({ interrupted: true });
    expect(late.args.signal.aborted).toBe(true);
    await answer(late, reply("low"));

    // back during the tools, and the turn ended before its line point
    userTurn(h);
    await answer(h.decisions()[2], reply("high"));
    send(h);
    dispatch(h);
    await answer(h.decisions()[3], reply("low"));
    endTurn({ interrupted: true });

    // the next turn runs at the user's level and adds no line for either; its own turn-start
    // decision stays out, so nothing newer could stand in front of a stale one
    userTurn(h);
    expect(send(h).effort).toBeUndefined();
    const tu = dispatch(h);
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBeUndefined();
    endTurn({});

    expect(h.steps().every((s) => s.level === "high" && s.line === false)).toBe(true);
    expect(takeRouterChanges()).toEqual([]);
    expect(routerLevel()).toBeNull();
  });

  test("a decision in flight at /clear is dropped", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    const tu = dispatch(h);
    const pending = h.decisions()[1];
    onReset();
    expect(pending.args.signal.aborted).toBe(true);
    await answer(pending, reply("low"));
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBeUndefined();
    endTurn({});
    expect(h.steps().map((s) => [s.level, s.line])).toEqual([["high", false], ["high", false]]);
  });

  test("a newer step supersedes the decision in flight, and that is not a failure", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    for (let i = 0; i < 4; i++) {
      send(h);
      results(dispatch(h));
      expect(stepLine()).toBeNull();
    }
    await flush();
    const calls = h.decisions();
    expect(calls).toHaveLength(5);
    expect(calls.slice(1, 4).every((c) => c.args.signal.aborted)).toBe(true);
    expect(calls[4].args.signal.aborted).toBe(false);

    // still routing: not paused, and the newest decision applies
    expect(send(h).effort).toBeUndefined();
    await answer(calls[4], reply("low"));
    results(dispatch(h));
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    endTurn({});

    expect(h.sessions().filter((s) => s.event === "pause")).toEqual([]);
    const steps = h.steps();
    expect(steps.slice(1, 4).map((s) => s.decision)).toEqual([null, null, null]);
    expect(steps.every((s) => s.standDown === null && s.why === "router")).toBe(true);
    // it came back after its own line point, so it applied one step late
    expect(steps[4].decision).toMatchObject({ level: "low", ready: false });
  });

  test("pauses after three failures without delaying steps", async () => {
    const h = harness();
    userTurn(h);
    let done = false;
    beforeRequest().then(() => (done = true));
    h.decisions()[0].reject(new Error("offline"));
    await flush();
    // the first request goes as soon as the call fails, not at the end of the wait
    expect(done).toBe(true);
    expect(h.t).toBe(START);
    expect(send(h).effort).toBeUndefined();
    let tu = dispatch(h);
    await answer(h.decisions()[1], { text: "not json", usage: { input_tokens: 900, output_tokens: 3 }, costUsd: 0.0003, isError: false });
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBeUndefined();
    tu = dispatch(h);
    await answer(h.decisions()[2], { text: "", usage: null, costUsd: 0, isError: true });
    results(tu);
    expect(stepLine()).toBeNull();

    // paused: requests stand down at once and no more calls are made, this turn or the next
    expect(send(h).effort).toBeUndefined();
    results(dispatch(h));
    expect(stepLine()).toBeNull();
    endTurn({});
    userTurn(h);
    let quick = false;
    beforeRequest().then(() => (quick = true));
    await flush();
    expect(quick).toBe(true);
    expect(send(h).effort).toBeUndefined();
    endTurn({});
    expect(h.decisions()).toHaveLength(3);

    const steps = h.steps();
    expect(steps[0].decision).toEqual({
      at: "turn",
      level: null,
      confidence: null,
      kind: null,
      reason: null,
      routerModel: "haiku-medium",
      latencyMs: 0,
      ready: false,
      tokens: null,
      costUsd: 0,
    });
    expect(steps[1].decision).toMatchObject({ at: "step", level: null, ready: false, costUsd: 0.0003, tokens: { input: 900, output: 3, cacheRead: null } });
    expect(steps[1].routerCostUsd).toBe(0.0003);
    expect(steps[2]).toMatchObject({ why: "stood-down", standDown: "paused", decision: { level: null } });
    expect(steps[3]).toMatchObject({ why: "stood-down", standDown: "paused", decision: null });
    expect(h.sessions().filter((s) => s.event === "pause")).toEqual([
      expect.objectContaining({ event: "pause", mode: "on", reason: "api" }),
    ]);

    // a reset in the same session (compaction) keeps it, with no resume record
    onReset();
    onReset();
    expect(h.sessions().filter((s) => s.event === "resume")).toEqual([]);
    userTurn(h);
    expect(h.decisions()).toHaveLength(3);
    expect(send(h).effort).toBeUndefined();
    endTurn({});
    expect(h.steps().at(-1)).toMatchObject({ why: "stood-down", standDown: "paused" });

    // another session lifts it; /clear lands here, since it gives the conversation a new id
    h.session = "5e551011-0000-4000-8000-0000000000bb";
    userTurn(h);
    expect(h.sessions().filter((s) => s.event === "resume")).toEqual([expect.objectContaining({ session: SESSION, reason: "reset" })]);
    expect(h.decisions()).toHaveLength(4);
  });

  test("follows an /effort change", async () => {
    const h = harness();
    userTurn(h, { baseline: "high" });
    await answer(h.decisions()[0], reply("high"));
    send(h);
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    send(h);
    tu = dispatch(h);
    const stale = h.decisions()[2];
    results(tu);
    expect(stepLine()).toBeNull();

    // /effort xhigh while the turn runs: the request sees a new baseline. The router resets and
    // decides afresh; this request still runs at the level the last line set, the only level
    // the API applies to it, and the next line returns the turn to the user's new level.
    const r = send(h, { baseline: "xhigh" });
    expect(stale.args.signal.aborted).toBe(true);
    expect(r.effort).toBe("low");
    tu = dispatch(h);
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("xhigh"));
    expect(send(h, { baseline: "xhigh" }).effort).toBeUndefined();
    endTurn({});
    expect(h.steps().map((s) => [s.baseline, s.level, s.line])).toEqual([
      ["high", "high", false],
      ["high", "low", true],
      ["xhigh", "low", false],
      ["xhigh", "xhigh", true],
    ]);

    // and the next turn starts from the new level
    userTurn(h, { baseline: "xhigh" });
    await answer(h.decisions()[4], reply("xhigh"));
    expect(send(h, { baseline: "xhigh" }).effort).toBeUndefined();
    endTurn({});
    expect(h.steps().at(-1)).toMatchObject({ baseline: "xhigh", level: "xhigh", switched: false });
  });

  test("a pause or a mode change mid-turn returns the turn to the user's level with a line", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    for (const i of [2, 3, 4]) {
      expect(send(h).effort).toBe("low");
      tu = dispatch(h);
      h.decisions()[i].reject(new Error("offline"));
      await flush();
      results(tu);
      // the API runs at low until a line says otherwise, so the pause takes one
      expect(stepLine()).toBe(i < 4 ? null : EFFORT_LINE("high"));
    }
    expect(send(h).effort).toBeUndefined();
    results(dispatch(h));
    expect(stepLine()).toBeNull();
    endTurn({});
    expect(h.steps().slice(-2).map((s) => [s.standDown, s.level, s.line])).toEqual([
      [null, "low", false],
      ["paused", "high", true],
    ]);

    // the same when the user turns the router to shadow while it has the turn at low
    const g = harness();
    userTurn(g);
    await answer(g.decisions()[0], reply("low"));
    expect(send(g).effort).toBe("low");
    g.settings.routerMode = "shadow";
    results(dispatch(g));
    expect(stepLine()).toBe(EFFORT_LINE("high"));
    expect(send(g).effort).toBeUndefined();
    results(dispatch(g));
    expect(stepLine()).toBeNull();
    endTurn({});
  });

  test("shadow, off and a hold never add a line, even when the user's level changes", async () => {
    for (const mode of ["shadow", "off"]) {
      const h = harness({ settings: { routerMode: mode } });
      userTurn(h);
      if (mode === "shadow") await answer(h.decisions()[0], reply("low"));
      send(h);
      results(dispatch(h));
      expect(stepLine()).toBeNull();
      // /effort xhigh while the turn runs
      expect(send(h, { baseline: "xhigh" }).effort).toBeUndefined();
      results(dispatch(h));
      expect(stepLine()).toBeNull();
      expect(send(h, { baseline: "xhigh" }).effort).toBeUndefined();
      endTurn({});
      expect(h.steps().every((s) => s.line === false)).toBe(true);
    }
    const g = harness();
    userTurn(g);
    send(g, { hookEffort: "medium" });
    results(dispatch(g));
    expect(stepLine()).toBeNull();
    expect(send(g, { hookEffort: "medium", baseline: "xhigh" }).effort).toBeUndefined();
    results(dispatch(g));
    expect(stepLine()).toBeNull();
    endTurn({});
  });

  // A line has the API at low; before the next request the router stands aside. That request
  // still asks for low, the level the API runs it at, and the next line point returns the turn
  // to the user's level.
  async function routedToLow(h) {
    await answer(h.decisions().at(-1), reply("high"));
    send(h);
    const tu = dispatch(h);
    await answer(h.decisions().at(-1), reply("low"));
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("low"));
  }
  // `afterLine`: the held request is the one right after the low line, which it carries
  function backToTheUsersLevel(h, standDown, afterLine = true) {
    const r = send(h);
    expect(r.effort).toBe("low");
    expect(routerLevel()).toBe("low");
    const tu = dispatch(h);
    results(tu);
    expect(stepLine()).toBe(EFFORT_LINE("high"));
    expect(send(h).effort).toBeUndefined();
    results(dispatch(h));
    expect(stepLine()).toBeNull();
    endTurn({});
    const steps = h.steps().slice(-2);
    expect(steps.map((s) => [s.level, s.why, s.standDown, s.line, s.switched])).toEqual([
      ["low", "router", standDown, afterLine, afterLine],
      ["high", "stood-down", standDown, true, true],
    ]);
    expect(h.turns().at(-1)).toMatchObject({ down: true, switches: 2 });
  }

  test("a mode change after the line point keeps the next request at the line's level", async () => {
    const h = harness();
    userTurn(h);
    await routedToLow(h);
    h.settings.routerMode = "off";
    backToTheUsersLevel(h, "off");
  });

  test("a budget crossed after the line point keeps the next request at the line's level", async () => {
    const h = harness({ settings: { routerBudget: 1 } });
    userTurn(h);
    send(h);
    endTurn({ lastReply: "Done." });
    userTurn(h, { text: "Now the other one" });
    const signal = h.signals()[0];
    await routedToLow(h);
    // the classification's cost lands mid-turn and takes the month past the budget
    await answer(signal, { text: JSON.stringify({ kind: "follow-up", severity: 0 }), usage: null, costUsd: 1, isError: false });
    backToTheUsersLevel(h, "budget");
  });

  test("a pause after the line point keeps the next request at the line's level", async () => {
    const h = harness();
    userTurn(h);
    await routedToLow(h);
    // two failures at their own line points, the third after one
    for (let i = 0; i < 2; i++) {
      expect(send(h).effort).toBe("low");
      const tu = dispatch(h);
      h.decisions().at(-1).reject(new Error("offline"));
      await flush();
      results(tu);
      expect(stepLine()).toBeNull();
    }
    expect(send(h).effort).toBe("low");
    const tu = dispatch(h);
    results(tu);
    expect(stepLine()).toBeNull();
    h.decisions().at(-1).reject(new Error("offline"));
    await flush();
    expect(h.sessions().filter((x) => x.event === "pause")).toHaveLength(1);
    backToTheUsersLevel(h, "paused", false);
  });

  test("an /effort change in a turn the router never routed is the user's, not the router's", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    results(dispatch(h));
    expect(stepLine()).toBeNull();
    // /effort xhigh: the API runs this request at the turn's level until a line moves it
    const r = send(h, { baseline: "xhigh" });
    expect(r.effort).toBe("high");
    expect(routerLevel()).toBeNull();
    results(dispatch(h));
    expect(stepLine()).toBe(EFFORT_LINE("xhigh"));
    expect(send(h, { baseline: "xhigh" }).effort).toBeUndefined();
    endTurn({});
    expect(h.steps().map((s) => [s.baseline, s.level, s.why, s.line, s.switched])).toEqual([
      ["high", "high", "router", false, false],
      ["xhigh", "high", "user", false, false],
      ["xhigh", "xhigh", "router", true, false],
    ]);
    expect(h.turns()[0]).toMatchObject({ down: false, up: false, switches: 0 });
    expect(takeRouterChanges()).toEqual([]);
  });

  test("a digest that can't be built makes no call and never holds up a request", async () => {
    const h = harness();
    const spy = spyOn(digestModule, "buildDigest").mockImplementation(() => {
      throw new Error("bad digest");
    });
    try {
      for (let i = 0; i < 3; i++) {
        userTurn(h);
        let done = false;
        beforeRequest().then(() => (done = true));
        await flush();
        expect(done).toBe(true);
        expect(send(h).effort).toBeUndefined();
        endTurn({});
      }
    } finally {
      spy.mockRestore();
    }
    expect(h.decisions()).toEqual([]);
    // each one counts as a failure, so the router pauses after three
    expect(h.sessions().filter((x) => x.event === "pause")).toHaveLength(1);
  });

  test("a cap below the user's level does not lower the turn", async () => {
    const h = harness({ settings: { maxEffort: "medium" } });
    userTurn(h, { baseline: "high" });
    await answer(h.decisions()[0], reply("xhigh", { kind: "design" }));
    expect(send(h, { turnEffort: "low" }).effort).toBeUndefined();
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("xhigh", { kind: "debug" }));
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h, { turnEffort: "low" }).effort).toBeUndefined();
    tu = dispatch(h);
    await answer(h.decisions()[2], reply("low"));
    results(tu);
    // the caps limit raises only: the router may still go lower
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    endTurn({});
    expect(h.steps()[0]).toMatchObject({ caps: ["medium", "low"], baseline: "high", level: "high" });

    // a cap above the user's level stops a raise there
    const g = harness({ settings: { maxEffort: "high" } });
    userTurn(g, { baseline: "medium" });
    await answer(g.decisions()[0], reply("xhigh", { kind: "design" }));
    expect(send(g, { baseline: "medium" }).effort).toBe("high");
    endTurn({});
  });

  test("a retry of a step keeps its level and opens no new step", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("low"));
    // the first attempt fails before any response; the retry is the same step
    expect(request(h).effort).toBe("low");
    expect(send(h).effort).toBe("low");
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("medium", { kind: "edit" }));
    results(tu);
    expect(stepLine()).toBeNull(); // held: the turn-start switch holds two steps
    expect(request(h).effort).toBe("low");
    expect(send(h).effort).toBe("low");
    endTurn({});
    expect(h.steps().map((s) => s.step)).toEqual([0, 1]);
    expect(h.steps()[0].decision).toMatchObject({ at: "turn", level: "low", ready: true });
  });

  test("points timing asks only at decision points", async () => {
    const h = harness({ settings: { routerTiming: "points" } });
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h);
    results(dispatch(h, [{ name: "Read", input: { file_path: "/repo/a.js" } }]));
    stepLine();
    expect(h.decisions()).toHaveLength(2);
    send(h);
    results(dispatch(h, [{ name: "Grep", input: { pattern: "x" } }]));
    stepLine();
    expect(h.decisions()).toHaveLength(2); // still reading: no new decision
    send(h);
    const tu = dispatch(h, [{ name: "Edit", input: { file_path: "/repo/a.js" } }]);
    expect(h.decisions()).toHaveLength(3); // the kind of work changed
    results(tu, [{ content: "String not found", is_error: true }]);
    stepLine();
    send(h);
    results(dispatch(h, [{ name: "Edit", input: { file_path: "/repo/a.js" } }]));
    expect(h.decisions()).toHaveLength(4); // the last step failed
    endTurn({});
  });
});

describe("standing down", () => {
  test("stands down without per-message effort, before any turn, on a hold, past the budget", async () => {
    const h = harness();
    // a resumed session before its first message
    expect(send(h).effort).toBeUndefined();
    userTurn(h);
    await answer(h.decisions()[0], reply("low"));
    // a model without per-message effort
    expect(send(h, { perMessage: false }).effort).toBeUndefined();
    endTurn({});
    // a model that takes no effort (after a stand-down on the same model a turn asks nothing)
    userTurn(h);
    expect(h.decisions()).toHaveLength(1);
    expect(send(h, { baseline: undefined }).effort).toBeUndefined();
    endTurn({});
    // a hook's effort holds the level
    userTurn(h);
    expect(h.decisions()).toHaveLength(1);
    expect(send(h, { hookEffort: "medium" }).effort).toBeUndefined();
    endTurn({});
    // so does CLAUDE_CODE_EFFORT_LEVEL, and no decision is asked for under it
    h.env = "medium";
    userTurn(h);
    expect(h.decisions()).toHaveLength(1);
    expect(send(h).effort).toBeUndefined();
    endTurn({});

    expect(h.steps().map((s) => [s.turn === null, s.why, s.standDown])).toEqual([
      [true, "stood-down", "no-turn"],
      [false, "stood-down", "no-per-message"],
      [false, "stood-down", "no-effort"],
      [false, "held-hook", null],
      [false, "held-env", null],
    ]);
    expect(h.sessions().map((s) => [s.event, s.reason])).toEqual([
      ["stand-down", "no-turn"],
      ["stand-down", "no-per-message"],
      ["stand-down", "no-effort"],
      ["stand-up", "no-effort"],
    ]);

    // past the month's budget: no decisions, no signals, every request at the user's level
    const spentAll = { v: 1, type: "step", time: iso(START - 3_600_000), session: "other", routerCostUsd: 20 };
    const g = harness({ history: [spentAll] });
    userTurn(g);
    expect(send(g).effort).toBeUndefined();
    results(dispatch(g));
    expect(stepLine()).toBeNull();
    send(g);
    endTurn({});
    userTurn(g);
    expect(g.calls).toEqual([]);
    expect(g.steps().map((s) => s.standDown)).toEqual(["budget", "budget"]);
    expect(g.sessions().map((s) => [s.event, s.reason])).toEqual([["stand-down", "budget"]]);
  });

  test("a turn the router can't route makes no call and never waits", async () => {
    const SONNET = "claude-sonnet-5-5";
    const h = harness();
    // a quick turn: nothing waits, nothing is asked
    const quickTurn = async (over = {}, turnOver = {}) => {
      const t0 = h.t;
      const asked = h.decisions().length;
      userTurn(h, turnOver);
      expect(h.decisions()).toHaveLength(asked);
      let quick = false;
      beforeRequest().then(() => (quick = true));
      await flush();
      expect(quick).toBe(true);
      expect(h.t).toBe(t0);
      send(h, over);
      endTurn({});
    };
    // a router that takes 700 ms: the first turn on a model without per-message effort asks and waits
    userTurn(h, { model: SONNET });
    let done = false;
    beforeRequest().then(() => (done = true));
    h.advance(700);
    await answer(h.decisions()[0], reply("low"));
    expect(done).toBe(true);
    expect(send(h, { model: SONNET, perMessage: false }).effort).toBeUndefined();
    endTurn({});
    // every turn after it on that model goes at once and pays nothing
    await quickTurn({ model: SONNET, perMessage: false }, { model: SONNET });
    await quickTurn({ model: SONNET, perMessage: false }, { model: SONNET });
    expect(h.steps().map((s) => s.standDown)).toEqual(["no-per-message", "no-per-message", "no-per-message"]);
    expect(h.turns()).toHaveLength(3);

    // a change to a routable model decides again, and its first request waits for it
    userTurn(h);
    expect(h.decisions()).toHaveLength(2);
    done = false;
    beforeRequest().then(() => (done = true));
    h.advance(700);
    await answer(h.decisions()[1], reply("low"));
    expect(done).toBe(true);
    expect(send(h).effort).toBe("low");
    endTurn({});

    // the same model losing per-message effort: one turn asks, the next does not; once a request
    // can carry it again, the turn after that decides again
    userTurn(h);
    expect(h.decisions()).toHaveLength(3);
    await answer(h.decisions()[2], reply("low"));
    send(h, { perMessage: false });
    endTurn({});
    await quickTurn({}, {});
    userTurn(h);
    expect(h.decisions()).toHaveLength(4);
    await answer(h.decisions()[3], reply("low"));
    send(h);
    endTurn({});

    // a turn whose first request a hook held: the next turn neither asks nor waits; one that isn't
    // held clears it
    userTurn(h);
    expect(h.decisions()).toHaveLength(5);
    await answer(h.decisions()[4], reply("low"));
    expect(send(h, { hookEffort: "medium" }).effort).toBeUndefined();
    endTurn({});
    await quickTurn({}, {});
    userTurn(h);
    expect(h.decisions()).toHaveLength(6);
    endTurn({});
    expect(h.turns()).toHaveLength(10);
  });

  test("headless stands down and writes nothing", async () => {
    const h = harness();
    await beforeRequest();
    const r = request(h, { querySource: "sdk" });
    expect(r.effort).toBeUndefined();
    r.ran("high");
    recordUsage({ usage: { input_tokens: 10, output_tokens: 10 }, costUsd: 0.01, requestId: "req_x", ms: 10, ttftMs: 5 });
    results(dispatch(h));
    expect(stepLine()).toBeNull();
    expect(request(h, { querySource: "sdk" }).effort).toBeUndefined();
    endTurn({});
    h.advance(THRESHOLDS.spendRefreshMs);
    await flush();
    expect(h.records).toEqual([]);
    expect(h.calls).toEqual([]);

    // a turn already started is dropped unwritten once a request shows the run is headless
    const g = harness();
    userTurn(g);
    send(g, { querySource: "sdk" });
    expect(g.decisions()[0].args.signal.aborted).toBe(true);
    endTurn({});
    userTurn(g);
    g.advance(THRESHOLDS.idleAuditMs * 2);
    await flush();
    expect(g.records).toEqual([]);
    expect(g.calls).toHaveLength(1);
  });

  test("an exception inside an entry point runs the step at the user's level", async () => {
    // a throwing stand-in for CLAUDE_CODE_EFFORT_LEVEL breaks the turn start and each request
    const broken = harness();
    configureRouter({
      query: (args) => new Promise((resolve, reject) => broken.calls.push({ args, resolve, reject })),
      settings: () => broken.settings,
      sessionId: () => SESSION,
      now: () => broken.t,
      timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
      log: (r) => broken.records.push(r),
      readLog: () => [],
      envEffort: () => {
        throw new Error("boom");
      },
    });
    expect(() => userTurn(broken)).not.toThrow();
    for (let i = 0; i < 3; i++) {
      let r;
      expect(() => (r = send(broken))).not.toThrow();
      expect(r.effort).toBeUndefined();
    }
    expect(broken.sessions().filter((s) => s.event === "pause")).toHaveLength(1);
    expect(send(broken).effort).toBeUndefined();
    expect(broken.steps().at(-1)).toMatchObject({ standDown: "paused" });
    expect(() => stepLine()).not.toThrow();
    expect(() => endTurn({})).not.toThrow();
  });
});

// A registry id's effort can change only top-level, and only where its registry entry says the
// provider's cache survives that (effortPerRequest): the request builder hands the router that as
// perMessage. An effort line would change the conversation's prefix, so a registry id never gets
// one; the level it would have carried goes top-level on the next request instead.
describe("registry models", () => {
  const SOL = "fake-sol"; // effortPerRequest: true
  const GPT = "gpt-6.2-sol"; // effortPerRequest: false (every gpt-* id is openai's)

  test("an OpenAI step stands down with no-per-message and records its provider", async () => {
    const h = harness();
    userTurn(h, { model: GPT });
    await answer(h.decisions()[0], reply("low"));
    expect(send(h, { model: GPT, perMessage: false }).effort).toBeUndefined();
    results(dispatch(h));
    expect(stepLine()).toBeNull();
    expect(send(h, { model: GPT, perMessage: false }).effort).toBeUndefined();
    endTurn({});
    expect(h.steps()).toHaveLength(2);
    for (const s of h.steps()) expect(s).toMatchObject({ model: GPT, provider: "openai", standDown: "no-per-message", why: "stood-down", line: false, switched: false });
  });

  test("a Gemini step stands down with no-per-message and records its provider", async () => {
    seedGoogle(configDir); _resetRegistry();
    try {
      const GEMINI = "gemini-4-neon"; // effortPerRequest: false (the suffixed id carries the effort)
      const h = harness();
      userTurn(h, { model: GEMINI });
      await answer(h.decisions()[0], reply("low"));
      expect(send(h, { model: GEMINI, perMessage: false }).effort).toBeUndefined();
      results(dispatch(h));
      expect(stepLine()).toBeNull();
      expect(send(h, { model: GEMINI, perMessage: false }).effort).toBeUndefined();
      endTurn({});
      expect(h.steps()).toHaveLength(2);
      for (const s of h.steps()) expect(s).toMatchObject({ model: GEMINI, provider: "google", standDown: "no-per-message", why: "stood-down", line: false, switched: false });
    } finally { cleanProviders(); _resetRegistry(); }
  });

  test("a registry id the router routes takes the level top-level, with no effort line", async () => {
    const h = harness();
    userTurn(h, { model: SOL });
    await answer(h.decisions()[0], reply("high", { kind: "edit" }));
    await beforeRequest();
    expect(send(h, { model: SOL }).effort).toBeUndefined();
    let tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    // the level changes, but no line joins the conversation
    expect(stepLine()).toBeNull();
    expect(routerLevel()).toBeNull();
    // the next request carries it top-level
    const next = send(h, { model: SOL });
    expect(next.effort).toBe("low");
    expect(routerLevel()).toBe("low");
    tu = dispatch(h);
    await answer(h.decisions()[2], reply("low"));
    results(tu);
    // the next step holds the committed level
    expect(stepLine()).toBeNull();
    expect(send(h, { model: SOL }).effort).toBe("low");
    endTurn({});

    const steps = h.steps();
    expect(steps.map((s) => s.provider)).toEqual(["fake", "fake", "fake"]);
    expect(steps.map((s) => s.level)).toEqual(["high", "low", "low"]);
    // the level changed, but no line joined the conversation
    expect(steps.map((s) => s.line)).toEqual([false, false, false]);
    expect(steps.map((s) => s.standDown)).toEqual([null, null, null]);
    expect(steps[1]).toMatchObject({ switched: true, line: false, why: "router", decision: { at: "step", level: "low", ready: true } });
    expect(takeRouterChanges()).toEqual([{ level: "low", kind: "read", reason: "reading files for context" }]);
  });

  test("a routed registry turn returns to the user's level top-level when the router steps aside", async () => {
    const h = harness();
    userTurn(h, { model: SOL });
    await answer(h.decisions()[0], reply("low"));
    expect(send(h, { model: SOL }).effort).toBe("low");
    const tu = dispatch(h);
    h.settings.routerMode = "off";
    results(tu);
    expect(stepLine()).toBeNull();
    // the next request goes at the user's level: no effort, so the request's own
    expect(send(h, { model: SOL }).effort).toBeUndefined();
    endTurn({});
    expect(h.steps().map((s) => [s.provider, s.level])).toEqual([["fake", "low"], ["fake", "high"]]);
  });

  test("a registry level that didn't take re-syncs to the level that ran", async () => {
    const h = harness();
    userTurn(h, { model: SOL });
    await answer(h.decisions()[0], reply("high", { kind: "edit" }));
    send(h, { model: SOL });
    const tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    expect(stepLine()).toBeNull();
    const r = request(h, { model: SOL });
    expect(r.effort).toBe("low");
    // the request went out at the user's level anyway
    r.ran("high");
    expect(routerLevel()).toBeNull();
    endTurn({});
    expect(h.steps().at(-1)).toMatchObject({ provider: "fake", level: "high", switched: false, line: false });
  });

  test("a Claude step still gets its effort line, and records its provider", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high", { kind: "edit" }));
    await beforeRequest();
    send(h);
    const tu = dispatch(h);
    await answer(h.decisions()[1], reply("low"));
    results(tu);
    expect(stepLine()).toBe("<system-reminder>Effort: low.</system-reminder>");
    expect(send(h).effort).toBe("low");
    endTurn({});
    expect(h.steps().map((s) => [s.model, s.provider, s.line])).toEqual([[MODEL, "anthropic", false], [MODEL, "anthropic", true]]);
  });

  test("a step on a model the registry doesn't know is anthropic's", async () => {
    const h = harness();
    userTurn(h);
    send(h, { model: "claude-sonnet-5-5" });
    endTurn({});
    expect(h.steps()[0].provider).toBe("anthropic");
  });
});

describe("spend and records", () => {
  test("reads the month's spend once, then every ten minutes", async () => {
    const before = { v: 1, type: "step", time: iso(START - 3_600_000), session: "other", routerCostUsd: 19 };
    const h = harness({ history: [before] });
    userTurn(h);
    expect(h.reads).toBe(1);
    await answer(h.decisions()[0], reply("high", { costUsd: 0.6 }));
    send(h);
    results(dispatch(h));
    stepLine();
    // another session spends; this one doesn't see it until the next read
    h.history.push({ v: 1, type: "step", time: iso(START), session: "other", routerCostUsd: 0.3 });
    h.advance(9 * 60_000);
    send(h);
    results(dispatch(h));
    stepLine();
    expect(h.reads).toBe(1);

    // ten minutes on it reads again: 19 + 0.3 + its own 0.6, counted once (twice would be
    // over $20 and stand this step down)
    h.advance(60_000);
    send(h);
    expect(h.reads).toBe(2);
    const tu = dispatch(h);
    // its own spend since the read takes the month over the $20 budget, with no new read
    await answer(h.decisions().at(-1), reply("low", { costUsd: 0.2 }));
    results(tu);
    expect(stepLine()).toBeNull();
    expect(send(h).effort).toBeUndefined();
    endTurn({});
    expect(h.steps().map((s) => s.standDown)).toEqual([null, null, null, "budget"]);
    expect(h.reads).toBe(2);
  });

  test("step and turn records match the record fields", async () => {
    const h = harness({ settings: { maxEffort: "xhigh" } });
    const id = userTurn(h, { uuid: "c0ffee00-0000-4000-8000-000000000001", text: "Fix the parser" });
    await answer(h.decisions()[0], reply("high", { kind: "edit", reason: "editing the parser", costUsd: 0.0005 }));
    const r0 = request(h);
    r0.ran("high");
    recordUsage({
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 },
      costUsd: 0.05,
      requestId: "req_a",
      ms: 4000,
      ttftMs: 900,
    });
    let tu = dispatch(h, [{ name: "Edit", input: { file_path: "/repo/parser.js" } }, { name: "Bash", input: { command: "bun test" } }], "msg_a");
    await answer(h.decisions()[1], reply("low", { costUsd: 0.0004 }));
    results(tu, [{ content: "Edited." }, { content: "12 pass\n1 fail\nExit code 1", is_error: true }]);
    expect(stepLine()).toBe(EFFORT_LINE("low"));
    h.advance(5000);
    send(h, {}, { requestId: "req_b" });
    tu = dispatch(h, [{ name: "Edit", input: { file_path: "/repo/parser.js" } }], "msg_b");
    results(tu);
    expect(stepLine()).toBeNull();
    h.advance(5000);
    send(h, {}, { requestId: "req_c" });
    endTurn({ interrupted: false, lastReply: "Fixed the parser." });

    const steps = h.steps();
    expect(steps).toHaveLength(3);
    for (const s of steps) {
      expect(Object.keys(s).sort()).toEqual(Object.keys(stepRecord({})).sort());
      expect(s).toEqual(stepRecord(s));
    }
    expect(steps[0]).toEqual({
      v: 1,
      type: "step",
      time: iso(START),
      session: SESSION,
      turn: id,
      step: 0,
      model: MODEL,
      provider: "anthropic",
      mode: "on",
      baseline: "high",
      caps: ["xhigh"],
      ceiling: "max",
      level: "high",
      why: "router",
      standDown: null,
      decision: {
        at: "turn",
        level: "high",
        confidence: 0.9,
        kind: "edit",
        reason: "editing the parser",
        routerModel: "haiku-medium",
        latencyMs: 0,
        ready: true,
        tokens: { input: 900, output: 40, cacheRead: 2400 },
        costUsd: 0.0005,
      },
      wouldHave: null,
      // the decision kept the user's level with confidence, so it is the one in force
      kind: "edit",
      switched: false,
      switchWhy: null,
      line: false,
      routerCostUsd: 0.0005,
      usage: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 300 },
      costUsd: 0.05,
      outputCostUsd: 200 * 0.00002,
      ms: 4000,
      ttftMs: 900,
      thinkingMs: 1500,
      requestId: "req_a",
      messageUuid: "msg_a",
      tools: ["Edit", "Bash"],
      outcome: "test-fail",
      audit: false,
    });
    expect(steps[1]).toMatchObject({
      time: iso(START + 5000),
      step: 1,
      level: "low",
      switched: true,
      switchWhy: "decision",
      line: true,
      routerCostUsd: 0.0004,
      decision: { at: "step", level: "low", ready: true, costUsd: 0.0004 },
      requestId: "req_b",
      messageUuid: "msg_b",
      tools: ["Edit"],
      outcome: "ok",
    });
    expect(steps[2]).toMatchObject({ step: 2, level: "low", decision: null, routerCostUsd: 0, tools: [], outcome: null, messageUuid: null });

    const [turn] = h.turns();
    expect(Object.keys(turn).sort()).toEqual(Object.keys(turnRecord({})).sort());
    expect(turn).toEqual(turnRecord(turn));
    expect(turn).toMatchObject({
      v: 1,
      type: "turn",
      time: iso(START + 10000),
      session: SESSION,
      turn: id,
      human: true,
      start: iso(START),
      end: iso(START + 10000),
      steps: 3,
      levels: { high: 1, low: 2 },
      wouldHave: {},
      switches: 1,
      down: true,
      up: false,
      ms: 10000,
      interrupted: false,
      failedChecks: 1,
      redo: 1,
    });
    expect(turn.mainCostUsd).toBeCloseTo(0.15, 10);
    expect(turn.routerCostUsd).toBeCloseTo(0.0009, 10);

    // a mode change, and the signal that judges the turn
    h.settings.routerMode = "shadow";
    userTurn(h, { text: "That broke the build" });
    expect(h.sessions()).toEqual([
      { v: 1, type: "session", time: iso(START + 10000), session: SESSION, event: "mode", mode: "shadow", reason: null },
    ]);
    await answer(h.signals()[0], { text: JSON.stringify({ kind: "correction", severity: 2 }), usage: null, costUsd: 0.0002, isError: false });
    expect(h.signalRecords()).toEqual([
      { v: 1, type: "signal", time: iso(START + 10000), session: SESSION, turn: id, kind: "correction", severity: 2, costUsd: 0.0002 },
    ]);
    // nothing written names a path, a command or the prompt
    const text = JSON.stringify(h.records);
    for (const secret of ["/repo/parser.js", "bun test", "Fix the parser", "That broke the build", "Fixed the parser."]) {
      expect(text).not.toContain(secret);
    }
  });

  test("a second usage for a step is ignored", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    send(h, {}, { requestId: "req_a" });
    recordUsage({ usage: { input_tokens: 1, output_tokens: 1 }, costUsd: 9, requestId: "req_stray", ms: 1, ttftMs: 1 });
    results(dispatch(h));
    stepLine();
    send(h, {}, { requestId: "req_b" });
    endTurn({});
    recordUsage({ usage: { input_tokens: 1, output_tokens: 1 }, costUsd: 9, requestId: "req_late", ms: 1, ttftMs: 1 });
    expect(h.steps().map((s) => [s.requestId, s.costUsd])).toEqual([
      ["req_a", 0.05],
      ["req_b", 0.05],
    ]);
  });

  test("a turn's id and request skip command echoes, as transcriptSteps does", async () => {
    const h = harness();
    const messages = [
      { type: "user", uuid: "echo-1", message: { role: "user", content: "<command-name>/review</command-name>\n<command-message>review</command-message>" } },
      { type: "user", uuid: "prompt-1", message: { role: "user", content: "Review the parser change" } },
      { type: "user", uuid: "meta-1", isMeta: true, message: { role: "user", content: "<system-reminder>context</system-reminder>" } },
    ];
    onUserTurn({ messages, human: true, baseline: "high", model: MODEL });
    expect(h.decisions()[0].args.userPrompt).toContain("Review the parser change");
    expect(h.decisions()[0].args.userPrompt).not.toContain("command-name");
    await answer(h.decisions()[0], reply("high"));
    send(h, {}, { requestId: "req_r" });
    endTurn({ lastReply: "Looks fine." });

    // the same turn as the transcript stores it
    const entries = messages.map((m, i) => ({ ...m, parentUuid: i ? messages[i - 1].uuid : null, timestamp: iso(START) }));
    entries.push({
      type: "assistant",
      uuid: "a-1",
      parentUuid: "meta-1",
      requestId: "req_r",
      timestamp: iso(START),
      message: { id: "m-1", role: "assistant", model: MODEL, content: [{ type: "text", text: "Looks fine." }] },
    });
    const [step] = transcriptSteps(entries);
    expect(step).toMatchObject({ turn: "prompt-1", requestId: "req_r", request: "Review the parser change" });
    expect(h.steps()[0]).toMatchObject({ turn: step.turn, requestId: "req_r" });
    expect(h.turns()[0].turn).toBe("prompt-1");

    // a turn the session started is named by its first prompt-like message too
    userTurn(h, { uuid: "notice-1", human: false, text: "<task-notification>done</task-notification>" });
    send(h);
    endTurn({});
    expect(h.turns()[1].turn).toBe("notice-1");
  });

  test("the last step's record waits for its usage", async () => {
    const h = harness();
    userTurn(h);
    await answer(h.decisions()[0], reply("high"));
    request(h).ran("high");
    endTurn({ interrupted: false, lastReply: "Done." });
    expect(h.steps()).toHaveLength(0);
    expect(h.turns()).toHaveLength(0);
    h.advance(1000);
    recordUsage({
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
      costUsd: 0.01,
      requestId: "req_last",
      ms: 900,
      ttftMs: 300,
    });
    expect(h.steps()).toHaveLength(1);
    expect(h.steps()[0]).toMatchObject({ requestId: "req_last", usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }, costUsd: 0.01 });
    expect(h.turns()).toHaveLength(1);
    expect(h.turns()[0]).toMatchObject({ steps: 1, mainCostUsd: 0.01, ms: 0 });

    // without it, both are written after 2 s
    userTurn(h);
    request(h).ran("high");
    endTurn({ interrupted: true });
    h.advance(1999);
    expect(h.steps()).toHaveLength(1);
    h.advance(1);
    expect(h.steps()).toHaveLength(2);
    expect(h.steps()[1]).toMatchObject({ usage: null, costUsd: null, requestId: null, level: "high" });
    expect(h.turns()[1]).toMatchObject({ interrupted: true, steps: 1 });
  });
});

describe("quality", () => {
  test("classifies the next user message once", async () => {
    const h = harness({ settings: { routerMode: "shadow" } });
    const first = userTurn(h, { text: "Fix the parser" });
    expect(h.signals()).toHaveLength(0);
    send(h);
    endTurn({ lastReply: "Fixed the parser; all tests pass." });

    userTurn(h, { text: "That broke the build" });
    expect(h.signals()).toHaveLength(1);
    const [call] = h.signals();
    expect(call.args).toMatchObject({ model: "haiku", effort: "medium", querySource: "meow_router_signal" });
    for (const part of ["Fix the parser", "Fixed the parser; all tests pass.", "That broke the build"]) {
      expect(call.args.userPrompt).toContain(part);
    }
    await answer(call, { text: JSON.stringify({ kind: "correction", severity: 1 }), usage: null, costUsd: 0.0002, isError: false });
    expect(h.signalRecords()).toHaveLength(1);
    expect(h.signalRecords()[0]).toMatchObject({ turn: first, kind: "correction", severity: 1, costUsd: 0.0002 });
    send(h);
    endTurn({ lastReply: "Reverted the change." });

    // a turn the user didn't start is not judged...
    const notice = userTurn(h, { human: false, text: "<task-notification>build done</task-notification>" });
    expect(h.signals()).toHaveLength(1);
    send(h);
    endTurn({ lastReply: "The build finished." });
    // ...the user's next message is judged against it, and an unreadable answer still costs
    userTurn(h, { text: "Thanks" });
    expect(h.signals()).toHaveLength(2);
    await answer(h.signals()[1], { text: "no idea", usage: null, costUsd: 0.0001, isError: false });
    expect(h.signalRecords()[1]).toMatchObject({ turn: notice, kind: null, severity: null, costUsd: 0.0001 });
    send(h);
    endTurn({});

    // nothing with the router off
    h.settings.routerMode = "off";
    userTurn(h, { text: "Next task" });
    expect(h.signals()).toHaveLength(2);
    expect(h.signalRecords()).toHaveLength(2);
  });

  test("idle audits run once after 60 s and stay within budget", async () => {
    const project = path.join(dir, "projects", "-repo");
    fs.mkdirSync(project, { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(project, `${FIXTURE_SESSION}.jsonl`));
    const h = harness({ settings: { routerAuditBudget: 0.1 } });
    h.session = FIXTURE_SESSION;
    h.rand = 0; // every step is marked while the budget lasts
    userTurn(h, { uuid: "u1", text: "Fix the failing date test in the clock module", baseline: "medium" });
    await answer(h.decisions()[0], reply("low"));
    for (const requestId of ["req_1", "req_2"]) {
      send(h, { baseline: "medium" }, { requestId });
      results(dispatch(h));
      stepLine();
      h.advance(1000);
    }
    send(h, { baseline: "medium" }, { requestId: "req_3" });
    endTurn({});
    expect(h.steps().map((s) => s.audit)).toEqual([true, true, true]);

    h.advance(THRESHOLDS.idleAuditMs - 1);
    await flush();
    expect(h.audits()).toHaveLength(0);
    h.advance(1);
    await flush();
    expect(h.audits()).toHaveLength(1);
    expect(h.audits()[0].args.userPrompt).toContain("Fix the failing date test");
    const verdict = (v, better) => ({
      text: JSON.stringify({ verdict: v, better, confidence: 0.8, note: "reading files for context" }),
      usage: null,
      costUsd: 0.04,
      isError: false,
    });
    await answer(h.audits()[0], verdict("right", "low"));
    expect(h.audits()).toHaveLength(2);
    await answer(h.audits()[1], verdict("too low", "medium"));
    // a third would take the month past its $0.10
    expect(h.audits()).toHaveLength(2);
    expect(h.auditRecords()).toEqual([
      { v: 1, type: "audit", time: expect.any(String), session: FIXTURE_SESSION, turn: "u1", step: 0, requestId: "req_1", level: "low", verdict: "right", better: "low", confidence: 0.8, note: "reading files for context", auditModel: "opus-medium", costUsd: 0.04 },
      { v: 1, type: "audit", time: expect.any(String), session: FIXTURE_SESSION, turn: "u1", step: 1, requestId: "req_2", level: "low", verdict: "too low", better: "medium", confidence: 0.8, note: "reading files for context", auditModel: "opus-medium", costUsd: 0.04 },
    ]);

    // the timer ran once, and /route audit finds the budget spent
    h.advance(THRESHOLDS.idleAuditMs * 2);
    await flush();
    expect(h.audits()).toHaveLength(2);
    expect(await runAudits({ max: 10 })).toMatchObject({ done: 0, verdicts: [] });
    expect(h.audits()).toHaveLength(2);
    // with the budget spent, no step is marked any more
    userTurn(h, { uuid: "u9", baseline: "medium" });
    send(h, { baseline: "medium" }, { requestId: "req_9" });
    endTurn({});
    expect(h.steps().at(-1).audit).toBe(false);

    // a new turn cancels the timer (the step it marked has a transcript, so a timer that still
    // fired would ask the auditor)
    const g = harness();
    g.session = FIXTURE_SESSION;
    g.rand = 0;
    userTurn(g, { uuid: "u1" });
    send(g, {}, { requestId: "req_1" });
    endTurn({});
    expect(g.steps()[0].audit).toBe(true);
    g.advance(30_000);
    userTurn(g);
    g.advance(THRESHOLDS.idleAuditMs);
    await flush();
    expect(g.audits()).toHaveLength(0);
  });
});

describe("audits on demand", () => {
  // the auditor's answer, and the level the prompt puts under audit
  const auditVerdict = { text: JSON.stringify({ verdict: "right", better: "low", confidence: 0.9, note: "routine reading" }), usage: null, costUsd: 0.03, isError: false };
  const underAudit = (call) => /Level under audit: (\w+)/.exec(call.args.userPrompt)?.[1] ?? null;

  test("a shadow step is audited at the level the router would have set, not at its own decision", async () => {
    const project = path.join(dir, "projects", "-repo");
    fs.mkdirSync(project, { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(project, `${FIXTURE_SESSION}.jsonl`));
    const h = harness({ settings: { routerMode: "shadow", routerTiming: "points" } });
    h.session = FIXTURE_SESSION;
    h.rand = 0; // every step is marked
    userTurn(h, { uuid: "u1", baseline: "high" });
    await answer(h.decisions()[0], reply("low"));
    send(h, {}, { requestId: "req_1" });
    let tu = dispatch(h);
    // step 1's own decision is under the confidence threshold: discarded, low stays in force
    await answer(h.decisions()[1], reply("medium", { confidence: 0.6 }));
    results(tu);
    stepLine();
    send(h, {}, { requestId: "req_2" });
    // a second read is no decision point: step 2 has no decision of its own
    tu = dispatch(h);
    expect(h.decisions()).toHaveLength(2);
    results(tu);
    stepLine();
    send(h, {}, { requestId: "req_3" });
    endTurn({});
    expect(h.steps().map((s) => [s.level, s.wouldHave, s.decision?.level ?? null, s.audit])).toEqual([
      ["high", "low", "low", true],
      ["high", "low", "medium", true],
      ["high", "low", null, true],
    ]);

    const run = runAudits({ max: 10 });
    for (let i = 0; i < 3; i++) {
      await flush();
      await answer(h.audits()[i], auditVerdict);
    }
    expect((await run).done).toBe(3);
    expect(h.audits().map(underAudit)).toEqual(["low", "low", "low"]);
    expect(h.audits()[1].args.userPrompt).toContain("context only: level medium, confidence 0.6");
    expect(h.audits()[2].args.userPrompt).toContain("No decision was made at this step");
    expect(h.auditRecords().map((a) => [a.requestId, a.level])).toEqual([["req_1", "low"], ["req_2", "low"], ["req_3", "low"]]);
  });

  test("an on step is audited at the level it ran at; a shadow step with nothing set at the user's", async () => {
    const project = path.join(dir, "projects", "-repo");
    fs.mkdirSync(project, { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(project, `${FIXTURE_SESSION}.jsonl`));
    const marked = (requestId, step, f) => ({
      v: 1, type: "step", time: iso(START - 60_000 + step * 1000), session: FIXTURE_SESSION, turn: "u1", step, requestId, baseline: "medium", caps: [], audit: true, ...f,
    });
    const h = harness({
      history: [
        // the router set low earlier in the turn; this step's own decision (xhigh, unsure) was discarded
        marked("req_1", 0, { mode: "on", level: "low", decision: { at: "step", level: "xhigh", confidence: 0.5, kind: "debug", reason: "unsure" } }),
        marked("req_2", 1, { mode: "on", level: "low", decision: null }),
        marked("req_3", 2, { mode: "shadow", level: "medium", wouldHave: null, decision: null }),
      ],
    });
    const run = runAudits({ max: 10 });
    for (let i = 0; i < 3; i++) {
      await flush();
      await answer(h.audits()[i], auditVerdict);
    }
    expect((await run).done).toBe(3);
    expect(h.audits().map(underAudit)).toEqual(["low", "low", "medium"]);
    expect(h.auditRecords().map((a) => a.level)).toEqual(["low", "low", "medium"]);
  });

  test("/route audit skips a step it can't find and stops when the auditor fails", async () => {
    const project = path.join(dir, "projects", "-repo");
    fs.mkdirSync(project, { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(project, `${FIXTURE_SESSION}.jsonl`));
    const marked = (requestId, step, at) => ({
      v: 1,
      type: "step",
      time: iso(START - 60_000 + at),
      session: FIXTURE_SESSION,
      turn: "u1",
      step,
      requestId,
      baseline: "medium",
      caps: [],
      level: "low",
      decision: { at: "step", level: "low", confidence: 0.9, kind: "read", reason: "reading files" },
      audit: true,
    });
    const h = harness({ history: [marked("req_gone", 0, 0), marked("req_2", 1, 1000), marked("req_1", 0, 500)] });
    const verdict = { text: JSON.stringify({ verdict: "right", better: "low", confidence: 0.9, note: "routine reading" }), usage: null, costUsd: 0.03, isError: false };

    // the step with no transcript entry is skipped; the auditor's failure ends the run
    let run = runAudits({ max: 10 });
    await flush();
    expect(h.audits()).toHaveLength(1);
    expect(h.audits()[0].args.userPrompt).toContain("Fix the failing date test");
    h.audits()[0].reject(new Error("offline"));
    expect(await run).toMatchObject({ done: 0, verdicts: [] });
    expect(h.auditRecords()).toEqual([]);

    // the next run takes the oldest pending step again, and stops at `max`
    run = runAudits({ max: 1 });
    await flush();
    await answer(h.audits()[1], verdict);
    expect(await run).toEqual({ done: 1, verdicts: [{ verdict: "right", better: "low", confidence: 0.9, note: "routine reading" }], overBudget: false });
    expect(h.auditRecords().map((a) => a.requestId)).toEqual(["req_1"]);
    run = runAudits({ max: 10 });
    await flush();
    await answer(h.audits()[2], verdict);
    expect((await run).done).toBe(1);
    expect(h.auditRecords().map((a) => a.requestId)).toEqual(["req_1", "req_2"]);
    expect(h.audits()).toHaveLength(3);
  });
});

describe("overlapping turns", () => {
  test("a turn's end closes only its own turn", async () => {
    const h = harness();
    // run A starts and sends a request; Esc releases upstream's guard while A unwinds
    const a = onUserTurn({ messages: [{ type: "user", uuid: "A", message: { role: "user", content: "do A" } }], human: true, baseline: "high", model: MODEL });
    expect(a).toBeDefined();
    send(h);
    h.advance(1000);
    // run B starts before A's end has run
    const b = onUserTurn({ messages: [{ type: "user", uuid: "B", message: { role: "user", content: "do B" } }], human: true, baseline: "high", model: MODEL });
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
    const inflight = h.decisions().at(-1);
    let aborted = false;
    inflight.args.signal?.addEventListener?.("abort", () => (aborted = true));
    // A's end, with A's token: B goes on untouched
    endTurn({ turn: a, interrupted: true, lastReply: "A reply" });
    expect(aborted).toBe(false);
    expect(h.turns().map((t) => t.turn)).toEqual(["A"]);
    await answer(inflight, reply("low"));
    expect(send(h).effort).toBe("low");
    expect(h.steps().at(-1).standDown).toBeNull();
    // B's own end writes B's record, not interrupted
    endTurn({ turn: b, interrupted: false, lastReply: "B reply" });
    h.advance(5000);
    expect(h.turns().map((t) => [t.turn, t.interrupted])).toEqual([["A", false], ["B", false]]);
    expect(h.steps().filter((s) => s.turn === "B").every((s) => s.standDown === null)).toBe(true);
    // a stale token never ends a later turn; no token ends the current one
    const c = onUserTurn({ messages: [{ type: "user", uuid: "C", message: { role: "user", content: "do C" } }], human: true, baseline: "high", model: MODEL });
    endTurn({ turn: b });
    expect(h.turns().map((t) => t.turn)).toEqual(["A", "B"]);
    endTurn({});
    h.advance(5000);
    expect(h.turns().map((t) => t.turn)).toEqual(["A", "B", "C"]);
    expect(c).toBeDefined();
  });
});

describe("display", () => {
  test("the display store follows the level the last request ran at", async () => {
    const h = harness();
    let notified = 0;
    const off = subscribeRouterLevel(() => (notified += 1));
    userTurn(h);
    await answer(h.decisions()[0], reply("low"));
    send(h);
    expect(routerLevel()).toBe("low");
    expect(notified).toBe(1);
    const tu = dispatch(h);
    await answer(h.decisions()[1], reply("high", { kind: "debug", reason: "debugging a failure" }));
    results(tu, [{ content: "Exit code 1", is_error: true }]);
    // a failed step may raise at once, inside the hold
    expect(stepLine()).toBe(EFFORT_LINE("high"));
    expect(takeRouterChanges()).toEqual([
      { level: "low", kind: "read", reason: "reading files for context" },
      { level: "high", kind: "debug", reason: "debugging a failure" },
    ]);
    send(h);
    expect(routerLevel()).toBeNull();
    expect(notified).toBe(2);
    off();
    onReset();
    expect(routerLevel()).toBeNull();

    // rows are off when the setting is
    h.settings.routerRows = false;
    endTurn({});
    userTurn(h);
    await answer(h.decisions()[2], reply("low"));
    send(h);
    expect(takeRouterChanges()).toEqual([]);
  });
});
