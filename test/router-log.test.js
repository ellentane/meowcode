import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  monthSpend,
  readRouterLog,
  readSelfRoutingLog,
  routerLogDir,
  routerLogPath,
  stepRecord,
  turnRecord,
  writeRecord,
} from "../customize/added/src/meow-router-log.js";

// Every test runs against its own temp config dir and home, restored afterwards.
let dir, home, saved;
beforeEach(() => {
  saved = { config: process.env.CLAUDE_CONFIG_DIR, home: process.env.HOME };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-log-config-"));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "router-log-home-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of [["CLAUDE_CONFIG_DIR", saved.config], ["HOME", saved.home]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  for (const d of [dir, home]) {
    try { fs.chmodSync(d, 0o700); } catch {}
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const lines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);

describe("router log", () => {
  test("writes to the month's file and reads it back", () => {
    expect(routerLogDir()).toBe(path.join(dir, "meowcode", "router"));
    expect(routerLogPath(new Date("2026-11-23T10:00:00Z"))).toBe(path.join(dir, "meowcode", "router", "router-2026-11.jsonl"));
    expect(routerLogPath(new Date("2027-01-02T00:00:00Z"))).toMatch(/router-2027-01\.jsonl$/);

    const time = new Date().toISOString();
    expect(writeRecord({ type: "signal", session: "s1", turn: "t1", kind: "correction", severity: 2, costUsd: 0.0002, time })).toBe(true);
    expect(writeRecord({ type: "session", session: "s1", event: "pause", mode: "on", reason: "failures" })).toBe(true);

    const file = routerLogPath();
    expect(lines(file)).toHaveLength(2);
    const read = readRouterLog();
    expect(read).toHaveLength(2);
    expect(read[0]).toEqual({ v: 1, type: "signal", session: "s1", turn: "t1", kind: "correction", severity: 2, costUsd: 0.0002, time });
    // the writer fills in v and time when the record has none
    expect(read[1].v).toBe(1);
    expect(Number.isFinite(Date.parse(read[1].time))).toBe(true);
    expect(read[1]).toMatchObject({ type: "session", event: "pause", mode: "on", reason: "failures" });
  });

  test("reads across months by range", () => {
    const at = (iso, n) => writeRecord({ type: "signal", session: "s", turn: `t${n}`, kind: "other", severity: null, costUsd: 0, time: iso });
    at("2026-09-30T23:59:00Z", 1);
    at("2026-10-05T12:00:00Z", 2);
    at("2026-10-28T12:00:00Z", 3);
    at("2026-11-02T12:00:00Z", 4);
    const r = path.join(dir, "meowcode", "router");
    expect(fs.readdirSync(r).sort()).toEqual(["router-2026-09.jsonl", "router-2026-10.jsonl", "router-2026-11.jsonl"]);

    const turns = (o) => readRouterLog(o).map((x) => x.turn);
    expect(turns()).toEqual(["t1", "t2", "t3", "t4"]);
    expect(turns({ since: Date.parse("2026-10-01T00:00:00Z") })).toEqual(["t2", "t3", "t4"]);
    expect(turns({ since: Date.parse("2026-10-10T00:00:00Z"), until: Date.parse("2026-11-01T00:00:00Z") })).toEqual(["t3"]);
    expect(turns({ until: Date.parse("2026-10-06T00:00:00Z") })).toEqual(["t1", "t2"]);
    // Dates work as bounds too
    expect(turns({ since: new Date("2026-11-01T00:00:00Z") })).toEqual(["t4"]);
    expect(turns({ since: Date.parse("2027-01-01T00:00:00Z") })).toEqual([]);
  });

  test("skips broken lines", () => {
    const time = new Date().toISOString();
    writeRecord({ type: "signal", session: "s", turn: "a", kind: "other", costUsd: 0, time });
    const file = routerLogPath();
    // a torn line from a concurrent writer, a non-object, a record without a time and garbage
    fs.appendFileSync(file, '{"v":1,"type":"step","ti\n42\n{"v":1,"type":"signal"}\nnot json\n\n');
    writeRecord({ type: "signal", session: "s", turn: "b", kind: "other", costUsd: 0, time });
    // a file of another name in the dir is not a month's log
    fs.writeFileSync(path.join(routerLogDir(), "notes.txt"), "hello\n");
    expect(readRouterLog().map((x) => x.turn)).toEqual(["a", "b"]);
  });

  test("never throws when the dir is not writable", () => {
    fs.chmodSync(dir, 0o500);
    let result;
    expect(() => { result = writeRecord({ type: "signal", session: "s", turn: "t", kind: "other", costUsd: 0 }); }).not.toThrow();
    expect(result).toBe(false);
    expect(fs.existsSync(path.join(dir, "meowcode"))).toBe(false);
    expect(readRouterLog()).toEqual([]);

    // a config path that is a file, and records that can't be written, fail the same way
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, "plain-file");
    fs.writeFileSync(file, "");
    process.env.CLAUDE_CONFIG_DIR = file;
    expect(writeRecord({ type: "signal", session: "s" })).toBe(false);
    process.env.CLAUDE_CONFIG_DIR = dir;
    expect(writeRecord(null)).toBe(false);
    expect(writeRecord("step")).toBe(false);
    const cyclic = { type: "step" };
    cyclic.self = cyclic;
    expect(writeRecord(cyclic)).toBe(false);
    expect(writeRecord({ type: "step", big: 1n })).toBe(false);
  });

  test("creates the dir 0700 and the file 0600", () => {
    expect(writeRecord({ type: "signal", session: "s", turn: "t", kind: "other", costUsd: 0 })).toBe(true);
    expect(fs.statSync(routerLogDir()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(routerLogPath()).mode & 0o777).toBe(0o600);
  });

  test("keeps every line under 4 KB", () => {
    const long = "word ".repeat(2000);
    expect(writeRecord({ type: "session", session: "s", event: "mode", mode: "on", reason: long, extra: long, tools: Array.from({ length: 500 }, (_, i) => `Tool${i}`) })).toBe(true);
    const [line] = lines(routerLogPath());
    expect(Buffer.byteLength(line, "utf8")).toBeLessThan(4096);
    const rec = JSON.parse(line);
    expect(rec).toMatchObject({ v: 1, type: "session", session: "s", event: "mode", mode: "on" });
    expect(rec.reason.startsWith("word word")).toBe(true);
  });

  test("redacts paths and long tokens in reasons and notes", () => {
    const reason = "edit src/app/main.ts after C:\\work\\x failed; token sk_live_abcdefghijklmnopqrstuv ok";
    const note = "should read ../config.json and abcdefghij-klmnopqrstu first";
    writeRecord({ type: "session", session: "s", event: "mode", mode: "on", reason });
    writeRecord({ type: "audit", session: "s", turn: "t", step: 0, requestId: "req_0123456789abcdefghijklmnop", verdict: "too low", better: "high", confidence: 0.8, note, auditModel: "claude-opus-5-5", costUsd: 0.01 });
    writeRecord(stepRecord({ session: "s", turn: "t", step: 1, decision: { at: "step", level: "low", confidence: 0.9, kind: "read", reason: "read /etc/hosts quickly" } }));

    const [session, audit, step] = readRouterLog();
    expect(session.reason).toBe("edit [redacted] after [redacted] failed; token [redacted] ok");
    expect(audit.note).toBe("should read [redacted] and [redacted] first");
    expect(step.decision.reason).toBe("read [redacted] quickly");
    // pointers into the transcript are not model text and stay whole
    expect(audit.requestId).toBe("req_0123456789abcdefghijklmnop");
    // short words, hyphenated phrases and a 19-character run stay
    writeRecord({ type: "session", session: "s", event: "mode", mode: "on", reason: "a well-known follow-up fix abcdefghijklmnopqrs" });
    expect(readRouterLog().at(-1).reason).toBe("a well-known follow-up fix abcdefghijklmnopqrs");

    // a long token straddling the 120-char cut is redacted whole before the cut, not cut short
    // below the 20-character rule and kept
    const token = "abcdefghijklmnopqrstuvwxyz0123";
    const straddle = "a".repeat(10) + " " + "word ".repeat(18) + " ".repeat(4) + token + " tail";
    expect(straddle.indexOf(token)).toBe(105);
    const cut = stepRecord({ decision: { reason: straddle } }).decision.reason;
    expect(cut.length).toBeLessThanOrEqual(120);
    expect(cut).toContain("[redacted]");
    expect(cut).not.toContain("abcdefghijklmno");
  });

  test("reads the self-routing log as its own period", () => {
    const old = path.join(dir, "meowcode", "route-log.jsonl");
    fs.mkdirSync(path.dirname(old), { recursive: true });
    const base = { sessionId: "s1", baselineEffort: "high", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, costUsd: 0.01, elapsedMs: 900, noopRoutes: 0 };
    const current = { ...base, time: "2026-08-01T10:00:00.000Z", routedEfforts: ["low"], reasons: ["just reading"], model: "claude-opus-5-5", carriedEffort: null, requestEfforts: { low: 2 } };
    const olderCarried = { ...base, time: "2026-07-01T10:00:00.000Z", routedEfforts: ["xhigh", "low"], reasons: ["carried over from the previous turn", "reading"] };
    const olderOwn = { ...base, time: "2026-07-02T10:00:00.000Z", routedEfforts: ["xhigh"], reasons: ["design work"] };
    fs.writeFileSync(old, [current, olderCarried, "{torn", olderOwn].map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + "\n");
    // the upstream default dir's log is read too
    const upstream = path.join(home, ".claude", "meowcode", "route-log.jsonl");
    fs.mkdirSync(path.dirname(upstream), { recursive: true });
    fs.writeFileSync(upstream, JSON.stringify({ ...base, time: "2026-06-01T10:00:00.000Z", routedEfforts: [], reasons: [] }) + "\n");

    const got = readSelfRoutingLog();
    expect(got).toHaveLength(4);
    for (const e of got) expect(e).toMatchObject({ type: "turn", period: "self-routing" });
    expect(got[0]).toEqual({ type: "turn", period: "self-routing", ...current });
    expect(got[1]).toMatchObject({ carriedEffort: "xhigh", routedEfforts: ["low"], reasons: ["reading"] });
    expect(got[2]).toMatchObject({ carriedEffort: null, routedEfforts: ["xhigh"], reasons: ["design work"] });
    expect(got[3]).toMatchObject({ time: "2026-06-01T10:00:00.000Z", routedEfforts: [] });

    // the same file is not read twice when the config dir is ~/.claude
    process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
    expect(readSelfRoutingLog()).toHaveLength(1);
    // no log at all is empty
    process.env.HOME = dir;
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, "nowhere");
    expect(readSelfRoutingLog()).toEqual([]);
  });

  // The Records keys of the plan's Global Constraints plus the four common ones. Unknown fields
  // are null, lists [] (caps, tools) and maps {} (a turn's levels and wouldHave).
  const COMMON = ["v", "type", "time", "session"];
  const STEP_KEYS = [
    ...COMMON,
    "turn", "step", "model", "provider", "mode",
    "baseline", "caps", "ceiling", "level", "why", "standDown",
    "decision", "wouldHave", "kind", "switched", "switchWhy", "line", "routerCostUsd",
    "usage", "costUsd", "outputCostUsd", "ms", "ttftMs", "thinkingMs", "requestId", "messageUuid",
    "tools", "outcome", "audit",
  ];
  const TURN_KEYS = [
    ...COMMON,
    "turn", "human", "start", "end", "steps", "levels", "wouldHave", "switches", "down", "up",
    "mainCostUsd", "routerCostUsd", "ms", "interrupted", "failedChecks", "redo",
  ];
  const DECISION_KEYS = ["at", "level", "confidence", "kind", "reason", "routerModel", "latencyMs", "ready", "tokens", "costUsd"];

  test("step and turn records carry exactly the record fields", () => {
    const emptyStep = stepRecord({});
    expect(Object.keys(emptyStep).sort()).toEqual([...STEP_KEYS].sort());
    expect(emptyStep).toMatchObject({ v: 1, type: "step", caps: [], tools: [], decision: null, usage: null, standDown: null });
    for (const k of STEP_KEYS) if (!["v", "type", "caps", "tools"].includes(k)) expect(emptyStep[k]).toBeNull();

    const full = stepRecord({
      time: "2026-11-23T10:00:00.000Z", session: "s1", turn: "t1", step: 2, model: "claude-opus-5-5", provider: "anthropic", mode: "on",
      baseline: "high", caps: ["low", "medium", "high", "xhigh"], ceiling: "xhigh", level: "medium", why: "router", standDown: null,
      decision: { at: "step", level: "medium", confidence: 0.84, kind: "read", reason: "word ".repeat(60), routerModel: "claude-haiku-5-5", latencyMs: 640, ready: true, tokens: { input: 2800, output: 30, cacheRead: 1200, junk: 1 }, costUsd: 0.0004, extra: "dropped" },
      wouldHave: null, kind: "read", switched: true, switchWhy: "held-raise", line: true, routerCostUsd: 0.0004,
      usage: { input: 10, output: 400, cacheRead: 90000, cacheWrite: 500 }, costUsd: 0.09, outputCostUsd: 0.02, ms: 8000, ttftMs: 1200, thinkingMs: 3000,
      requestId: "req_1", messageUuid: "uuid-1", tools: ["Read", "Grep"], outcome: "ok", audit: false,
      prompt: "never stored", digest: "never stored",
    });
    expect(Object.keys(full).sort()).toEqual([...STEP_KEYS].sort());
    expect(Object.keys(full.decision).sort()).toEqual([...DECISION_KEYS].sort());
    expect(full.decision.reason).toHaveLength(120);
    expect(full.decision.tokens).toEqual({ input: 2800, output: 30, cacheRead: 1200 });
    expect(full.usage).toEqual({ input: 10, output: 400, cacheRead: 90000, cacheWrite: 500 });
    expect(full).toMatchObject({ session: "s1", step: 2, provider: "anthropic", mode: "on", why: "router", level: "medium", tools: ["Read", "Grep"], outcome: "ok", audit: false, switched: true, switchWhy: "held-raise" });
    // values outside their enumerations are unknown
    const bad = stepRecord({ mode: "sideways", why: "vibes", standDown: "nap", outcome: "meh", step: "two", caps: "high", tools: [1, "Bash"], switchWhy: "hunch" });
    expect(bad).toMatchObject({ mode: null, why: null, standDown: null, outcome: null, step: null, caps: [], tools: ["Bash"], switchWhy: null });
    expect(stepRecord({ standDown: "budget", why: "stood-down", outcome: "test-fail" })).toMatchObject({ standDown: "budget", why: "stood-down", outcome: "test-fail" });

    const emptyTurn = turnRecord({});
    expect(Object.keys(emptyTurn).sort()).toEqual([...TURN_KEYS].sort());
    expect(emptyTurn).toMatchObject({ v: 1, type: "turn", levels: {}, wouldHave: {} });
    for (const k of TURN_KEYS) if (!["v", "type", "levels", "wouldHave"].includes(k)) expect(emptyTurn[k]).toBeNull();
    const turn = turnRecord({ session: "s1", turn: "t1", human: true, start: "2026-11-23T10:00:00.000Z", end: "2026-11-23T10:02:00.000Z", steps: 5, levels: { high: 3, low: 2, bad: "x" }, wouldHave: { medium: 5 }, switches: 2, down: true, up: false, mainCostUsd: 0.4, routerCostUsd: 0.002, ms: 120000, interrupted: false, failedChecks: 1, redo: 0, other: "dropped" });
    expect(Object.keys(turn).sort()).toEqual([...TURN_KEYS].sort());
    expect(turn).toMatchObject({ levels: { high: 3, low: 2 }, wouldHave: { medium: 5 }, human: true, steps: 5, interrupted: false, redo: 0 });
    expect(turn).toMatchObject({ start: "2026-11-23T10:00:00.000Z", end: "2026-11-23T10:02:00.000Z", down: true, up: false });
    // start and end are ISO times: epoch ms are converted and an unparseable string is unknown
    const ms = Date.parse("2026-11-23T10:00:00.000Z");
    expect(turnRecord({ start: ms, end: ms + 1500 })).toMatchObject({ start: "2026-11-23T10:00:00.000Z", end: "2026-11-23T10:00:01.500Z" });
    expect(turnRecord({ start: "yesterday-ish", end: Infinity })).toMatchObject({ start: null, end: null });
    // redo is a count; a flag is not one. down and up are flags; a count is not one.
    expect(turnRecord({ redo: 2 }).redo).toBe(2);
    expect(turnRecord({ redo: true }).redo).toBeNull();
    expect(turnRecord({ down: 1, up: 0 })).toMatchObject({ down: null, up: null });
  });

  test("stepRecord keeps provider", () => {
    for (const p of ["anthropic", "openai", "google", "fake"]) expect(stepRecord({ provider: p }).provider).toBe(p);
    expect(stepRecord({ provider: "x" }).provider).toBeNull();
    expect(stepRecord({ provider: "OpenAI" }).provider).toBeNull();
    expect(stepRecord({ provider: 1 }).provider).toBeNull();
    expect(stepRecord({}).provider).toBeNull();
  });

  test("sums the month's router and audit spend", () => {
    const records = [
      { type: "step", time: "2026-11-02T10:00:00.000Z", routerCostUsd: 0.001 },
      { type: "step", time: "2026-11-20T10:00:00.000Z", routerCostUsd: 0.002, costUsd: 5 },
      { type: "step", time: "2026-11-21T10:00:00.000Z", routerCostUsd: null },
      { type: "signal", time: "2026-11-22T10:00:00.000Z", costUsd: 0.0002 },
      { type: "audit", time: "2026-11-22T11:00:00.000Z", costUsd: 0.05 },
      { type: "audit", time: "2026-11-23T11:00:00.000Z", costUsd: 0.07 },
      { type: "turn", time: "2026-11-23T11:00:00.000Z", mainCostUsd: 3, routerCostUsd: 0.003 },
      // other months
      { type: "step", time: "2026-10-31T23:59:59.000Z", routerCostUsd: 1 },
      { type: "audit", time: "2026-12-01T00:00:00.000Z", costUsd: 1 },
      { type: "step", time: "not a time", routerCostUsd: 1 },
      null,
    ];
    const at = new Date("2026-11-23T12:00:00Z");
    expect(monthSpend(records, "router", at)).toBeCloseTo(0.0032, 10);
    expect(monthSpend(records, "audit", at)).toBeCloseTo(0.12, 10);
    expect(monthSpend(records, "audit", new Date("2026-12-05T00:00:00Z"))).toBeCloseTo(1, 10);
    expect(monthSpend([], "router", at)).toBe(0);
    expect(monthSpend(records, "other", at)).toBe(0);

    // with what the log holds this month, by default
    writeRecord({ type: "audit", session: "s", costUsd: 0.25 });
    writeRecord(stepRecord({ session: "s", routerCostUsd: 0.5 }));
    expect(monthSpend(readRouterLog(), "audit")).toBeCloseTo(0.25, 10);
    expect(monthSpend(readRouterLog(), "router")).toBeCloseTo(0.5, 10);
  });
});
