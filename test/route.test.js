// Self-routing (meow-route.js): what clears a routed effort, the turn log's lines and the summary
// /route stats shows. meow-route.js imports upstream modules, so run this against a built tree
// (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-route.js`);
const suite = present ? describe : describe.skip;
const { routedEffortFor, summarizeRouteLog, logTurn, routeLogPath, readRouteLog, turnEntry, routedEffortLabel, routeResultText, routedEffortSuffix, RouteTool, routeRefusal, routedEffort, routeEvent, MAIN_ONLY, recordMainLoopUsage, mainLoopTotals } = present ? await import(`${SRC}/meow-route.js`) : {};

const run = (events, state = null) => events.reduce(routedEffortFor, state);

suite("routedEffortFor: only a new user turn clears the routed effort", () => {
  test("a route sets it; tool results and queued input keep it; the next user turn clears it", () => {
    let s = routedEffortFor(null, { type: "route", effort: "high" });
    expect(s).toBe("high");
    s = routedEffortFor(s, { type: "tool_result" });
    expect(s).toBe("high");
    s = routedEffortFor(s, { type: "queued_user_input" });
    expect(s).toBe("high");
    s = routedEffortFor(s, { type: "user_turn" });
    expect(s).toBeNull();
  });
  test("a later route replaces the earlier one", () => {
    expect(run([{ type: "route", effort: "high" }, { type: "tool_result" }, { type: "route", effort: "low" }])).toBe("low");
  });
  test("nothing routed: every event leaves it unset", () => {
    for (const type of ["user_turn", "queued_user_input", "tool_result"]) expect(routedEffortFor(null, { type })).toBeNull();
  });
  test("unknown events and a route without a level change nothing", () => {
    expect(run([{ type: "route", effort: "medium" }, { type: "something_else" }, { type: "route" }, undefined])).toBe("medium");
  });
  test("pure: the same input gives the same output and nothing is kept between calls", () => {
    expect(routedEffortFor("xhigh", { type: "tool_result" })).toBe("xhigh");
    expect(routedEffortFor(null, { type: "tool_result" })).toBeNull();
    expect(routedEffortFor("xhigh", { type: "tool_result" })).toBe("xhigh");
  });
});

// 3 routed and 3 unrouted turns; costs are binary fractions, so the sums and averages are exact
const FIXTURE = [
  { baselineEffort: "medium", routedEfforts: ["high"], reasons: ["a hard debugging step"], costUsd: 0.5, elapsedMs: 30000 },
  { baselineEffort: "medium", routedEfforts: ["low"], reasons: ["a lookup"], costUsd: 0.25, elapsedMs: 6000 },
  { baselineEffort: "medium", routedEfforts: ["high", "low"], reasons: ["design", "cleanup"], costUsd: 0.75, elapsedMs: 24000 },
  { baselineEffort: "medium", routedEfforts: [], reasons: [], costUsd: 0.125, elapsedMs: 10000 },
  { baselineEffort: "medium", routedEfforts: [], reasons: [], costUsd: 0.25, elapsedMs: 20000 },
  { baselineEffort: "low", routedEfforts: [], reasons: [], costUsd: 0.375, elapsedMs: 3000 },
].map((e, i) => ({ time: `2026-10-21T10:0${i}:00.000Z`, sessionId: "s1", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, ...e }));

suite("summarizeRouteLog", () => {
  test("routed against unrouted turns, with exact averages", () => {
    const s = summarizeRouteLog(FIXTURE);
    expect(s.routed).toEqual({ turns: 3, avgCostUsd: 0.5, avgElapsedMs: 20000 });
    expect(s.unrouted).toEqual({ turns: 3, avgCostUsd: 0.25, avgElapsedMs: 11000 });
  });
  test("turns by level: a routed turn counts at the highest level it routed to, an unrouted one at its baseline", () => {
    expect(summarizeRouteLog(FIXTURE).byLevel).toEqual({
      high: { turns: 2, costUsd: 1.25, elapsedMs: 54000 },
      low: { turns: 2, costUsd: 0.625, elapsedMs: 9000 },
      medium: { turns: 2, costUsd: 0.375, elapsedMs: 30000 },
    });
  });
  test("an empty log, and lines that aren't entries", () => {
    const empty = { byLevel: {}, routed: { turns: 0, avgCostUsd: null, avgElapsedMs: null }, unrouted: { turns: 0, avgCostUsd: null, avgElapsedMs: null } };
    expect(summarizeRouteLog([])).toEqual(empty);
    expect(summarizeRouteLog([null, 3, "x"])).toEqual(empty);
  });
  test("a turn without a known baseline counts as default", () => {
    expect(summarizeRouteLog([{ baselineEffort: null, routedEfforts: [], costUsd: 0.5, elapsedMs: 1000 }]).byLevel).toEqual({ default: { turns: 1, costUsd: 0.5, elapsedMs: 1000 } });
  });
});

suite("logTurn", () => {
  test("appends one JSON line per turn under ~/.claude/meowcode without CLAUDE_CONFIG_DIR, creating the directory", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "route-log-"));
    const before = process.env.HOME, beforeConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const file = routeLogPath();
      expect(file).toBe(path.join(home, ".claude", "meowcode", "route-log.jsonl"));
      expect(fs.existsSync(path.dirname(file))).toBe(false);
      expect(logTurn(FIXTURE[0])).toBe(true);
      expect(logTurn(FIXTURE[3])).toBe(true);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      expect(lines.at(-1)).toBe(""); // each line ends with a newline
      expect(lines.slice(0, -1).map((l) => JSON.parse(l))).toEqual([FIXTURE[0], FIXTURE[3]]);
      expect(readRouteLog()).toEqual([FIXTURE[0], FIXTURE[3]]);
    } finally {
      process.env.HOME = before;
      if (beforeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = beforeConfig;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  test("goes in the session's config directory when CLAUDE_CONFIG_DIR names one", () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = "/x/meowcode/config";
    try {
      expect(routeLogPath()).toBe(path.join("/x/meowcode/config", "meowcode", "route-log.jsonl"));
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });
  test("a failed append returns false instead of throwing", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "route-log-"));
    const before = process.env.HOME, beforeConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      fs.writeFileSync(path.join(home, ".claude"), "a file where the directory should be");
      expect(logTurn(FIXTURE[0])).toBe(false);
      expect(readRouteLog()).toEqual([]);
    } finally {
      process.env.HOME = before;
      if (beforeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = beforeConfig;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  test("readRouteLog skips lines that don't parse", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "route-log-"));
    const before = process.env.HOME, beforeConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      fs.mkdirSync(path.dirname(routeLogPath()), { recursive: true });
      fs.writeFileSync(routeLogPath(), `${JSON.stringify(FIXTURE[1])}\n{"cut off\n\n`);
      expect(readRouteLog()).toEqual([FIXTURE[1]]);
    } finally {
      process.env.HOME = before;
      if (beforeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = beforeConfig;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

suite("turnEntry: a turn's line from the cost tracker's totals at its start and end", () => {
  const start = { costUsd: 1.5, inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 };
  const end = { costUsd: 1.75, inputTokens: 130, outputTokens: 90, cacheReadTokens: 3000, cacheWriteTokens: 260 };
  test("the spec's fields, in order, with the turn's own usage", () => {
    const e = turnEntry({ startedAt: Date.parse("2026-10-21T10:00:00.000Z"), endedAt: Date.parse("2026-10-21T10:00:12.500Z"), sessionId: "s1", baselineEffort: "medium", routes: [{ effort: "high", reason: "hard" }], start, end });
    expect(Object.keys(e)).toEqual(["time", "sessionId", "baselineEffort", "routedEfforts", "reasons", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd", "elapsedMs"]);
    expect(e).toEqual({ time: "2026-10-21T10:00:00.000Z", sessionId: "s1", baselineEffort: "medium", routedEfforts: ["high"], reasons: ["hard"], inputTokens: 30, outputTokens: 40, cacheReadTokens: 2000, cacheWriteTokens: 60, costUsd: 0.25, elapsedMs: 12500 });
  });
  test("totals that went down (a cleared ledger) give 0, not a negative", () => {
    const e = turnEntry({ startedAt: 0, endedAt: 5, sessionId: "s1", baselineEffort: null, routes: [], start: end, end: start });
    expect([e.inputTokens, e.outputTokens, e.cacheReadTokens, e.cacheWriteTokens, e.costUsd]).toEqual([0, 0, 0, 0, 0]);
    expect(e.routedEfforts).toEqual([]);
    expect(e.baselineEffort).toBeNull();
  });
});

suite("the main loop's own usage: what a turn's line counts", () => {
  test("each main-loop request adds its usage and cost; bad values add nothing", () => {
    const before = mainLoopTotals();
    recordMainLoopUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 }, 0.01);
    recordMainLoopUsage({ input_tokens: 3, output_tokens: NaN }, undefined);
    recordMainLoopUsage(null, "x");
    const after = mainLoopTotals();
    const e = turnEntry({ startedAt: 0, endedAt: 1, sessionId: "s", baselineEffort: "medium", routes: [], start: before, end: after });
    expect([e.inputTokens, e.outputTokens, e.cacheReadTokens, e.cacheWriteTokens, e.costUsd]).toEqual([13, 5, 100, 7, 0.01]);
  });
  test("the totals handed out are a copy", () => {
    const t = mainLoopTotals();
    t.inputTokens += 1e9;
    expect(mainLoopTotals().inputTokens).not.toBe(t.inputTokens);
  });
});

suite("display", () => {
  const icon = (l) => ({ low: "○", medium: "◐", high: "●", xhigh: "◉" })[l];
  test("the footer label while a routed level is in force", () => {
    expect(routedEffortLabel("◐ medium · /effort", "medium", "high", false, icon)).toBe("◐ medium → ● high (routed)");
  });
  test("the screen reader form", () => {
    expect(routedEffortLabel("effort: medium · /effort", "medium", "high", true, icon)).toBe("effort: medium → effort: high (routed)");
  });
  test("nothing routed, or no effort shown: upstream's label is kept", () => {
    expect(routedEffortLabel("◐ medium · /effort", "medium", null, false, icon)).toBe("◐ medium · /effort");
    expect(routedEffortLabel(undefined, undefined, "high", false, icon)).toBeUndefined();
  });
  test("the spinner's effort suffix while routed", () => {
    expect(routedEffortSuffix(" with low effort", "low")).toBe(" with low effort (routed)");
    expect(routedEffortSuffix(" with high effort", null)).toBe(" with high effort");
    expect(routedEffortSuffix("", "low")).toBe("");
  });
  test("the tool result", () => {
    expect(routeResultText({ effort: "high", baseline: "medium", notes: [] })).toBe("effort now: high (routed from medium)");
    expect(routeResultText({ effort: "medium", baseline: "low", notes: ["effort capped from xhigh"] })).toBe("effort now: medium (routed from low, effort capped from xhigh)");
    expect(routeResultText({ effort: "low", baseline: null, notes: [] })).toBe("effort now: low (routed from default)");
  });
});

const cmdPresent = fs.existsSync(`${SRC}/commands/route-command.js`);
const { routeStatsText, call: routeCall } = cmdPresent ? await import(`${SRC}/commands/route-command.js`) : {};

(cmdPresent ? describe : describe.skip)("/route stats", () => {
  test("a missing or empty log is one line", () => {
    expect(routeStatsText([], { on: true, file: "~/.claude/meowcode/route-log.jsonl" })).toBe("Self-routing: no turns logged yet (~/.claude/meowcode/route-log.jsonl).");
    expect(routeStatsText([], { on: false, file: "~/x.jsonl" })).toBe("Self-routing: no turns logged yet (~/x.jsonl). Turn it on in /config: Self-routing (experimental).");
  });
  test("the table: levels in order, then routed against unrouted, per turn", () => {
    expect(routeStatsText(FIXTURE, { on: true, file: "~/log.jsonl" }).split("\n")).toEqual([
      "Self-routing (on): 6 turns in ~/log.jsonl",
      "",
      "level      turns  cost/turn  time/turn",
      "low            2    $0.3125       4.5s",
      "medium         2    $0.1875      15.0s",
      "high           2    $0.6250      27.0s",
      "",
      "routed         3    $0.5000      20.0s",
      "unrouted       3    $0.2500      11.0s",
    ]);
  });
  test("a group without turns shows dashes; long times in minutes", () => {
    const lines = routeStatsText([{ baselineEffort: "xhigh", routedEfforts: [], costUsd: 2, elapsedMs: 150000 }, { baselineEffort: null, routedEfforts: [], costUsd: 1, elapsedMs: 500 }], { on: false, file: "f" }).split("\n");
    expect(lines).toEqual([
      "Self-routing (off): 2 turns in f",
      "",
      "level      turns  cost/turn  time/turn",
      "xhigh          1    $2.0000     2m 30s",
      "default        1    $1.0000       0.5s",
      "",
      "routed         0          –          –",
      "unrouted       2    $1.5000     1m 15s",
    ]);
  });
  test("other arguments get the usage line", async () => {
    expect(await routeCall("frobnicate")).toEqual({ type: "text", value: "Usage: /route stats" });
  });
});

suite("Route refuses in call() too (a runner path can skip validateInput)", () => {
  const input = { effort: "low", reason: "a lookup" };
  test("a non-main context: call refuses with the same text and nothing is routed", async () => {
    const ctx = { agentContext: { agentType: "subagent" } };
    expect(routeRefusal(ctx)).toBe(MAIN_ONLY);
    expect(await RouteTool.create(ctx).validateInput(input)).toEqual({ result: false, message: MAIN_ONLY, errorCode: 1 });
    await expect(RouteTool.create(ctx).call(input)).rejects.toThrow(MAIN_ONLY);
    expect(routedEffort()).toBeNull();
  });
  test("under CLAUDE_CODE_EFFORT_LEVEL, call refuses with the env text", async () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    process.env.CLAUDE_CODE_EFFORT_LEVEL = "medium";
    try {
      expect(routeRefusal({})).toBe("effort is set by CLAUDE_CODE_EFFORT_LEVEL");
      await expect(RouteTool.create({}).call(input)).rejects.toThrow("effort is set by CLAUDE_CODE_EFFORT_LEVEL");
      expect(routedEffort()).toBeNull();
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL; else process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
  test("the main session (no agent context, or the main one) may route", () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    try {
      expect(routeRefusal({})).toBeUndefined();
      expect(routeRefusal({ agentContext: { agentType: "main" } })).toBeUndefined();
    } finally {
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
    routeEvent({ type: "user_turn" });
  });
});
