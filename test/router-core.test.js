import { describe, expect, test } from "bun:test";
import {
  KINDS,
  LEVELS,
  THRESHOLDS,
  capLevel,
  initialState,
  rank,
  reduce,
  shouldAsk,
  toolCategory,
} from "../customize/added/src/meow-router.js";

const decide = (level, confidence = 0.9, failedStep = false, caps = []) => ({
  type: "decision",
  decision: { level, confidence, kind: "read", reason: "r" },
  failedStep,
  caps,
});
const start = (baseline, caps = [], ceiling = null) => reduce(initialState(), { type: "turn_start", baseline, caps, ceiling }).state;
const run = (state, ...events) => events.reduce((s, e) => reduce(s, e).state, state);

describe("meow-router", () => {
  test("tables hold the agreed values", () => {
    expect(LEVELS).toEqual(["low", "medium", "high", "xhigh"]);
    expect(KINDS).toEqual(["read", "run", "edit", "debug", "design", "answer", "other"]);
    expect(THRESHOLDS).toEqual({
      confidence: 0.75,
      holdSteps: 2,
      turnStartWaitMs: 1500,
      decisionTimeoutMs: 8000,
      pauseAfterFailures: 3,
      pointsEvery: 8,
      idleAuditMs: 60000,
      spendRefreshMs: 600000,
    });
    expect(rank("low")).toBe(0);
    expect(rank("xhigh")).toBe(3);
    expect(rank("max")).toBeGreaterThan(rank("xhigh"));
    expect(rank("junk")).toBe(-1);
    expect(rank(undefined)).toBe(-1);
    expect(rank(null)).toBe(-1);
  });

  test("a turn starts at the user's level, which a cap below it does not lower", () => {
    const { state, change } = reduce(initialState(), { type: "turn_start", baseline: "xhigh", caps: ["high"], ceiling: null });
    expect(state.level).toBe("xhigh");
    expect(change).toEqual({ from: null, to: "xhigh", why: "turn" });
  });

  test("a turn start keeps recent and zeroes holdLeft and step", () => {
    const s = run(start("xhigh"), decide("low"), { type: "step" }, { type: "step" }, { type: "step" }, decide("medium"));
    expect(s.holdLeft).toBe(2);
    expect(s.step).toBe(3);
    const { state, change } = reduce(s, { type: "turn_start", baseline: "high", caps: [], ceiling: null });
    expect(state).toMatchObject({ baseline: "high", level: "high", holdLeft: 0, step: 0 });
    expect(state.recent).toEqual(s.recent);
    expect(change).toEqual({ from: "medium", to: "high", why: "turn" });
    expect(reduce(state, { type: "turn_start", baseline: "high", caps: [], ceiling: null }).change).toBe(null);
  });

  test("caps limit raises only", () => {
    expect(capLevel("xhigh", { baseline: "medium", caps: ["high"] })).toBe("high");
    expect(capLevel("low", { baseline: "xhigh", caps: ["high"] })).toBe("low");
    expect(capLevel("xhigh", { baseline: "high", caps: ["high"] })).toBe("high");
    expect(capLevel("xhigh", { baseline: "max", caps: ["max", undefined, "junk"], ceiling: "high" })).toBe("high");
  });

  test("the lowest cap wins, the ceiling caps everything, and no cap leaves the level alone", () => {
    expect(capLevel("xhigh", { baseline: "low", caps: ["high", "medium"] })).toBe("medium");
    expect(capLevel("xhigh", { baseline: "xhigh", caps: [], ceiling: "high" })).toBe("high");
    expect(capLevel("xhigh", { baseline: "low" })).toBe("xhigh");
    expect(capLevel("xhigh")).toBe("xhigh");
    expect(capLevel("high", { baseline: null, caps: ["medium"] })).toBe("medium");
  });

  test("switches only above the confidence threshold", () => {
    const s0 = reduce(initialState(), { type: "turn_start", baseline: "xhigh", caps: [], ceiling: null }).state;
    expect(reduce(s0, { type: "decision", decision: { level: "low", confidence: 0.74, kind: "read", reason: "r" }, failedStep: false, caps: [] }).change).toBe(null);
    expect(reduce(s0, { type: "decision", decision: { level: "low", confidence: 0.75, kind: "read", reason: "r" }, failedStep: false, caps: [] }).state.level).toBe("low");
  });

  test("a decision for the level in force, or one capped to it, changes nothing", () => {
    const s0 = start("high");
    expect(reduce(s0, decide("high")).change).toBe(null);
    const { state, change } = reduce(s0, decide("xhigh", 0.9, false, ["high"]));
    expect(change).toBe(null);
    expect(state.level).toBe("high");
    expect(state.holdLeft).toBe(0);
  });

  test("holds a switch for two steps unless a failed step raises it", () => {
    const s0 = start("xhigh");
    const a = reduce(s0, decide("low"));
    expect(a.change).toEqual({ from: "xhigh", to: "low", why: "decision" });
    expect(a.state.holdLeft).toBe(THRESHOLDS.holdSteps);

    const s1 = run(a.state, { type: "step" });
    const held = reduce(s1, decide("medium"));
    expect(held.change).toBe(null);
    expect(held.state.level).toBe("low");

    const s2 = run(held.state, { type: "step" });
    expect(s2.holdLeft).toBe(0);
    const applied = reduce(s2, decide("medium"));
    expect(applied.change).toEqual({ from: "low", to: "medium", why: "decision" });
    expect(applied.state.holdLeft).toBe(2);

    // a lowering on a failed step is still held
    expect(reduce(applied.state, decide("low", 0.9, true)).change).toBe(null);
    // a raise without a failed step is still held
    expect(reduce(applied.state, decide("high", 0.9, false)).change).toBe(null);
    const raised = reduce(applied.state, decide("high", 0.9, true));
    expect(raised.change).toEqual({ from: "medium", to: "high", why: "failure-raise" });
    expect(raised.state.holdLeft).toBe(2);

    // holdLeft does not go below zero
    expect(run(s2, { type: "step" }, { type: "step" }).holdLeft).toBe(0);
  });

  test("three failures pause; a decision resets the count", () => {
    const s0 = start("xhigh");
    const two = run(s0, { type: "failure" }, { type: "failure" });
    expect(two.failures).toBe(2);
    expect(two.paused).toBe(false);
    const cleared = reduce(two, decide("low")).state;
    expect(cleared.failures).toBe(0);

    const paused = run(cleared, { type: "failure" }, { type: "failure" }, { type: "failure" });
    expect(paused.failures).toBe(3);
    expect(paused.paused).toBe(true);
    expect(shouldAsk(paused, { timing: "step" })).toBe(false);

    const ignored = reduce(run(paused, { type: "step" }, { type: "step" }), decide("high"));
    expect(ignored.change).toBe(null);
    expect(ignored.state.level).toBe("low");
    expect(ignored.state.recent).toEqual(paused.recent);
    expect(ignored.state.paused).toBe(true);

    const reset = reduce(paused, { type: "reset" });
    expect(reset.state).toEqual(initialState());
    expect(reset.change).toBe(null);
  });

  test("an /effort change resets to the new level", () => {
    const s = reduce(start("xhigh"), decide("low")).state;
    expect(s.level).toBe("low");
    expect(s.holdLeft).toBe(2);
    const { state, change } = reduce(s, { type: "baseline", baseline: "medium", caps: [], ceiling: null });
    expect(state.level).toBe("medium");
    expect(state.baseline).toBe("medium");
    expect(state.holdLeft).toBe(0);
    expect(change).toEqual({ from: "low", to: "medium", why: "baseline" });
    // the router decides afresh straight away
    expect(reduce(state, decide("high")).state.level).toBe("high");
  });

  test("a max or unknown decision never switches, whatever the caps and ceiling", () => {
    const s0 = start("medium");
    for (const level of ["max", "junk", undefined]) {
      for (const extra of [{}, { caps: ["high"] }, { ceiling: "xhigh" }, { caps: ["high"], ceiling: "xhigh" }]) {
        const { state, change } = reduce(s0, { ...decide(level), ...extra });
        expect(change).toBe(null);
        expect(state.level).toBe("medium");
      }
    }
    const failed = reduce(s0, { ...decide("max", 0.9, true), caps: ["high"], ceiling: "xhigh" });
    expect(failed.change).toBe(null);
  });

  test("recent keeps the last three decisions", () => {
    const levels = ["low", "medium", "high", "xhigh"];
    const s = run(start("medium"), ...levels.map((l) => decide(l, 0.1)));
    expect(s.recent).toHaveLength(3);
    expect(s.recent.map((d) => d.level)).toEqual(["medium", "high", "xhigh"]);
    expect(s.recent[2]).toEqual({ level: "xhigh", confidence: 0.1, kind: "read", reason: "r" });
  });

  test("reduce never mutates its input", () => {
    const s = Object.freeze({ ...start("xhigh"), recent: Object.freeze([]) });
    const snapshot = structuredClone(s);
    for (const e of [decide("low"), { type: "step" }, { type: "failure" }, { type: "baseline", baseline: "low", caps: [] }, { type: "turn_start", baseline: "high", caps: [] }, { type: "reset" }]) {
      reduce(s, e);
    }
    expect(s).toEqual(snapshot);
  });

  test("keeps the kind of the decision behind the level in force", () => {
    const d = (level, confidence, kind) => ({ type: "decision", decision: { level, confidence, kind, reason: "r" }, failedStep: false, caps: [] });
    const s0 = start("xhigh");
    expect(s0.kind).toBe(null);
    // a confident decision that keeps the level is behind it too
    expect(reduce(s0, d("xhigh", 0.9, "design")).state.kind).toBe("design");
    const s1 = reduce(s0, d("low", 0.9, "read")).state;
    expect(s1).toMatchObject({ level: "low", kind: "read" });
    // a discarded decision (unsure, or inside the hold) leaves it
    expect(reduce(s1, d("medium", 0.5, "edit")).state.kind).toBe("read");
    expect(reduce(s1, d("medium", 0.9, "edit")).state).toMatchObject({ level: "low", kind: "read" });
    // a new baseline is the user's level, set by no decision
    expect(reduce(s1, { type: "baseline", baseline: "high", caps: [], ceiling: null }).state.kind).toBe(null);
    expect(reduce(s1, { type: "turn_start", baseline: "high", caps: [], ceiling: null }).state.kind).toBe(null);
  });

  test("an unknown event leaves the state as it is", () => {
    const s = start("high");
    expect(reduce(s, { type: "nonsense" })).toEqual({ state: s, change: null });
  });

  test("toolCategory and points timing", () => {
    expect(toolCategory(["Read", "Grep"])).toBe("read");
    expect(toolCategory(["Read", "Bash"])).toBe("shell");
    const s = { ...initialState(), step: 5 };
    expect(shouldAsk(s, { timing: "points", category: "shell", prevCategory: "shell", failedStep: false })).toBe(false);
    expect(shouldAsk(s, { timing: "points", category: "edit", prevCategory: "shell", failedStep: false })).toBe(true);
    expect(shouldAsk({ ...s, step: 8 }, { timing: "points", category: "shell", prevCategory: "shell", failedStep: false })).toBe(true);
    expect(shouldAsk(s, { timing: "step", category: "shell", prevCategory: "shell", failedStep: false })).toBe(true);
    expect(shouldAsk({ ...s, paused: true }, { timing: "step" })).toBe(false);
  });

  test("toolCategory covers every listed tool and mixed steps", () => {
    for (const n of ["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "ToolSearch"]) expect(toolCategory([n])).toBe("read");
    for (const n of ["Edit", "Write", "NotebookEdit", "MultiEdit"]) expect(toolCategory([n])).toBe("edit");
    for (const n of ["Bash", "PowerShell"]) expect(toolCategory([n])).toBe("shell");
    for (const n of ["Agent", "Task", "Workflow", "SendMessage"]) expect(toolCategory([n])).toBe("agents");
    expect(toolCategory(["Grep", "Edit", "Bash"])).toBe("edit");
    expect(toolCategory(["Read", "mcp__x__y", "Bash"])).toBe("other");
    expect(toolCategory([])).toBe("other");
    expect(toolCategory(undefined)).toBe("other");
  });

  test("points timing asks on a failed step", () => {
    const s = { ...initialState(), step: 5 };
    expect(shouldAsk(s, { timing: "points", category: "shell", prevCategory: "shell", failedStep: true })).toBe(true);
    expect(shouldAsk({ ...s, paused: true }, { timing: "points", category: "edit", prevCategory: "shell", failedStep: true })).toBe(false);
  });
});
