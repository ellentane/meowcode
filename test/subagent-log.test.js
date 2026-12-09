// The subagent launch log (meow-subagent-log.js): its lines, the outcome joined to a launch, and
// the summary /subagents stats shows. meow-subagent-log.js imports upstream modules, so run this
// against a built tree (MEOWCODE_SRC=<the customized tree>).
import "./support/provider-env.js";
import { beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// the tree under test: the one MEOWCODE_SRC names; every case skips without it
const SRC = process.env.MEOWCODE_SRC ? process.env.MEOWCODE_SRC : null;
const present = SRC !== null && fs.existsSync(`${SRC}/meow-subagent-log.js`);
const suite = present ? describe : describe.skip;
const { subagentLogPath, readSubagentLog, launchEntry, outcomeEntry, logSubagentLaunch, logPromptBounce, recordSubagentRequest, recordSubagentSettled, resetSubagentLog, summarizeSubagentLog, median } = present ? await import(`${SRC}/meow-subagent-log.js`) : {};
const cmdPresent = SRC !== null && fs.existsSync(`${SRC}/commands/subagents-command.js`);
const { subagentStatsText, call, CAVEAT } = cmdPresent ? await import(`${SRC}/commands/subagents-command.js`) : {};

// a throwaway config directory for the length of `fn`
function withConfigDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-log-"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    return fn(dir);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const lines = () => readSubagentLog();

suite("where the log goes", () => {
  test("the session's config directory when CLAUDE_CONFIG_DIR names one", () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = "/x/meowcode/config";
    try {
      expect(subagentLogPath()).toBe(path.join("/x/meowcode/config", "meowcode", "subagent-log.jsonl"));
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });
  test("~/.claude without it", () => {
    const before = process.env.CLAUDE_CONFIG_DIR, home = process.env.HOME;
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = "/h";
    try {
      expect(subagentLogPath()).toBe(path.join("/h", ".claude", "meowcode", "subagent-log.jsonl"));
    } finally {
      process.env.HOME = home;
      if (before !== undefined) process.env.CLAUDE_CONFIG_DIR = before;
    }
  });
});

suite("launchEntry", () => {
  const check = { ok: true, notes: ['"be thorough": current models are thorough already'], outcome: "passed", rules: [] };
  test("the model's family, the resolved id, and the check's outcome", () => {
    const e = launchEntry({ agentId: "a1", agentType: "Explore", model: "claude-sonnet-5-5", effort: "medium", context: "fresh", description: "Map the tools", background: true, check, time: Date.UTC(2026, 9, 28) });
    expect(e).toEqual({
      event: "launch", time: "2026-10-28T00:00:00.000Z", sessionId: null, agentId: "a1", agentType: "Explore",
      model: "sonnet", modelId: "claude-sonnet-5-5", effort: "medium", context: "fresh", description: "Map the tools",
      background: true, check: "passed", checkRules: [], checkNotes: check.notes,
    });
  });
  test("a briefing carries its size; another context doesn't", () => {
    expect(launchEntry({ agentId: "a", context: "briefing", briefingTokens: 38000 }).briefingTokens).toBe(38000);
    expect("briefingTokens" in launchEntry({ agentId: "a", context: "fork", briefingTokens: 38000 })).toBe(false);
  });
  test("a model outside the known families stays as it is; none at all is null", () => {
    expect(launchEntry({ agentId: "a", model: "gpt-x" }).model).toBe("gpt-x");
    expect(launchEntry({ agentId: "a" }).model).toBeNull();
  });
  test("warned and repeat verdicts keep their rules", () => {
    expect(launchEntry({ agentId: "a", check: { ok: true, notes: ["x"], outcome: "repeat", rules: ["pressure"] } })).toMatchObject({ check: "repeat", checkRules: ["pressure"] });
    expect(launchEntry({ agentId: "a", check: { ok: true, notes: ["x"], outcome: "warned", rules: ["short"] } })).toMatchObject({ check: "warned", checkRules: ["short"] });
    expect(launchEntry({ agentId: "a" }).check).toBeNull();
  });
});

suite("outcomeEntry", () => {
  const own = { launchedAt: 1000, requests: 3, costUsd: 0.5, costed: 3, inputTokens: 10, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 40 };
  test("the task's own duration, upstream's token figure, and the summed usage and cost", () => {
    const task = { startTime: 1000, endTime: 61000, result: { totalTokens: 9000, totalDurationMs: 59000 }, progress: { tokenCount: 12000 } };
    expect(outcomeEntry({ agentId: "a", status: "completed", task, own, now: Date.UTC(2026, 9, 28) })).toEqual({
      event: "outcome", time: "2026-10-28T00:00:00.000Z", sessionId: null, agentId: "a", status: "completed",
      durationMs: 60000, totalTokens: 12000, requests: 3, inputTokens: 10, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 40, costUsd: 0.5,
    });
  });
  test("without the task: the time since launch, no tokens; without credited cost: no cost", () => {
    const e = outcomeEntry({ agentId: "a", status: "killed", task: undefined, own: { ...own, costed: 0, costUsd: 0 }, now: 5000 });
    expect([e.durationMs, e.totalTokens, "costUsd" in e]).toEqual([4000, null, false]);
  });
  test("a failed task without a result counts its progress", () => {
    expect(outcomeEntry({ agentId: "a", status: "failed", task: { startTime: 0, endTime: 10, progress: { tokenCount: 77 } }, own }).totalTokens).toBe(77);
  });
});

suite("the log in a session", () => {
  beforeEach(() => resetSubagentLog());
  test("a launch, its requests, and its outcome once, joined by agent id", () => withConfigDir((dir) => {
    expect(logSubagentLaunch({ agentId: "a1", agentType: "general-purpose", model: "claude-haiku-5-5", effort: "low", context: "fresh", description: "d", background: true, check: { ok: true, notes: [], outcome: "passed", rules: [] } })).toBe(true);
    recordSubagentRequest({ agentId: "a1" }, { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }, 0.25);
    recordSubagentRequest({ agentId: "a1" }, { input_tokens: 1, output_tokens: 1 }, 0.125);
    recordSubagentRequest({ agentId: "other" }, { input_tokens: 999 }, 9); // not a logged launch
    recordSubagentRequest(undefined, undefined, undefined);
    expect(recordSubagentSettled("a1", "completed", () => ({ startTime: 0, endTime: 2000, result: { totalTokens: 500 } }))).toBe(true);
    expect(recordSubagentSettled("a1", "completed", () => ({}))).toBe(false); // a later run is not the launch
    expect(recordSubagentSettled("never-launched", "failed", () => ({}))).toBe(false);
    const [launch, outcome, ...rest] = lines();
    expect(rest).toEqual([]);
    expect(launch).toMatchObject({ event: "launch", agentId: "a1", model: "haiku", effort: "low" });
    expect(outcome).toMatchObject({ event: "outcome", agentId: "a1", status: "completed", durationMs: 2000, totalTokens: 500, requests: 2, inputTokens: 6, outputTokens: 8, cacheReadTokens: 100, cacheWriteTokens: 20, costUsd: 0.375 });
    expect(fs.existsSync(path.join(dir, "meowcode", "subagent-log.jsonl"))).toBe(true);
  }));
  test("a launch without an id is not logged", () => withConfigDir(() => {
    expect(logSubagentLaunch({ agentType: "x" })).toBe(false);
    expect(lines()).toEqual([]);
  }));
  test("a bounce: only a failed verdict, once however often the call is validated", () => withConfigDir(() => {
    const verdict = { ok: false, message: "m", notes: [], outcome: "bounced", rules: ["short", "pressure"] };
    expect(logPromptBounce({ description: "d", check: verdict })).toBe(true);
    expect(logPromptBounce({ description: "d", check: verdict })).toBe(false);
    expect(logPromptBounce({ description: "d", check: { ok: true, notes: [], outcome: "passed", rules: [] } })).toBe(false);
    expect(logPromptBounce({ description: "d" })).toBe(false);
    const all = lines();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ event: "bounce", description: "d", rules: ["short", "pressure"] });
  }));
  test("nothing throws: an unwritable log, a task that can't be read, odd input", () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-log-"));
    fs.writeFileSync(path.join(dir, "meowcode"), "a file where the directory should be");
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      expect(logSubagentLaunch({ agentId: "a2" })).toBe(false);
      expect(recordSubagentSettled("a2", "failed", () => { throw Error("gone"); })).toBe(false);
      expect(logPromptBounce({ check: { ok: false } })).toBe(false);
      expect(() => recordSubagentRequest({ agentId: "a2" }, null, NaN)).not.toThrow();
      expect(logSubagentLaunch(undefined)).toBe(false);
      expect(readSubagentLog()).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a settle whose task read throws still logs the outcome", () => withConfigDir(() => {
    logSubagentLaunch({ agentId: "a3" });
    expect(recordSubagentSettled("a3", "killed", () => { throw Error("gone"); })).toBe(true);
    expect(lines()[1]).toMatchObject({ event: "outcome", status: "killed", totalTokens: null });
  }));
  test("readSubagentLog skips lines that don't parse", () => withConfigDir(() => {
    fs.mkdirSync(path.dirname(subagentLogPath()), { recursive: true });
    fs.writeFileSync(subagentLogPath(), `{"event":"bounce","rules":["short"]}\n{"cut off\n\n3\n`);
    expect(readSubagentLog()).toEqual([{ event: "bounce", rules: ["short"] }]);
  }));
});

// 6 launches, 5 of them settled; costs are binary fractions, so the medians are exact
const L = (agentId, model, effort, context, extra = {}) => ({ event: "launch", agentId, model, effort, context, check: "passed", ...extra });
const O = (agentId, status, durationMs, totalTokens, costUsd) => ({ event: "outcome", agentId, status, durationMs, totalTokens, ...(costUsd !== undefined && { costUsd }) });
const FIXTURE = [
  L("1", "sonnet", "medium", "fresh"),
  L("2", "haiku", "low", "fresh"),
  L("3", "sonnet", "medium", "briefing", { briefingTokens: 30000 }),
  L("4", "haiku", "low", "fork"),
  L("5", "opus", "high", "fresh", { check: "off" }),
  L("6", "sonnet", "medium", "fresh", { check: "repeat" }),
  { event: "bounce", rules: ["pressure"] },
  { event: "bounce", rules: ["short", "pressure"] },
  O("1", "completed", 40000, 50000, 0.5),
  O("2", "completed", 8000, 12000, 0.0625),
  O("3", "failed", 20000, 30000, 0.25),
  O("4", "completed", 4000, 10000),
  O("6", "completed", 60000, 70000, 0.75),
  O("6", "completed", 1, 1, 100), // a later settle of the same agent: ignored
  null, 3, "x",
];

suite("summarizeSubagentLog", () => {
  const s = present ? summarizeSubagentLog(FIXTURE) : null;   // a skipped suite still runs its body
  test("launches by model and effort, in the guide's order, joined to their first outcome", () => {
    expect(s.byChoice.map((r) => [r.model, r.effort, r.launches, r.ended, r.completed, r.completionRate])).toEqual([
      ["haiku", "low", 2, 2, 2, 1],
      ["sonnet", "medium", 3, 3, 2, 2 / 3],
      ["opus", "high", 1, 0, 0, null],
    ]);
    const sonnet = s.byChoice[1];
    expect([sonnet.medianDurationMs, sonnet.medianTokens, sonnet.medianCostUsd, sonnet.costKnown, sonnet.failed]).toEqual([40000, 50000, 0.5, 3, 1]);
    const haiku = s.byChoice[0];
    expect([haiku.medianDurationMs, haiku.medianTokens, haiku.medianCostUsd, haiku.costKnown]).toEqual([6000, 11000, 0.0625, 1]);
  });
  test("launches by context path", () => {
    expect(s.byContext.map((r) => [r.context, r.launches, r.completed, r.ended])).toEqual([["fresh", 4, 3, 3], ["briefing", 1, 0, 1], ["fork", 1, 1, 1]]);
  });
  test("bounces by rule; the rate is over the calls the check judged", () => {
    expect(s.bounces).toEqual({ total: 2, byRule: { pressure: 2, short: 1 }, calls: 7, rate: 2 / 7 });
  });
  test("launches still without an outcome", () => {
    expect([s.launches, s.open]).toEqual([6, 1]);
  });
  test("an empty log", () => {
    expect(summarizeSubagentLog([])).toEqual({ launches: 0, open: 0, total: { launches: 0, ended: 0, completed: 0, failed: 0, killed: 0, completionRate: null, medianDurationMs: null, medianTokens: null, medianCostUsd: null, costKnown: 0 }, byChoice: [], byContext: [], bounces: { total: 0, byRule: {}, calls: 0, rate: null } });
  });
  test("median", () => {
    expect([median([]), median([3]), median([4, 1, 3]), median([1, 2, 3, 10]), median([null, 2, undefined])]).toEqual([null, 3, 3, 2.5, 2]);
  });
  test("a launch without a model or effort", () => {
    expect(summarizeSubagentLog([{ event: "launch", agentId: "z" }]).byChoice.map((r) => [r.model, r.effort])).toEqual([["inherited", "default"]]);
  });
});

(cmdPresent ? describe : describe.skip)("/subagents stats", () => {
  test("nothing logged is one line", () => {
    expect(subagentStatsText([], { file: "~/.claude/meowcode/subagent-log.jsonl" })).toBe("Subagents: nothing logged yet (~/.claude/meowcode/subagent-log.jsonl).");
  });
  test("the tables, the bounces and the caveat", () => {
    expect(subagentStatsText(FIXTURE, { file: "~/log.jsonl" })).toBe([
      "Subagents: 6 launches, 2 bounced, in ~/log.jsonl",
      CAVEAT,
      "",
      "model   effort launches   done     time   tokens       cost",
      "haiku   low           2   100%     6.0s      11k    $0.0625",
      "sonnet  medium        3    67%    40.0s      50k    $0.5000",
      "opus    high          1      -        -        -          -",
      "",
      "context  launches   done     time   tokens       cost",
      "fresh           4   100%    40.0s      50k    $0.5000",
      "briefing        1     0%    20.0s      30k    $0.2500",
      "fork            1   100%     4.0s      10k          -",
      "",
      "prompt check: 2 of 7 checked calls bounced (29%)",
      "  pressure        2",
      "  short           1",
      "",
      "1 launch has no logged outcome (still running, or the session ended first).",
    ].join("\n"));
  });
  test("the caveat says the rows are not a controlled comparison", () => {
    expect(CAVEAT).toContain("not a controlled comparison");
  });
  test("only bounces so far", () => {
    expect(subagentStatsText([{ event: "bounce", rules: ["short"] }], { file: "f" })).toBe([
      "Subagents: 0 launches, 1 bounced, in f", CAVEAT, "", "prompt check: 1 of 1 checked call bounced (100%)", "  short           1",
    ].join("\n"));
  });
  test("other arguments get the usage line; stats and nothing read the log", async () => {
    expect(await call("nope")).toEqual({ type: "text", value: "Usage: /subagents stats" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-log-"));
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      expect((await call("stats")).value).toBe(`Subagents: nothing logged yet (${path.join(dir, "meowcode", "subagent-log.jsonl")}).`);
      expect((await call("")).value).toStartWith("Subagents: nothing logged yet (");
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
