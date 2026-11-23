import { describe, expect, test } from "bun:test";
import { THRESHOLDS } from "../customize/added/src/meow-router.js";
import {
  LABEL_PROMPT,
  bootstrap,
  callReserve,
  floorDecision,
  isReady,
  lengthBucket,
  metrics,
  recommend,
  sampleTurns,
  score,
  splitHalves,
  stepFailed,
  walkTurn,
} from "../tools/router-eval/replay.js";
import { ROUTER_SYSTEM_PROMPT } from "../customize/added/src/meow-router-client.js";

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

    // two halves of about the same number of steps
    const steps = (h) => a.filter((t) => t.half === h).reduce((n, t) => n + t.steps.length, 0);
    expect(steps("tune") + steps("held")).toBe(total);
    expect(Math.abs(steps("tune") - steps("held"))).toBeLessThanOrEqual(Math.ceil(total * 0.2));
  });

  test("halves split by session and balance baselines as far as the sessions allow", () => {
    const turn = (session, k, baseline, n) => ({ key: `${session}:${k}`, session, baseline, steps: Array.from({ length: n }, () => ({ tools: ["Read"] })) });
    const turns = [
      turn("a", 1, "xhigh", 10), turn("a", 2, "xhigh", 5),
      turn("b", 1, "xhigh", 15),
      turn("c", 1, "high", 8), turn("c", 2, "high", 7),
      turn("d", 1, "high", 15),
      turn("e", 1, "medium", 4),
      turn("f", 1, "medium", 4),
    ];
    const split = splitHalves(turns);
    const half = new Map();
    for (const t of split) {
      if (half.has(t.session)) expect(half.get(t.session)).toBe(t.half);
      half.set(t.session, t.half);
    }
    const mix = (h, b) => split.filter((t) => t.half === h && t.baseline === b).reduce((n, t) => n + t.steps.length, 0);
    for (const b of ["xhigh", "high", "medium"]) expect(mix("tune", b)).toBe(mix("held", b));
    expect(splitHalves([...turns].reverse()).map((t) => `${t.key}:${t.half}`).sort()).toEqual(split.map((t) => `${t.key}:${t.half}`).sort());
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

describe("steps", () => {
  test("a denied or cancelled call is not a failed step", () => {
    expect(stepFailed([{ name: "Bash", content: "boom", is_error: true }])).toBe(true);
    expect(stepFailed([{ name: "Bash", content: "The user doesn't want to proceed", is_error: true, denied: "user-rejected" }])).toBe(false);
    expect(stepFailed([{ name: "Bash", content: "3 pass 1 fail", is_error: false }])).toBe(true);
    expect(stepFailed([{ name: "Read", content: "ok", is_error: false }])).toBe(false);
  });

  test("test counts and exit codes make a failed step for shell tools only, as in the app", () => {
    // another tool's text that mentions failures or reads like an exit code is its content
    expect(stepFailed([{ name: "Read", content: "summary: 3 failed attempts were logged", is_error: false }])).toBe(false);
    expect(stepFailed([{ name: "Read", content: "Exit code 1\nfrom an old log" }])).toBe(false);
    // a shell result with no is_error falls back to the exit code on its first line
    expect(stepFailed([{ name: "Bash", content: "Exit code 2\nmake: *** [all] Error 2" }])).toBe(true);
    expect(stepFailed([{ name: "Bash", content: "echo done\nExit code 1" }])).toBe(false);
    expect(stepFailed([{ name: "PowerShell", content: "12 pass\n2 failed", is_error: false }])).toBe(true);
    // a non-shell error is still an error
    expect(stepFailed([{ name: "Edit", content: "old_string not found", is_error: true }])).toBe(true);
  });
});

describe("the judge", () => {
  test("reads the router's policy and examples word for word", () => {
    const policy = ROUTER_SYSTEM_PROMPT.slice(ROUTER_SYSTEM_PROMPT.indexOf("# Policy"), ROUTER_SYSTEM_PROMPT.indexOf("# Your answer")).trim();
    const examples = ROUTER_SYSTEM_PROMPT.slice(ROUTER_SYSTEM_PROMPT.indexOf("# Examples")).trim();
    expect(LABEL_PROMPT).toContain(policy);
    expect(LABEL_PROMPT).toContain(examples);
  });
});

describe("budget", () => {
  test("a call reserves at least its own cap", () => {
    expect(callReserve(0.15, 0)).toBe(0.15);
    expect(callReserve(0.15, 0.05)).toBe(0.15);
    expect(callReserve(0.15, 0.2)).toBeCloseTo(0.3);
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

describe("scoring", () => {
  // two turns of three steps at baseline high; labels per step
  const recs = (key, labels) =>
    labels.map((label, i) => ({ id: `${key}:${i}`, key, step: i, baseline: "high", tools: i < 2 ? ["Read"] : [], failed: false, toolMs: 1000, gapMs: i < 2 ? 3000 : null, turnStartGapMs: 10000, label }));
  const turns = [recs("t1", ["medium", "medium", "medium"]), recs("t2", ["high", "high", "high"])];
  const labels = new Map(turns.flat().map((r) => [r.id, r.label]));
  const ans = (level, latencyMs) => ({ ok: true, decision: { level, confidence: 0.9, kind: "read", reason: "r" }, latencyMs, costUsd: 0.001 });

  test("lag cost compares agreement as landed with every answer instant", async () => {
    // t1: every answer says medium, but the step answers land late (2 s against 1 s of tools)
    const lookup = (key, at) => (key === "t1" ? ans("medium", at === "turn" ? 2000 : 2000) : ans("high", 100));
    const m = await score(turns, labels, lookup, { timing: "step" });
    // as landed: t1 runs high, medium, medium (the turn-start answer applies one step late)
    expect(m.agreement).toBeCloseTo(5 / 6);
    expect(m.instant.agreement).toBe(1);
    expect(m.lagCost).toBeCloseTo(1 / 6);
  });

  test("too low among routed steps and against the router off", async () => {
    // t2: the router lowers to low, a step too low wherever it applies
    const lookup = (key) => (key === "t1" ? ans("medium", 100) : ans("low", 100));
    const m = await score(turns, labels, lookup, { timing: "step" });
    expect(m.off).toMatchObject({ agreement: 0.5, tooLow: 0 });
    expect(m.tooLow).toBe(0.5);
    expect(m.dTooLow).toBe(0.5);
    expect(m.routed).toBe(6);
    expect(m.routedTooLow).toBe(0.5);
    expect(m.perTurn).toHaveLength(2);
  });

  test("bootstrap intervals are seeded and bracket the estimate", async () => {
    const lookup = (key) => (key === "t1" ? ans("medium", 100) : ans("low", 100));
    const m = await score(turns, labels, lookup, { timing: "step" });
    const a = bootstrap(m.perTurn, { seed: 3, samples: 500 });
    expect(bootstrap(m.perTurn, { seed: 3, samples: 500 })).toEqual(a);
    expect(a.tooLow[0]).toBeLessThanOrEqual(m.tooLow);
    expect(a.tooLow[1]).toBeGreaterThanOrEqual(m.tooLow);
    expect(a.withinOne[0]).toBeLessThanOrEqual(a.withinOne[1]);
  });

  test("a floor keeps answers within one level under the baseline", () => {
    expect(floorDecision({ level: "low", confidence: 0.9 }, "xhigh").level).toBe("high");
    expect(floorDecision({ level: "medium", confidence: 0.9 }, "high").level).toBe("medium");
    expect(floorDecision({ level: "xhigh", confidence: 0.9 }, "medium").level).toBe("xhigh");
  });

  test("the recommendation needs routing, the bar on the tuning half, and a small lag cost", () => {
    const held = { withinOne: 0.9, tooLow: 0.05, lagCost: 0.01, switchesPerTurn: 0.5, costPerTurn: 0.002, agreement: 0.5, dAgreement: 0.05, missing: 0 };
    const row = (o) => ({ candidate: "c", timing: "step", threshold: 0.7, withinBarOnTune: true, ...o, held: { ...held, ...o.held } });
    expect(recommend([row({})])).not.toBeNull();
    expect(recommend([row({ withinBarOnTune: false })])).toBeNull();
    expect(recommend([row({ held: { switchesPerTurn: 0 } })])).toBeNull();
    expect(recommend([row({ held: { lagCost: 0.05 } })])).toBeNull();
    expect(recommend([row({ held: { missing: 2 } })])).toBeNull();
  });

  test("the recommendation prefers the largest gain over the router off, then the lower cost", () => {
    const held = { withinOne: 0.9, tooLow: 0.05, lagCost: 0.01, switchesPerTurn: 0.5, costPerTurn: 0.002, agreement: 0.5, dAgreement: 0.05, missing: 0 };
    const row = (candidate, o) => ({ candidate, timing: "points", threshold: 0.75, withinBarOnTune: true, held: { ...held, ...o } });
    // a router that rarely acts is never taken, however cheap
    expect(recommend([row("rare", { switchesPerTurn: 0.11, costPerTurn: 0.0015, dAgreement: 0.03 })])).toBeNull();
    expect(recommend([row("floor", { switchesPerTurn: 0.25 })])).not.toBeNull();
    const cheap = row("cheap", { costPerTurn: 0.0015, dAgreement: 0.03 });
    const better = row("better", { costPerTurn: 0.0018, dAgreement: 0.11 });
    expect(recommend([cheap, better]).candidate).toBe("better");
    const tie = row("tie", { costPerTurn: 0.001, dAgreement: 0.11 });
    expect(recommend([cheap, better, tie]).candidate).toBe("tie");
  });
});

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

  test("a raise inside the hold applies at the line point where the hold ends", async () => {
    // reads only: after step 0, points timing asks again at no step of this turn
    const turn = walkable(["read", "read", "read", "read", null]);
    const ask = (q) => answer(q.at === "turn" ? "low" : q.forStep === 1 ? "xhigh" : "medium");
    const r = await walkTurn(turn, ask, { timing: "points" });
    expect(r.calls.map((c) => c.forStep)).toEqual([0, 1]);
    // the turn-start switch holds steps 0 and 1; the raise for step 1 lands inside the hold and
    // applies at the next line point
    expect(r.levels).toEqual(["low", "low", "xhigh", "xhigh", "xhigh"]);
    expect(r.switches).toBe(2);
    // a lower inside the hold is still dropped
    const lower = await walkTurn(walkable(["read", "read", "read", null], { baseline: "xhigh" }), (q) => answer(q.at === "turn" ? "medium" : "low"), { timing: "points" });
    expect(lower.levels).toEqual(["medium", "medium", "medium", "medium"]);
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
