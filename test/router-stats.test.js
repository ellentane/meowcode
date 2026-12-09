// The router runtime asks the registry of each request's model, so its reads go to a temp config dir.
import "./support/provider-env.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { call, routeAudit, routeStats } from "../customize/added/src/commands/route-command.js";
import { configureRouter } from "../customize/added/src/meow-router-session.js";
import { writeRecord } from "../customize/added/src/meow-router-log.js";
import { parseStatsRange, renderRouterStats, summarizeRouter } from "../customize/added/src/meow-router-stats.js";

// Fixture records, built here in the shapes Task 4's normalizers write.
const DAY = 864e5;
const NOW = Date.parse("2026-11-23T12:00:00.000Z");
const SINCE = NOW - 7 * DAY;
const at = (min, base = NOW - DAY) => new Date(base + min * 60000).toISOString();
const MODEL = "claude-opus-5-5";

const dec = (f = {}) => ({
  at: "step", level: "low", confidence: 0.9, kind: "read", reason: "reading files", routerModel: "claude-haiku-5-5",
  latencyMs: 400, ready: true, tokens: { input: 3000, output: 50, cacheRead: 0 }, costUsd: 0.0004, ...f,
});
const step = (f = {}) => ({
  v: 1, type: "step", time: at(0), session: "s1", turn: "t1", step: 0, model: MODEL, mode: "on",
  baseline: "xhigh", caps: [], ceiling: null, level: "xhigh", why: "user", standDown: null, decision: null,
  wouldHave: null, switched: false, line: false, routerCostUsd: 0,
  usage: { input: 10, output: 1000, cacheRead: 100000, cacheWrite: 0 }, costUsd: 0.2, outputCostUsd: 0.05,
  ms: 5000, ttftMs: 800, thinkingMs: 1000, requestId: null, messageUuid: null, tools: [], outcome: "ok", audit: false, ...f,
});
const turn = (f = {}) => ({
  v: 1, type: "turn", time: at(0), session: "s1", turn: "t1", human: true, start: at(0), end: at(1), steps: 1,
  levels: { xhigh: 1 }, wouldHave: {}, switches: 0, down: false, up: false, mainCostUsd: 0.2, routerCostUsd: 0,
  ms: 60000, interrupted: false, failedChecks: 0, redo: 0, ...f,
});
const signal = (f = {}) => ({ v: 1, type: "signal", time: at(2), session: "s1", turn: "t1", kind: "follow-up", severity: 0, costUsd: 0.0002, ...f });
const audit = (f = {}) => ({
  v: 1, type: "audit", time: at(30), session: "s1", turn: "t1", step: 0, requestId: null, verdict: "right", better: "low",
  confidence: 0.8, note: "reading test output", auditModel: "claude-opus-5-5", costUsd: 0.02, ...f,
});
const session = (f = {}) => ({ v: 1, type: "session", time: at(0), session: "s1", event: "pause", mode: "on", reason: "three failures", ...f });
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

describe("summarizeRouter", () => {
  test("overview counts, latency percentiles and ready-in-time, turn start and mid-loop apart", () => {
    const records = [
      step({ time: at(0), turn: "t1", step: 0, why: "router", decision: dec({ at: "turn", latencyMs: 300, ready: true }), routerCostUsd: 0.001, audit: true, requestId: "r1" }),
      step({ time: at(1), turn: "t1", step: 1, decision: dec({ latencyMs: 500, ready: true }), routerCostUsd: 0.001, audit: true, requestId: "r2" }),
      step({ time: at(2), turn: "t1", step: 2, decision: dec({ latencyMs: 1000, ready: false }), routerCostUsd: 0.001 }),
      step({ time: at(3), turn: "t1", step: 3, decision: dec({ latencyMs: 2000, ready: true }), routerCostUsd: 0.001 }),
      step({ time: at(10), session: "s2", turn: "t2", step: 0, decision: dec({ at: "turn", latencyMs: 1500, ready: false, routerModel: "claude-sonnet-5-5" }), routerCostUsd: 0.002 }),
      step({ time: at(11), session: "s2", turn: "t2", step: 1, why: "stood-down", standDown: "budget" }),
      step({ time: at(12), session: "s2", turn: "t2", step: 2, why: "held-hook" }),
      step({ time: at(13), session: "s2", turn: "t2", step: 3, decision: dec({ level: null, latencyMs: null, ready: null, kind: null, reason: null, routerModel: "claude-sonnet-5-5" }), routerCostUsd: 0.001 }),
      step({ time: at(14), session: "s3", turn: "t3", step: 0, mode: "off", why: "stood-down", standDown: "off" }),
      step({ time: at(-8 * 24 * 60), session: "s0", turn: "t0", step: 0, decision: dec({ latencyMs: 99999 }) }), // before the range
      turn({ time: at(5), turn: "t1" }),
      turn({ time: at(15), session: "s2", turn: "t2" }),
      signal({ time: at(9), turn: "t1", kind: "correction", severity: 1, costUsd: 0.0002 }),
      signal({ time: at(16), session: "s2", turn: "t2", kind: null, severity: null, costUsd: 0.0001 }),
      audit({ requestId: "r1" }),
      session({ time: at(13), session: "s2", event: "pause" }),
      session({ time: at(20), session: "s3", event: "mode", mode: "shadow", reason: null }),
    ];
    const o = summarizeRouter(records, { since: SINCE, now: NOW }).overview;
    expect(o.mode).toBe("shadow"); // the latest mode event is newer than the latest step
    expect(o.routerModel).toBe("claude-sonnet-5-5"); // the latest decision with a model
    expect(o.steps).toBe(9);
    expect(o.turns).toBe(2);
    expect(o.sessions).toBe(3);
    expect(o.decisions).toBe(6);
    expect(o.signals).toEqual({ classified: 1, unanswered: 1 });
    expect(o.routerCostUsd).toBeCloseTo(0.0073, 10);
    expect(o.latency).toEqual({ n: 5, p50: 1000, p95: 2000 });
    expect(o.ready).toEqual({ turn: { ready: 1, of: 2 }, step: { ready: 2, of: 3 } });
    expect(o.standDowns).toEqual({ budget: 1 }); // mode off is the mode, not a stand-down
    expect(o.held).toEqual({ hook: 1, env: 0 });
    expect(o.failures).toBe(1);
    expect(o.pauses).toEqual({ events: 1, sessions: 1 });
    expect(o.audits).toEqual({ done: 1, pending: 1 });
  });

  test("levels down/same/up by kind", () => {
    const records = [
      step({ turn: "a", level: "low", decision: dec({ kind: "read" }) }),
      step({ turn: "a", level: "xhigh", decision: dec({ kind: "read", level: "xhigh" }) }),
      step({ turn: "a", level: "xhigh", baseline: "high", decision: dec({ kind: "debug", level: "xhigh" }) }),
      step({ turn: "b", level: "high", baseline: "max", decision: dec({ kind: "edit", level: "high" }) }), // below a max baseline
      step({ turn: "b", level: "medium", baseline: "medium" }), // no decision: kind none
      step({ turn: "c", mode: "shadow", level: "xhigh", wouldHave: "medium", decision: dec({ kind: "run", level: "medium" }) }),
      step({ turn: "c", mode: "shadow", level: "xhigh", wouldHave: "xhigh", decision: dec({ kind: "run", level: "xhigh" }) }),
      step({ turn: "d", level: null }), // unknown level: left out
      turn({ turn: "a", switches: 2 }),
      turn({ turn: "b", switches: 1 }),
      turn({ turn: "c", switches: 1 }),
    ];
    const l = summarizeRouter(records, { since: SINCE, now: NOW }).levels;
    expect(l.asRun.kinds).toEqual({
      read: { steps: 2, down: 1, same: 1, up: 0 },
      debug: { steps: 1, down: 0, same: 0, up: 1 },
      edit: { steps: 1, down: 1, same: 0, up: 0 },
      run: { steps: 2, down: 0, same: 2, up: 0 },
      none: { steps: 1, down: 0, same: 1, up: 0 },
    });
    expect(l.asRun.all).toEqual({ steps: 7, down: 2, same: 4, up: 1 });
    expect(l.wouldHave.kinds).toEqual({ run: { steps: 2, down: 1, same: 1, up: 0 } });
    expect(l.wouldHave.all).toEqual({ steps: 2, down: 1, same: 1, up: 0 });
    expect(l.ranAt).toEqual({ low: 1, medium: 1, high: 1, xhigh: 4 });
    expect(l.switches).toEqual({ on: { turns: 2, switches: 3, perTurn: 1.5 }, shadow: { turns: 1, switches: 1, perTurn: 1 } });
  });

  test("by kind reads the kind of the decision in force, else the step's own decision", () => {
    const records = [
      // between decision points: no decision of its own, the kind in force is read
      step({ level: "low", kind: "read" }),
      // its own decision (discarded) was run work; the level in force came from an edit decision
      step({ level: "low", kind: "edit", decision: dec({ kind: "run" }) }),
      // a step without the field reads its own decision
      step({ level: "low", decision: dec({ kind: "run" }) }),
      // shadow: the kind behind wouldHave
      step({ mode: "shadow", wouldHave: "low", kind: "debug" }),
    ];
    const l = summarizeRouter(records, { since: SINCE, now: NOW }).levels;
    expect(l.asRun.kinds).toEqual({
      read: { steps: 1, down: 1, same: 0, up: 0 },
      edit: { steps: 1, down: 1, same: 0, up: 0 },
      run: { steps: 1, down: 1, same: 0, up: 0 },
      debug: { steps: 1, down: 0, same: 1, up: 0 },
    });
    expect(l.wouldHave.kinds).toEqual({ debug: { steps: 1, down: 1, same: 0, up: 0 } });
  });

  test("the fallback cell counts only steps that ran at their baseline", () => {
    const records = [
      // 19 edit steps at an xhigh baseline, and 5 raised to xhigh from high: not at the baseline
      ...times(19, (i) => step({ turn: `ed${i}`, kind: "edit", outputCostUsd: 0.08 })),
      ...times(5, (i) => step({ turn: `up${i}`, why: "router", baseline: "high", level: "xhigh", kind: "edit", outputCostUsd: 0.3 })),
      step({ turn: "x1", why: "router", level: "medium", kind: "edit", outputCostUsd: 0.05 }),
    ];
    const e = summarizeRouter(records, { since: SINCE, now: NOW }).effect;
    expect(e.down.basis).toEqual({ shadow: 0, all: 0, none: 1 });
    expect(e.down.savedUsd).toBe(0);
    // one more at the baseline fills the cell, and the raises still don't move its mean
    const full = summarizeRouter([...records, step({ turn: "ed19", kind: "edit", outputCostUsd: 0.08 })], { since: SINCE, now: NOW }).effect;
    expect(full.down.basis).toEqual({ shadow: 0, all: 1, none: 0 });
    expect(full.down.savedUsd).toBeCloseTo(0.03, 10);
  });

  test("effect estimate from shadow cells, from all steps, and not estimated", () => {
    const records = [
      // a shadow cell: 20 read steps that ran at xhigh and would have run at low, from a shadow
      // week before the range: they price the routed steps but are not in the range's tables
      ...times(20, (i) => step({ time: at(i, SINCE - 2 * DAY), turn: `sh${i}`, mode: "shadow", level: "xhigh", wouldHave: "low", decision: dec({ kind: "read" }), outputCostUsd: 0.1 })),
      // all steps at xhigh for edit: 20 of them, none shadow
      ...times(20, (i) => step({ turn: `ed${i}`, decision: dec({ kind: "edit", level: "xhigh" }), outputCostUsd: 0.08 })),
      // a shadow cell for raises: 20 debug steps at high that would have run at xhigh
      ...times(20, (i) => step({ turn: `db${i}`, mode: "shadow", baseline: "high", level: "high", wouldHave: "xhigh", decision: dec({ kind: "debug", level: "xhigh" }), outputCostUsd: 0.06 })),
      // routed steps: two read downshifts (shadow basis), one edit downshift (all steps),
      // one debug raise (shadow basis), one design raise and one run downshift (too few samples)
      step({ turn: "x1", why: "router", level: "low", decision: dec({ kind: "read" }), outputCostUsd: 0.03, routerCostUsd: 0.006 }),
      step({ turn: "x1", why: "router", level: "low", decision: dec({ kind: "read" }), outputCostUsd: 0.03, routerCostUsd: 0.004 }),
      step({ turn: "x2", why: "router", level: "medium", decision: dec({ kind: "edit", level: "medium" }), outputCostUsd: 0.05 }),
      step({ turn: "x3", why: "router", baseline: "high", level: "xhigh", decision: dec({ kind: "debug", level: "xhigh" }), outputCostUsd: 0.1 }),
      step({ turn: "x4", why: "router", baseline: "high", level: "xhigh", decision: dec({ kind: "design", level: "xhigh" }), outputCostUsd: 0.2 }),
      step({ turn: "x5", why: "router", level: "low", decision: dec({ kind: "run" }), outputCostUsd: 0.01 }),
      audit({ costUsd: 0.02 }),
    ];
    const e = summarizeRouter(records, { since: SINCE, now: NOW }).effect;
    expect(e.down.steps).toBe(4);
    expect(e.down.savedUsd).toBeCloseTo(2 * 0.07 + 0.03, 10);
    expect(e.down.basis).toEqual({ shadow: 2, all: 1, none: 1 });
    expect(e.up.steps).toBe(2);
    expect(e.up.extraUsd).toBeCloseTo(0.04, 10);
    expect(e.up.basis).toEqual({ shadow: 1, all: 0, none: 1 });
    expect(e.routerCostUsd).toBeCloseTo(0.01, 10);
    expect(e.auditCostUsd).toBeCloseTo(0.02, 10);
    expect(e.netUsd).toBeCloseTo(0.17 - 0.04 - 0.01 - 0.02, 10);
    const lowRow = e.byModelLevel.find((r) => r.model === MODEL && r.level === "low");
    expect(lowRow.steps).toBe(3);
    expect(lowRow.outputCostUsd).toBeCloseTo((0.03 + 0.03 + 0.01) / 3, 10);
    expect(lowRow.outputTokens).toBe(1000);
    expect(lowRow.costUsd).toBeCloseTo(0.2, 10);
    expect(lowRow.ms).toBe(5000);
    expect(e.byModelLevel.map((r) => r.level)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(e.byModelLevel.find((r) => r.level === "xhigh").steps).toBe(22); // the edit steps and the two raises, not the shadow week
  });

  test("quality rates and audit shares", () => {
    const records = [
      turn({ turn: "d1", down: true }),
      turn({ turn: "d2", down: true, interrupted: true }),
      turn({ turn: "u1", up: true, redo: 2, failedChecks: 1 }),
      turn({ turn: "b1", down: true, up: true }),
      turn({ turn: "n1" }),
      turn({ turn: "n2" }),
      turn({ turn: "n3", failedChecks: 2 }),
      turn({ turn: "n4" }), // no signal yet: not in any rate
      signal({ turn: "d1", kind: "correction", severity: 2 }),
      signal({ turn: "d2", kind: "approval" }),
      signal({ turn: "u1", kind: "follow-up" }),
      signal({ turn: "b1", kind: "correction", severity: 1 }),
      signal({ turn: "n1", kind: "correction", severity: 1 }),
      signal({ turn: "n2", kind: "new task" }),
      signal({ turn: "n3", kind: null, severity: null }), // paid, no answer
      // audited steps, joined by request id
      step({ turn: "d1", requestId: "a1", why: "router", level: "low", decision: dec({ kind: "read", level: "low" }), audit: true }),
      step({ turn: "d1", requestId: "a2", why: "router", level: "low", decision: dec({ kind: "debug", level: "low" }), audit: true }),
      step({ turn: "u1", requestId: "a3", why: "router", baseline: "high", level: "xhigh", decision: dec({ kind: "read", level: "xhigh" }), audit: true }),
      step({ turn: "n1", requestId: "a4", audit: true, decision: dec({ kind: "edit", level: "xhigh" }) }),
      step({ turn: "n2", requestId: "a5", audit: true }),
      audit({ time: at(40), requestId: "a1", verdict: "right", better: "low" }),
      audit({ time: at(41), requestId: "a2", verdict: "too low", better: "high", note: "debugging a failure" }),
      audit({ time: at(42), requestId: "a3", verdict: "too high", better: "high", note: "routine lookup" }),
      audit({ time: at(43), requestId: "a4", verdict: "right", better: "xhigh" }),
      audit({ time: at(44), requestId: "a5", verdict: null, better: null, confidence: null, note: null }),
    ];
    const q = summarizeRouter(records, { since: SINCE, now: NOW }).quality;
    expect(q.corrections.down).toEqual({ turns: 3, corrected: 2, rate: 2 / 3 });
    expect(q.corrections.up).toEqual({ turns: 2, corrected: 1, rate: 0.5 });
    expect(q.corrections.neither).toEqual({ turns: 2, corrected: 1, rate: 0.5 });
    expect(q.interrupted).toEqual({ turns: 1, of: 8 });
    expect(q.redo).toEqual({ turns: 1, count: 2, of: 8 });
    expect(q.failedChecks).toEqual({ total: 3, of: 8 });
    const a = q.audits;
    expect(a.n).toBe(4);
    expect(a.unanswered).toBe(1);
    expect(a.verdicts).toEqual({ right: 2, "too low": 1, "too high": 1 });
    expect(a.withinOne).toBe(3); // right twice, too high by one level once; too low by two is out
    expect(a.byKind).toEqual({
      read: { n: 2, right: 1, "too low": 0, "too high": 1 },
      debug: { n: 1, right: 0, "too low": 1, "too high": 0 },
      edit: { n: 1, right: 1, "too low": 0, "too high": 0 },
    });
    expect(a.byDirection).toEqual({
      down: { n: 2, right: 1, "too low": 1, "too high": 0 },
      same: { n: 1, right: 1, "too low": 0, "too high": 0 },
      up: { n: 1, right: 0, "too low": 0, "too high": 1 },
    });
    expect(a.misses.map((m) => [m.verdict, m.level, m.better, m.kind, m.note])).toEqual([
      ["too high", "xhigh", "high", "read", "routine lookup"],
      ["too low", "low", "high", "debug", "debugging a failure"],
    ]);
  });

  test("an audit in the range joins its step from before the range", () => {
    const records = [
      step({ time: at(0, SINCE - DAY), requestId: "early", why: "router", level: "low", decision: dec({ kind: "run", level: "low" }), audit: true }),
      audit({ time: at(0), requestId: "early", verdict: "too low", better: "medium", note: "a late audit" }),
    ];
    const a = summarizeRouter(records, { since: SINCE, now: NOW }).quality.audits;
    expect(a.byKind).toEqual({ run: { n: 1, right: 0, "too low": 1, "too high": 0 } });
    expect(a.byDirection).toEqual({ down: { n: 1, right: 0, "too low": 1, "too high": 0 } });
    expect(a.misses[0]).toMatchObject({ level: "low", better: "medium", kind: "run" });
  });

  test("audits count against the level they judged, as the audit records it", () => {
    const records = [
      // shadow, no decision of its own: audited at the low the router would have set
      step({ mode: "shadow", requestId: "r1", wouldHave: "low", audit: true }),
      audit({ requestId: "r1", level: "low", verdict: "too low", better: "medium" }),
      // shadow, its own medium decision discarded: audited at the xhigh in force
      step({ mode: "shadow", requestId: "r2", wouldHave: "xhigh", decision: dec({ level: "medium", confidence: 0.6 }), audit: true }),
      audit({ requestId: "r2", level: "xhigh", verdict: "too high", better: "low" }),
    ];
    const s = summarizeRouter(records, { since: SINCE, now: NOW });
    const a = s.quality.audits;
    expect(a.byDirection).toEqual({
      down: { n: 1, right: 0, "too low": 1, "too high": 0 },
      same: { n: 1, right: 0, "too low": 0, "too high": 1 },
    });
    // low to medium is one level off; xhigh to low is three, though the discarded decision was one
    expect(a.withinOne).toBe(1);
    expect(a.misses.map((m) => [m.verdict, m.level, m.better])).toEqual([
      ["too low", "low", "medium"],
      ["too high", "xhigh", "low"],
    ]);
    expect(s.overview.goLive).toMatchObject({ audits: 2, withinOne: 0.5, tooLow: 0.5 });
  });

  test("the latest five misses, newest first", () => {
    const records = times(7, (i) => [
      step({ requestId: `m${i}`, why: "router", level: "low", decision: dec({ level: "low" }), audit: true }),
      audit({ time: at(50 + i), requestId: `m${i}`, verdict: "too low", better: "medium", note: `miss ${i}` }),
    ]).flat();
    const misses = summarizeRouter(records, { since: SINCE, now: NOW }).quality.audits.misses;
    expect(misses.map((m) => m.note)).toEqual(["miss 6", "miss 5", "miss 4", "miss 3", "miss 2"]);
  });

  test("comparison of off, shadow, on and the self-routing period", () => {
    const records = [
      step({ turn: "o1", mode: "off", usage: { input: 1, output: 2000, cacheRead: 0, cacheWrite: 0 } }),
      step({ turn: "o1", mode: "off", usage: { input: 1, output: 1000, cacheRead: 0, cacheWrite: 0 } }),
      step({ turn: "s1", mode: "shadow" }),
      step({ turn: "n1", mode: "on", level: "low" }),
      step({ turn: "n2", mode: "on" }),
      turn({ turn: "o1", steps: 2, mainCostUsd: 0.4, ms: 30000 }),
      turn({ turn: "s1", mainCostUsd: 0.3, routerCostUsd: 0.001, ms: 20000 }),
      turn({ turn: "n1", down: true, mainCostUsd: 0.1, routerCostUsd: 0.002, ms: 10000 }),
      turn({ turn: "n2", mainCostUsd: 0.3, routerCostUsd: 0.002, ms: 30000 }),
      turn({ turn: "lost" }), // no steps: no mode, so in no group
      signal({ turn: "n1", kind: "correction", severity: 1 }),
      signal({ turn: "n2", kind: "approval" }),
      // the self-routing period, as readSelfRoutingLog gives it: whole, even before the range
      { type: "turn", period: "self-routing", time: "2026-10-01T10:00:00.000Z", sessionId: "x", baselineEffort: "xhigh", routedEfforts: ["low"], carriedEffort: null, requestEfforts: { xhigh: 1, low: 3 }, outputTokens: 4000, costUsd: 1, elapsedMs: 40000 },
      { type: "turn", period: "self-routing", time: "2026-11-23T11:00:00.000Z", sessionId: "x", baselineEffort: "xhigh", routedEfforts: [], carriedEffort: null, outputTokens: 2000, costUsd: 0.5, elapsedMs: 20000 },
    ];
    const c = summarizeRouter(records, { since: SINCE, now: NOW }).comparison;
    expect(c.groups.map((g) => g.name)).toEqual(["off", "shadow", "on", "self-routing"]);
    const [off, shadow, on, self] = c.groups;
    expect(off).toMatchObject({ turns: 1, stepsPerTurn: 2, mainCostUsd: 0.4, outputTokens: 3000, ms: 30000, down: 0, up: 0, corrected: null });
    expect(shadow).toMatchObject({ turns: 1, routerCostUsd: 0.001 });
    expect(on).toMatchObject({ turns: 2, stepsPerTurn: 1, down: 0.5, corrected: { turns: 2, corrected: 1, rate: 0.5 } });
    expect(on.mainCostUsd).toBeCloseTo(0.2, 10);
    expect(self).toMatchObject({ turns: 2, stepsPerTurn: 4, mainCostUsd: 0.75, routerCostUsd: null, outputTokens: 3000, ms: 30000, down: 0.5, up: 0, corrected: null });
    expect(self.from).toBe("2026-10-01T10:00:00.000Z");
    expect(self.to).toBe("2026-11-23T11:00:00.000Z");
  });

  test("a comparison needs two groups", () => {
    const records = [step({ turn: "n1" }), turn({ turn: "n1" })];
    expect(summarizeRouter(records, { since: SINCE, now: NOW }).comparison).toBeNull();
  });

  test("recent: the last ten decisions, newest first", () => {
    const records = times(12, (i) => step({ time: at(i), decision: dec({ reason: `reason ${i}` }), level: "low", why: "router" }));
    const r = summarizeRouter(records, { since: SINCE, now: NOW }).recent;
    expect(r).toHaveLength(10);
    expect(r[0]).toMatchObject({ time: at(11), mode: "on", baseline: "xhigh", level: "low", ran: "low", kind: "read", confidence: 0.9, ready: true, reason: "reason 11" });
    expect(r[9].reason).toBe("reason 2");
  });

  test("every section is null without data", () => {
    const s = summarizeRouter([], { since: SINCE, now: NOW });
    expect(s).toMatchObject({ overview: null, levels: null, effect: null, quality: null, comparison: null, recent: null });
    expect(s.range).toEqual({ since: SINCE, now: NOW });
  });
});

describe("parseStatsRange", () => {
  test("range parsing", () => {
    expect(parseStatsRange(undefined, NOW)).toEqual({ since: NOW - 7 * DAY });
    expect(parseStatsRange("", NOW)).toEqual({ since: NOW - 7 * DAY });
    expect(parseStatsRange("7d", NOW)).toEqual({ since: NOW - 7 * DAY });
    expect(parseStatsRange(" 30D ", NOW)).toEqual({ since: NOW - 30 * DAY });
    expect(parseStatsRange("all", NOW)).toEqual({ since: 0 });
    expect(parseStatsRange("14d", NOW)).toBeNull();
    expect(parseStatsRange("yesterday", NOW)).toBeNull();
  });
});

describe("go-live and rollback", () => {
  // shadow steps with their audits: `right` right, `oneOff` one level too high, `tooLow` two levels
  // too low; and `ready` of `of` mid-loop decisions ready in time
  function shadowData({ right, oneOff, tooLow, ready, of }) {
    const out = [];
    let i = 0;
    const audited = (verdict, better) => {
      const id = `g${i++}`;
      out.push(step({ mode: "shadow", requestId: id, audit: true, wouldHave: "medium", decision: dec({ at: "turn", level: "medium" }) }));
      out.push(audit({ requestId: id, verdict, better }));
    };
    for (let k = 0; k < right; k++) audited("right", "medium");
    for (let k = 0; k < oneOff; k++) audited("too high", "low");
    for (let k = 0; k < tooLow; k++) audited("too low", "xhigh");
    for (let k = 0; k < of; k++) out.push(step({ mode: "shadow", decision: dec({ at: "step", ready: k < ready }) }));
    return out;
  }

  test("go-live criteria and rollback trigger", () => {
    const met = summarizeRouter(shadowData({ right: 16, oneOff: 2, tooLow: 2, ready: 12, of: 20 }), { since: SINCE, now: NOW }).overview.goLive;
    expect(met).toMatchObject({ status: "met", audits: 20, withinOne: 0.9, tooLow: 0.1, midLoop: 20, midLoopReady: 0.6 });
    expect(met.pass).toEqual({ withinOne: true, tooLow: true });

    const tooLow = summarizeRouter(shadowData({ right: 17, oneOff: 0, tooLow: 3, ready: 20, of: 20 }), { since: SINCE, now: NOW }).overview.goLive;
    expect(tooLow.status).toBe("not met");
    expect(tooLow.pass).toEqual({ withinOne: true, tooLow: false });

    // ready-in-time is reported but gates nothing (Ruling 24): a slow router with good audits is met,
    // and the audits alone decide whether there is enough to judge
    const slow = summarizeRouter(shadowData({ right: 20, oneOff: 0, tooLow: 0, ready: 1, of: 20 }), { since: SINCE, now: NOW }).overview.goLive;
    expect(slow).toMatchObject({ status: "met", midLoopReady: 0.05 });
    const noMid = summarizeRouter(shadowData({ right: 20, oneOff: 0, tooLow: 0, ready: 0, of: 0 }), { since: SINCE, now: NOW }).overview.goLive;
    expect(noMid).toMatchObject({ status: "met", midLoop: 0, midLoopReady: null });
    const slowText = renderRouterStats(summarizeRouter(shadowData({ right: 20, oneOff: 0, tooLow: 0, ready: 1, of: 20 }), { since: SINCE, now: NOW }));
    expect(slowText).toContain("mid-loop ready in time 5% (information only)");
    expect(slowText).not.toContain("needs 60");

    const few = summarizeRouter(shadowData({ right: 5, oneOff: 0, tooLow: 0, ready: 5, of: 5 }), { since: SINCE, now: NOW }).overview.goLive;
    expect(few.status).toBe("too few");

    expect(summarizeRouter([step({ mode: "on" })], { since: SINCE, now: NOW }).overview.goLive).toBeNull();

    // the rollback check reads the last 14 days, whatever the range: 10 downshifted turns with 3
    // corrections (30%) against 20 unrouted turns with 4 (20%), 10 points apart
    const window = NOW - 10 * DAY;
    const tw = (min) => at(min, window);
    const recs = [
      ...times(10, (i) => [turn({ time: tw(i), turn: `d${i}`, session: `s${i}`, down: true }), signal({ time: tw(i), turn: `d${i}`, kind: i < 3 ? "correction" : "approval" })]).flat(),
      ...times(20, (i) => [turn({ time: tw(i), turn: `n${i}`, session: `s${i}` }), signal({ time: tw(i), turn: `n${i}`, kind: i < 4 ? "correction" : "approval" })]).flat(),
      ...times(20, (i) => step({ time: tw(i), session: `s${i}`, turn: `n${i}` })),
      // older than 14 days: left out of the check
      ...times(10, (i) => [turn({ time: at(i, NOW - 20 * DAY), turn: `old${i}`, down: true }), signal({ time: at(i, NOW - 20 * DAY), turn: `old${i}`, kind: "approval" })]).flat(),
    ];
    const rb = summarizeRouter(recs, { since: SINCE, now: NOW }).quality.rollback;
    expect(rb.corrections.down).toEqual({ turns: 10, corrected: 3, rate: 0.3 });
    expect(rb.corrections.neither).toEqual({ turns: 20, corrected: 4, rate: 0.2 });
    expect(rb.corrections.diffPoints).toBeCloseTo(10, 10);
    expect(rb.corrections.triggered).toBe(true);
    expect(rb.pauses).toEqual({ sessions: 20, paused: 0, share: 0, triggered: false });
    expect(rb.triggered).toBe(true);

    // pauses in 2 of 20 routed sessions (10%) trigger it; a 5-point gap does not
    const calm = [
      ...times(20, (i) => [turn({ time: tw(i), turn: `d${i}`, session: `s${i}`, down: true }), signal({ time: tw(i), turn: `d${i}`, kind: i < 5 ? "correction" : "approval" })]).flat(),
      ...times(20, (i) => [turn({ time: tw(i), turn: `n${i}`, session: `s${i}` }), signal({ time: tw(i), turn: `n${i}`, kind: i < 4 ? "correction" : "approval" })]).flat(),
      ...times(20, (i) => step({ time: tw(i), session: `s${i}`, turn: `n${i}`, mode: i < 10 ? "on" : "shadow" })),
      step({ time: tw(30), session: "off1", turn: "zz", mode: "off" }), // the router never ran here
      session({ time: tw(1), session: "s1", event: "pause" }),
      session({ time: tw(2), session: "s2", event: "pause" }),
      session({ time: tw(3), session: "s2", event: "pause" }),
    ];
    const rb2 = summarizeRouter(calm, { since: SINCE, now: NOW }).quality.rollback;
    expect(rb2.corrections.diffPoints).toBeCloseTo(5, 10);
    expect(rb2.corrections.triggered).toBe(false);
    expect(rb2.pauses).toEqual({ sessions: 20, paused: 2, share: 0.1, triggered: true });
    expect(rb2.triggered).toBe(true);
  });
});

describe("renderRouterStats", () => {
  // one of everything, enough for every section
  const full = () => [
    ...times(20, (i) => step({ turn: `sh${i}`, session: "s1", mode: "shadow", wouldHave: "low", decision: dec({ kind: "read" }), outputCostUsd: 0.1, time: at(i) })),
    step({ time: at(30), turn: "x1", session: "s2", why: "router", level: "low", decision: dec({ kind: "read", reason: "reading the failing test's output" }), outputCostUsd: 0.03, routerCostUsd: 0.001, requestId: "q1", audit: true }),
    step({ time: at(31), turn: "x2", session: "s2", why: "router", baseline: "high", level: "xhigh", decision: dec({ kind: "debug", level: "xhigh", reason: "a failing check" }), requestId: "q2", audit: true }),
    turn({ time: at(32), turn: "x1", session: "s2", down: true }),
    turn({ time: at(33), turn: "x2", session: "s2", up: true }),
    turn({ time: at(34), turn: "sh0", session: "s1" }),
    signal({ time: at(33), turn: "x1", kind: "correction", severity: 1 }),
    signal({ time: at(34), turn: "x2", kind: "approval" }),
    audit({ time: at(40), requestId: "q1", verdict: "too low", better: "medium", note: "reading output after a failure" }),
    { type: "turn", period: "self-routing", time: "2026-10-01T10:00:00.000Z", baselineEffort: "xhigh", routedEfforts: [], costUsd: 1, elapsedMs: 40000, outputTokens: 4000 },
  ];

  test("renders every section and skips empty ones", () => {
    const text = renderRouterStats(summarizeRouter(full(), { since: SINCE, now: NOW }));
    const lines = text.split("\n");
    expect(lines[0]).toBe("Effort router, last 7 days (since 2026-11-16)");
    for (const h of ["Overview", "Levels", "Effect", "Quality", "Comparison", "Recent decisions"]) expect(lines).toContain(h);
    expect(text).toContain("go-live (shadow): too few");
    expect(text).toContain("rollback check, last 14 days:");
    expect(text).toContain("reading the failing test's output");
    expect(text).toContain("reading output after a failure");
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(100);

    // only the on turns, without audits, signals or the old period: one group, so no comparison
    const some = full().filter((r) => (r.type === "step" && r.mode === "on") || (r.type === "turn" && !r.period && !r.turn.startsWith("sh")));
    const partial = renderRouterStats(summarizeRouter(some, { since: SINCE, now: NOW })).split("\n");
    expect(partial).not.toContain("Comparison");
    expect(partial).toContain("Quality");

    // a narrow width cuts free text (reasons and notes) to fit
    const recentLine = renderRouterStats(summarizeRouter(full(), { since: SINCE, now: NOW }), { width: 60 }).split("\n").find((l) => l.includes("reading the"));
    expect(recentLine.length).toBeLessThanOrEqual(60);
    expect(recentLine.endsWith("…")).toBe(true);
  });

  test("nothing logged is one line", () => {
    expect(renderRouterStats(summarizeRouter([], { since: 0, now: NOW }))).toBe("Effort router: nothing logged yet (all time).");
    expect(renderRouterStats(summarizeRouter([], { since: SINCE, now: NOW }))).toBe("Effort router: nothing logged in the last 7 days. Try /route stats all.");
  });

  test("states self-selection in one line where groups are compared", () => {
    const text = renderRouterStats(summarizeRouter(full(), { since: SINCE, now: NOW }));
    const sections = {};
    let cur = null;
    for (const l of text.split("\n")) {
      if (/^[A-Z]/.test(l)) sections[(cur = l)] = [];
      else if (cur) sections[cur].push(l);
    }
    const count = (h) => sections[h].filter((l) => /self-selected/i.test(l)).length;
    expect(count("Effect")).toBe(1);
    expect(count("Quality")).toBe(1);
    expect(count("Comparison")).toBe(1);
    expect(count("Overview")).toBe(0);
    expect(count("Levels")).toBe(0);
    expect(count("Recent decisions")).toBe(0);
    expect(sections.Effect.join("\n")).toMatch(/estimate of output cost/i);
    expect(sections.Effect.join("\n")).toMatch(/1 from shadow cells, 0 from all steps at the baseline, 1 not estimated/);
  });
});

describe("/route stats", () => {
  // a temp config dir and home, so the command reads only these records
  let dir, home, saved;
  beforeEach(() => {
    saved = { config: process.env.CLAUDE_CONFIG_DIR, home: process.env.HOME };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-stats-config-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "router-stats-home-"));
    process.env.CLAUDE_CONFIG_DIR = dir;
    process.env.HOME = home;
  });
  afterEach(() => {
    for (const [k, v] of [["CLAUDE_CONFIG_DIR", saved.config], ["HOME", saved.home]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    for (const d of [dir, home]) fs.rmSync(d, { recursive: true, force: true });
  });

  test("reads the router log and the self-routing period and prints the report", () => {
    expect(routeStats("", { now: NOW })).toBe("Effort router: nothing logged in the last 7 days. Try /route stats all.");
    writeRecord(step({ time: at(0), why: "router", level: "low", decision: dec({ reason: "reading the log" }) }));
    writeRecord(turn({ time: at(1) }));
    // ten days back: outside 7d, inside the rollback window and 30d
    writeRecord(turn({ time: at(0, NOW - 10 * DAY), turn: "old", down: true }));
    fs.mkdirSync(path.join(dir, "meowcode"), { recursive: true });
    fs.writeFileSync(path.join(dir, "meowcode", "route-log.jsonl"), `${JSON.stringify({ time: "2026-10-01T10:00:00.000Z", baselineEffort: "xhigh", routedEfforts: [], costUsd: 1, elapsedMs: 40000 })}\n`);
    const week = routeStats("7d", { now: NOW });
    expect(week.split("\n")[0]).toBe("Effort router, last 7 days (since 2026-11-16)");
    expect(week).toContain("  1 turn · 1 step · 1 session");
    expect(week).toContain("reading the log");
    expect(week).toContain("self-routing is the Route tool's whole period, 2026-10-01 to 2026-10-01");
    expect(routeStats("30d", { now: NOW })).toContain("  2 turns · 1 step · 1 session");
    expect(routeStats("all", { now: NOW }).split("\n")[0]).toBe("Effort router, all time");
  });

  test("plain /route and /route stats show the report; other arguments get the usage line", async () => {
    const usage = { type: "text", value: "Usage: /route stats [7d | 30d | all], or /route audit" };
    expect(await call("frobnicate")).toEqual(usage);
    expect(await call("stats 7d extra")).toEqual(usage);
    expect(await call("stats yesterday")).toEqual(usage);
    expect(await call("audit now")).toEqual(usage);
    for (const arg of ["", "stats", "stats 30d", "all"]) {
      const out = await call(arg);
      expect(out.type).toBe("text");
      expect(out.value).toMatch(/^Effort router/);
    }
  });
});

describe("/route audit", () => {
  const FIXTURE = path.join(import.meta.dir, "fixtures", "router", "transcript.jsonl");
  const FIXTURE_SESSION = "5e551011-0000-4000-8000-000000000001";
  let dir, saved;
  beforeEach(() => {
    saved = process.env.CLAUDE_CONFIG_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-audit-config-"));
    process.env.CLAUDE_CONFIG_DIR = dir;
  });
  afterEach(() => {
    configureRouter({ log: () => true, readLog: () => [] });
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("/route audit runs pending audits within budget", async () => {
    const project = path.join(dir, "projects", "-repo");
    fs.mkdirSync(project, { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(project, `${FIXTURE_SESSION}.jsonl`));
    const now = Date.parse("2026-11-23T10:00:00.000Z");
    const marked = (requestId, n) => step({ time: new Date(now - 60000 + n * 1000).toISOString(), session: FIXTURE_SESSION, turn: "u1", step: n, requestId, baseline: "medium", level: "low", why: "router", decision: dec(), audit: true });
    const records = [marked("req_1", 0), marked("req_2", 1)];
    const asked = [];
    const answers = [
      { verdict: "too low", better: "medium", confidence: 0.8, note: "the fix needed more care" },
      { verdict: "right", better: "low", confidence: 0.9, note: "routine reading" },
    ];
    // the router configured as ensureRouterConfigured would, with a stand-in auditor at $0.03 a
    // call and an audit budget of $0.05: the second audit would pass it
    const configure = () => {
      asked.push("configure");
      configureRouter({
        query: async (args) => {
          asked.push(args.querySource);
          return { text: JSON.stringify(answers.shift()), usage: null, costUsd: 0.03, model: "claude-opus-5-5", isError: false };
        },
        settings: () => ({ routerMode: "shadow", routerModel: "haiku-medium", routerTiming: "step", routerRows: true, routerBudget: 20, routerAuditBudget: 0.05, routerAuditModel: "opus-medium", maxEffort: null }),
        sessionId: () => "s-now",
        now: () => now,
        log: (r) => (records.push(r), true),
        readLog: () => [...records],
        envEffort: () => undefined,
        priceOutput: () => 0,
      });
    };
    const text = await routeAudit({ configure });
    expect(asked).toEqual(["configure", "meow_router_audit"]);
    expect(records.filter((r) => r.type === "audit").map((r) => [r.requestId, r.verdict])).toEqual([["req_1", "too low"]]);
    expect(text.split("\n")).toEqual([
      "Audited 1 step: 1 too low.",
      "  too low (medium would have been better): the fix needed more care",
      "Stopped at the audit budget (routerAuditBudget); the rest wait in the log.",
    ]);

    // the command asks for at most 10, after configuring the router
    const runs = [];
    const order = [];
    await routeAudit({ configure: () => order.push("configure"), run: async (args) => (order.push("run"), runs.push(args), { done: 3, verdicts: [{ verdict: "right" }, { verdict: "right" }, { verdict: null }], overBudget: false }) });
    expect(order).toEqual(["configure", "run"]);
    expect(runs).toEqual([{ max: 10 }]);
    expect(await routeAudit({ configure: () => {}, run: async () => ({ done: 3, verdicts: [{ verdict: "right" }, { verdict: "right" }, { verdict: null }], overBudget: false }) })).toBe("Audited 3 steps: 2 right, 1 without a verdict.");
    expect(await routeAudit({ configure: () => {}, run: async () => ({ done: 0, verdicts: [], overBudget: false }) })).toBe("No step audited: none is pending, or the auditor didn't answer.");
    // a configure that throws still runs; a run that throws says so
    expect(await routeAudit({ configure: () => { throw new Error("x"); }, run: async () => ({ done: 0, verdicts: [], overBudget: true }) })).toBe("No step audited.\nStopped at the audit budget (routerAuditBudget); the rest wait in the log.");
    expect(await routeAudit({ configure: () => {}, run: async () => { throw new Error("x"); } })).toBe("No step audited: none is pending, or the auditor didn't answer.");
  });
});

// Plan 1c Task 8: the stats split by model, the cache hit rate, and plan-billed steps left out of the dollars.
describe("stats by model (providers)", () => {
  const gstep = (over = {}) => ({ type: "step", time: "2026-12-01T10:00:00.000Z", session: "s1", turn: "t1", step: 0, model: "gpt-6.2-sol", provider: "openai", mode: "on",
    level: "medium", baseline: "medium", why: "stood-down", standDown: "no-per-message", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, outputCostUsd: 0, ms: 1000, ...over });
  const NOW2 = Date.parse("2026-12-02");

  test("models: cache hit after each session's first step; plan-billed has no dollars", () => {
    const recs = [gstep({ usage: { input: 9000, output: 10, cacheRead: 0, cacheWrite: 0 } }), gstep({ step: 1, time: "2026-12-01T10:01:00.000Z", usage: { input: 300, output: 12, cacheRead: 9700, cacheWrite: 0 } }),
      gstep({ session: "s2", step: 0, usage: { input: 5000, output: 8, cacheRead: 0, cacheWrite: 0 } }),
      gstep({ model: "claude-opus-5-5", provider: "anthropic", session: "s3", costUsd: 0.04, usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0 } })];
    expect(summarizeRouter(recs, { now: NOW2 }).models).toEqual([
      { model: "gpt-6.2-sol", provider: "openai", steps: 3, cacheHit: 9700 / 10000, outputTokens: 10, costUsd: null },
      { model: "claude-opus-5-5", provider: "anthropic", steps: 1, cacheHit: null, outputTokens: 10, costUsd: 0.04 }]);
  });
  test("effect and comparison leave plan-billed steps and turns out of the dollars", () => {
    const recs = [gstep({ why: "router", level: "low", outputCostUsd: 0 }), { type: "turn", time: "2026-12-01T10:01:00.000Z", session: "s1", turn: "t1", mode: "on", start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T10:01:00.000Z" }];
    const s = summarizeRouter(recs, { now: NOW2 });
    expect(s.effect.byModelLevel[0].planBilled).toBe(true); expect(s.effect.down.steps).toBe(0);
    expect(s.comparison.planBilledTurns).toBe(1);                            // one group only, but plan-billed turns: not null
    expect(renderRouterStats(s)).toContain("  1 GPT turns left out: plan-billed, no dollar comparison");
  });
  // Final review minor 5: the label names the family when every left-out turn ran on one provider
  // (PROVIDERS.*.family), and reads plan-billed for mixed providers or one with no family
  test("a plan-billed turn names its provider's family, never GPT for another provider's", () => {
    const turn = { type: "turn", time: "2026-12-01T10:01:00.000Z", session: "s1", turn: "t1", mode: "on" };
    const text = renderRouterStats(summarizeRouter([gstep({ provider: "google", model: "gemini-x" }), turn], { now: NOW2 }));
    expect(text).toContain("  1 Gemini turns left out: plan-billed, no dollar comparison");
    expect(text).not.toMatch(/GPT|google|anthropic|openai/i);
    // a provider with no family (the fake) or none recorded reads plan-billed
    for (const provider of ["fake", "elsewhere"]) {
      const other = renderRouterStats(summarizeRouter([gstep({ provider, model: "fake-sol" }), turn], { now: NOW2 }));
      expect(other, provider).toContain("  1 plan-billed turns left out: plan-billed, no dollar comparison");
    }
  });
  // Plan 2 Task 12: the same for a real Gemini id, in the Models row and beside a GPT turn
  test("a Gemini row is plan-billed and never reads as GPT", () => {
    const gem = (over = {}) => gstep({ provider: "google", model: "gemini-4-neon", ...over });
    const turnOf = (session, minute) => ({ type: "turn", time: `2026-12-01T10:0${minute}:00.000Z`, session, turn: "t1", mode: "on" });
    const recs = [gem({ usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } }), gem({ step: 1, time: "2026-12-01T10:01:00.000Z", usage: { input: 30, output: 900, cacheRead: 970, cacheWrite: 0 }, costUsd: 0.5 }), turnOf("s1", 2)];
    const s = summarizeRouter(recs, { now: NOW2 });
    expect(s.models).toEqual([{ model: "gemini-4-neon", provider: "google", steps: 2, cacheHit: 970 / 1000, outputTokens: 455, costUsd: null }]);
    const text = renderRouterStats(s);
    expect(text).toMatch(/\nModels\n  model +steps +cache hit +out tok +\$\/step\n  gemini-4-neon +2 +97% +455 +plan\n/);
    expect(text).toContain("  1 Gemini turns left out: plan-billed, no dollar comparison");
    expect(text).not.toMatch(/GPT|google|openai/i);
    // one GPT and one Gemini plan-billed turn: both left out, as plan-billed
    const both = renderRouterStats(summarizeRouter([gstep(), gem({ session: "s2" }), turnOf("s1", 2), turnOf("s2", 3)], { now: NOW2 }));
    expect(both).toContain("  2 plan-billed turns left out: plan-billed, no dollar comparison");
    expect(both).not.toContain("GPT turns"); expect(both).not.toContain("Gemini turns");
  });
  test("a session's first step is its earliest by time, whatever its step index", () => {
    const recs = [gstep({ time: "2026-12-01T10:05:00.000Z", step: 0, turn: "t2", usage: { input: 300, output: 1, cacheRead: 9700, cacheWrite: 0 } }),
      gstep({ time: "2026-12-01T10:00:00.000Z", step: 3, turn: "t1", usage: { input: 9000, output: 1, cacheRead: 0, cacheWrite: 0 } })];
    expect(summarizeRouter(recs, { now: NOW2 }).models[0].cacheHit).toBe(9700 / 10000);
  });
  test("cache writes count once for OpenAI rows and as prompt for Claude rows", () => {
    const recs = [gstep({ session: "a" }), gstep({ session: "a", time: "2026-12-01T10:01:00.000Z", usage: { input: 200, output: 1, cacheRead: 9000, cacheWrite: 800 } }),
      gstep({ model: "claude-opus-5-5", provider: "anthropic", session: "b" }), gstep({ model: "claude-opus-5-5", provider: "anthropic", session: "b", time: "2026-12-01T10:01:00.000Z", usage: { input: 200, output: 1, cacheRead: 9000, cacheWrite: 800 } })];
    const byModel = Object.fromEntries(summarizeRouter(recs, { now: NOW2 }).models.map((m) => [m.model, m.cacheHit]));
    expect(byModel).toEqual({ "gpt-6.2-sol": 9000 / 9200, "claude-opus-5-5": 9000 / 10000 });
  });
  test("records from before 1c read as Claude", () => {
    const { provider, ...old } = gstep({ model: "claude-opus-5-5", costUsd: 0.01 });
    expect(summarizeRouter([old, gstep()], { now: NOW2 }).models.map((m) => m.provider).sort()).toEqual(["anthropic", "openai"]);
  });
  test("the Models section renders", () => {
    const text = renderRouterStats(summarizeRouter([gstep(), gstep({ step: 1, time: "2026-12-01T10:01:00.000Z", usage: { input: 30, output: 900, cacheRead: 970, cacheWrite: 0 } })], { now: NOW2 }));
    expect(text).toMatch(/\nModels\n  model +steps +cache hit +out tok +\$\/step\n  gpt-6\.2-sol +2 +97% +455 +plan\n/);
  });
  test("a session that began before the window keeps its in-range steps in the hit rate", () => {
    const recs = [gstep({ time: "2026-11-01T10:00:00.000Z", usage: { input: 9000, output: 1, cacheRead: 0, cacheWrite: 0 } }),
      gstep({ time: "2026-12-01T10:00:00.000Z", usage: { input: 300, output: 1, cacheRead: 9700, cacheWrite: 0 } })];
    const since = Date.parse("2026-11-25");
    expect(summarizeRouter(recs, { since, now: NOW2 }).models[0]).toMatchObject({ steps: 1, cacheHit: 9700 / 10000 });
    // a session that begins inside the window still loses its first step
    expect(summarizeRouter(recs, { since: 0, now: NOW2 }).models[0].cacheHit).toBe(9700 / 10000);
  });
  test("plan-billed effect rows carry no dollars", () => {
    const row = summarizeRouter([gstep({ costUsd: 0.5, outputCostUsd: 0.1 })], { now: NOW2 }).effect.byModelLevel[0];
    expect(row).toMatchObject({ planBilled: true, costUsd: null, outputCostUsd: null });
  });
  test("a Claude-only comparison with fewer than two groups stays null", () => {
    expect(summarizeRouter([step(), turn()], { since: SINCE, now: NOW }).comparison).toBeNull();
  });
});
