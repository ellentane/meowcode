import { describe, expect, test } from "bun:test";
import { THRESHOLDS } from "../customize/added/src/meow-router.js";
import { isReady, lengthBucket, metrics, sampleTurns, walkTurn } from "../tools/router-eval/replay.js";

// a synthetic turn: `n` steps whose first step uses `firstTool`
function turnOf(key, n, firstTool) {
  return {
    key,
    steps: Array.from({ length: n }, (_, i) => ({ step: i, tools: i === 0 ? (firstTool ? [firstTool] : []) : ["Read"] })),
  };
}

function pool() {
  const tools = ["Bash", "Read", "Edit", "Agent", null];
  const lengths = [1, 1, 2, 3, 4, 5, 7, 9, 12, 15, 22, 30];
  const turns = [];
  let k = 0;
  for (const tool of tools) for (const n of lengths) turns.push(turnOf(`t${String(k++).padStart(3, "0")}`, n, tool));
  return turns;
}

describe("sampler", () => {
  test("stratified sample of whole turns is deterministic for a seed", () => {
    const turns = pool();
    const a = sampleTurns(turns, { seed: 7, target: 120 });
    const b = sampleTurns([...turns].reverse(), { seed: 7, target: 120 });
    const c = sampleTurns(turns, { seed: 8, target: 120 });
    const keys = (s) => s.map((t) => `${t.key}:${t.half}`);
    // the same seed draws the same turns into the same halves, whatever the input order
    expect(keys(a)).toEqual(keys(b));
    expect(keys(a)).not.toEqual(keys(c));

    // whole turns: every step of a picked turn comes with it
    for (const t of a) expect(t.steps.length).toBe(turns.find((x) => x.key === t.key).steps.length);
    const total = a.reduce((n, t) => n + t.steps.length, 0);
    expect(total).toBeGreaterThanOrEqual(110);
    expect(total).toBeLessThanOrEqual(132);

    // every length bucket and first-step category is drawn from
    expect(new Set(a.map((t) => lengthBucket(t.steps.length)))).toEqual(new Set(["1", "2-5", "6-20", ">20"]));
    expect(new Set(a.map((t) => t.stratum.split("|")[1]))).toEqual(new Set(["shell", "read", "edit", "agents", "other"]));

    // two halves of about the same number of turns
    const tune = a.filter((t) => t.half === "tune").length;
    const held = a.filter((t) => t.half === "held").length;
    expect(tune + held).toBe(a.length);
    expect(Math.abs(tune - held)).toBeLessThanOrEqual(Math.ceil(a.length * 0.2));
  });

  test("turns longer than the cap are never drawn", () => {
    const turns = [...pool(), turnOf("huge", 90, "Bash")];
    const s = sampleTurns(turns, { seed: 1, target: 400, maxTurnSteps: 80 });
    expect(s.some((t) => t.key === "huge")).toBe(false);
  });

  test("length buckets", () => {
    expect([1, 2, 5, 6, 20, 21].map(lengthBucket)).toEqual(["1", "2-5", "2-5", "6-20", "6-20", ">20"]);
  });
});

describe("metrics", () => {
  test("metrics: agreement, within-one, too-low", () => {
    const m = metrics([
      { level: "low", label: "low" },
      { level: "medium", label: "high" },
      { level: "low", label: "high" },
      { level: "xhigh", label: "high" },
      { level: "high", label: null }, // unlabelled: left out
    ]);
    expect(m).toEqual({ n: 4, agreement: 0.25, withinOne: 0.75, tooLow: 0.5, tooHigh: 0.25 });
    expect(metrics([])).toEqual({ n: 0, agreement: null, withinOne: null, tooLow: null, tooHigh: null });
  });
});

// a turn for the walk: steps with categories, failures and tool times
function walkable(categories, { failed = [], toolMs = 5000, gapMs = 20000, baseline = "high" } = {}) {
  const tools = { read: ["Read"], edit: ["Edit"], shell: ["Bash"], agents: ["Agent"], other: ["Mystery"] };
  return {
    baseline,
    turnStartGapMs: 10000,
    steps: categories.map((c, i) => ({
      step: i,
      tools: c ? tools[c] : [],
      failed: failed.includes(i),
      toolMs: c ? toolMs : null,
      gapMs: i < categories.length - 1 ? gapMs : null,
    })),
  };
}

const answer = (level, latencyMs = 500, confidence = 0.9) => ({ ok: true, decision: { level, confidence, kind: "other", reason: "r" }, latencyMs, costUsd: 0.001 });

describe("timing simulation", () => {
  test("points timing asks only at decision points", async () => {
    // dispatches at steps 0..10; the last step answers without tools
    const cats = ["shell", "shell", "shell", "edit", "edit", "edit", "read", "read", "read", "read", "read", null];
    const turn = walkable(cats, { failed: [4] });
    const asked = [];
    const ask = (q) => {
      asked.push(`${q.at}:${q.forStep}`);
      return answer("high");
    };
    await walkTurn(turn, ask, { timing: "points" });
    // the turn's start; step 0 (first category); 3 (shell → edit); 5 (step 4 failed); 6 (edit →
    // read); 8 (every pointsEvery steps); never at the tool-less last step
    expect(asked).toEqual(["turn:0", "step:1", "step:4", "step:6", "step:7", "step:9"]);

    const all = [];
    await walkTurn(turn, (q) => (all.push(q.forStep), answer("high")), { timing: "step" });
    expect(all).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  test("a points decision keeps its level across the steps it does not ask at", async () => {
    const turn = walkable(["read", "read", "read", "edit", null]);
    const r = await walkTurn(turn, (q) => answer(q.forStep === 1 ? "low" : "high"), { timing: "points" });
    // turn start says high (the baseline); step 0's decision lowers steps 1–3; step 3's raises 4
    expect(r.levels).toEqual(["high", "low", "low", "low", "high"]);
    expect(r.switches).toBe(2);
  });

  test("ready-in-time compares latency with the step's tool time", async () => {
    expect(isReady({ at: "step", latencyMs: 900 }, { toolMs: 1000 })).toBe(true);
    expect(isReady({ at: "step", latencyMs: 1000 }, { toolMs: 1000 })).toBe(true);
    expect(isReady({ at: "step", latencyMs: 1100 }, { toolMs: 1000 })).toBe(false);
    expect(isReady({ at: "step", latencyMs: 100 }, { toolMs: null })).toBe(false);
    expect(isReady({ at: "turn", latencyMs: THRESHOLDS.turnStartWaitMs }, {})).toBe(true);
    expect(isReady({ at: "turn", latencyMs: THRESHOLDS.turnStartWaitMs + 1 }, {})).toBe(false);

    // a late decision misses its own step and applies one step later, when it lands before the
    // next dispatch; one that is still out at the next dispatch is aborted
    const turn = walkable(["read", "read", "read", null], { toolMs: 1000, gapMs: 3000 });
    const late = await walkTurn(turn, (q) => (q.forStep === 1 ? answer("low", 2000) : answer("high", 100)), { timing: "step" });
    expect(late.levels).toEqual(["high", "high", "high", "high"]);
    expect(late.calls.map((c) => c.ready)).toEqual([true, false, true, true]);
    const lateOnly = await walkTurn(turn, (q) => (q.forStep === 1 ? answer("low", 2000) : answer("high", 9000, 0.1)), { timing: "step" });
    expect(lateOnly.levels).toEqual(["high", "high", "low", "low"]);
    const aborted = await walkTurn(turn, (q) => (q.forStep === 1 ? answer("low", 4000) : answer("high", 9000, 0.1)), { timing: "step" });
    expect(aborted.levels).toEqual(["high", "high", "high", "high"]);
  });

  test("a turn-start decision applies to the first request only when it is back in time", async () => {
    const turn = walkable(["read", null]);
    const fast = await walkTurn(turn, (q) => (q.at === "turn" ? answer("low", 1000) : answer("low", 100, 0.1)), { timing: "step" });
    expect(fast.levels[0]).toBe("low");
    // a late one waits for the next line point, unless a newer decision is back by then
    const slow = await walkTurn(turn, (q) => (q.at === "turn" ? answer("low", 2000) : answer("high", 6000, 0.1)), { timing: "step" });
    expect(slow.levels).toEqual(["high", "low"]);
    const replaced = await walkTurn(turn, (q) => (q.at === "turn" ? answer("low", 2000) : answer("high", 100, 0.1)), { timing: "step" });
    expect(replaced.levels).toEqual(["high", "high"]);
  });

  test("a confidence below the threshold never switches", async () => {
    const turn = walkable(["read", "read", null]);
    const ask = () => answer("low", 100, 0.6);
    expect((await walkTurn(turn, ask, { timing: "step" })).levels).toEqual(["high", "high", "high"]);
    const looser = { ...THRESHOLDS, confidence: 0.55 };
    expect((await walkTurn(turn, ask, { timing: "step", thresholds: looser })).levels).toEqual(["low", "low", "low"]);
  });

  test("three failed calls in a row pause the router for the turn", async () => {
    const turn = walkable(["read", "read", "read", "read", "read", null]);
    const asked = [];
    const r = await walkTurn(turn, (q) => (asked.push(q.forStep), { ok: false, error: "malformed", latencyMs: 100, costUsd: 0.001 }), { timing: "step" });
    expect(asked).toEqual([0, 1, 2]);
    expect(r.levels.every((l) => l === "high")).toBe(true);
  });
});
