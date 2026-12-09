// /route stats for the effort router: the router log's records summed up (summarizeRouter) and
// rendered as the terminal report (renderRouterStats). Pure: records in, summary out, text out.
// The command reads the log (meow-router-log.js) and passes the records in; nothing here reads a
// file or a setting, so the mode and the router model are the latest ones the records show.
//
// The summary has seven sections, each null when it has no data:
//   overview    counts, router cost, latency, ready-in-time, stand-downs, failures, pauses,
//               audits done and pending, and the go-live criteria (spec §6) on shadow data;
//   models      per model: steps, cache hit rate, output and cost per step (null when plan-billed);
//   levels      requests by the level they ran at against the user's level, by kind, and what
//               shadow decisions would have set; switches per turn;
//   effect      per model and level, output, cost and time per step; the estimated output saved
//               by downshifts and spent on raises, less the router's and the audits' spend;
//   quality     correction rates after turns with a downshift, a raise or neither, interrupts,
//               redo, audit verdicts, the latest misses and the rollback check (spec §6);
//   comparison  off, shadow and on turns against each other and the self-routing period;
//   recent      the last ten decisions.
import { PROVIDERS } from "./meow-models-hand.js";
import { KINDS, rank } from "./meow-router.js";

const DAY = 864e5;

// A model × kind × level cell needs this many steps before its mean prices anything.
export const MIN_CELL = 20;
// The go-live criteria are judged only on this many shadow audits.
export const MIN_GO_LIVE = 20;
// Audit right or one level off, and too low (spec §6). The offline replay also gates on the lag
// cost, which shadow data can't measure, so mid-loop ready-in-time is reported here as
// information only (Ruling 24).
export const GO_LIVE = { withinOne: 0.8, tooLow: 0.1 };
export const ROLLBACK = { days: 14, points: 5, pauseShare: 0.05 };
const RECENT = 10;
const MISSES = 5;
const VERDICTS = ["right", "too low", "too high"];

// ---- range ---------------------------------------------------------------------------------------

// `/route stats [7d | 30d | all]`: the start of the range in epoch ms, 7 days by default; null
// for anything else.
export function parseStatsRange(arg, now = Date.now()) {
  const a = String(arg ?? "").trim().toLowerCase();
  if (!a || a === "7d") return { since: now - 7 * DAY };
  if (a === "30d") return { since: now - 30 * DAY };
  if (a === "all") return { since: 0 };
  return null;
}

// ---- helpers -------------------------------------------------------------------------------------

const finite = (v) => typeof v === "number" && Number.isFinite(v);
const str = (v) => (typeof v === "string" && v ? v : null);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => (xs.length ? sum(xs) / xs.length : null);
const count = (xs, f) => xs.reduce((n, x) => n + (f(x) ? 1 : 0), 0);
const timeOf = (r) => Date.parse(r?.time);
const add = (map, key, n = 1) => { map[key] = (map[key] ?? 0) + n; };

// A step's provider; a record from before 1c has none and reads as the native provider
// ("anthropic"). Only the native provider bills by the token: every other provider is plan-billed, so its steps are left out of every dollar figure.
const providerOf = (s) => str(s?.provider) ?? "anthropic";
const planBilledStep = (s) => providerOf(s) !== "anthropic";
// The label of the turns left out of the dollars: the family of their one provider ("GPT",
// "Gemini"), else plan-billed (mixed providers, or one with no family such as the fake).
function planBilledLabel(steps) {
  const providers = new Set(steps.map(providerOf));
  const [only] = providers;
  return (providers.size === 1 && Object.hasOwn(PROVIDERS, only) && PROVIDERS[only].family) || "plan-billed";
}

// The prompt a step sent, as 1b's cache monitor counts it. OpenAI's input_tokens already holds what
// the wire maps to cacheWrite, so only cacheRead is added; the native provider's input_tokens
// leaves cache writes out, so both are added.
function promptTokens(usage, provider) {
  const n = (v) => (finite(v) ? v : 0);
  return n(usage?.input) + n(usage?.cacheRead) + (provider === "openai" ? 0 : n(usage?.cacheWrite));
}

// down, same or up for a level against the user's level, null when either isn't a level
function direction(level, baseline) {
  const a = rank(level), b = rank(baseline);
  if (a < 0 || b < 0) return null;
  return a < b ? "down" : a > b ? "up" : "same";
}

// the kind of the decision behind the step's level in force, else its own decision's
const kindOf = (step) => str(step?.kind) ?? str(step?.decision?.kind) ?? "none";

// nearest-rank percentile of a sorted list
const percentile = (sorted, p) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];

// The level an audit judged, as its record holds it: the level in force for the step, the one it
// ran at in mode on and the one the router would have set in shadow. An audit without one is read
// by the same rule from its step.
const judged = (audit, step) =>
  str(audit?.level) ?? (step?.mode === "shadow" ? str(step.wouldHave) ?? str(step.baseline) : str(step?.level) ?? str(step?.baseline));

// Joins audits to their steps by request id, else by turn and step index.
function auditJoin(steps) {
  const byReq = new Map();
  const byKey = new Map();
  for (const s of steps) {
    if (str(s.requestId)) byReq.set(s.requestId, s);
    byKey.set(`${s.turn}#${s.step}`, s);
  }
  return (a) => (str(a.requestId) && byReq.get(a.requestId)) || byKey.get(`${a.turn}#${a.step}`) || null;
}

// The latest classified signal per turn id; a signal with no kind is a paid call with no answer.
function signalsByTurn(signals) {
  const out = new Map();
  for (const s of signals) {
    if (!str(s.kind) || !str(s.turn)) continue;
    const prev = out.get(s.turn);
    if (!prev || !(timeOf(prev) > timeOf(s))) out.set(s.turn, s);
  }
  return out;
}

// The correction rate over the turns that have a classified next message.
function correctionRate(turns, signalOf) {
  let n = 0, corrected = 0;
  for (const t of turns) {
    const s = signalOf.get(t.turn);
    if (!s) continue;
    n += 1;
    if (s.kind === "correction") corrected += 1;
  }
  return { turns: n, corrected, rate: n ? corrected / n : null };
}

// The mode most of a turn's steps ran in (the latest on a tie), null for a turn without steps.
function modeOfTurn(steps) {
  const counts = {};
  let best = null;
  for (const s of steps) {
    if (!str(s.mode)) continue;
    add(counts, s.mode);
    if (best === null || counts[s.mode] >= counts[best]) best = s.mode;
  }
  return best;
}

function split(records) {
  const out = { step: [], turn: [], signal: [], audit: [], session: [] };
  for (const r of records) if (out[r.type]) out[r.type].push(r);
  return out;
}

// ---- sections ------------------------------------------------------------------------------------

function goLive(steps, audits, joinAudit) {
  const shadow = steps.filter((s) => s.mode === "shadow");
  if (!shadow.length) return null;
  const shadowSet = new Set(shadow);
  let n = 0, within = 0, low = 0;
  for (const a of audits) {
    const s = joinAudit(a);
    if (!s || !shadowSet.has(s) || !VERDICTS.includes(a.verdict)) continue;
    n += 1;
    if (a.verdict === "too low") low += 1;
    const level = judged(a, s);
    const off = Math.abs(rank(a.better) - rank(level));
    if (a.verdict === "right" || (rank(a.better) >= 0 && rank(level) >= 0 && off === 1)) within += 1;
  }
  const mid = shadow.filter((s) => s.decision?.at === "step" && typeof s.decision.ready === "boolean");
  const withinOne = n ? within / n : null;
  const tooLow = n ? low / n : null;
  const midLoopReady = mid.length ? count(mid, (s) => s.decision.ready) / mid.length : null;
  const pass = {
    withinOne: withinOne !== null && withinOne >= GO_LIVE.withinOne,
    tooLow: tooLow !== null && tooLow <= GO_LIVE.tooLow,
  };
  const enough = n >= MIN_GO_LIVE;
  const status = !enough ? "too few" : pass.withinOne && pass.tooLow ? "met" : "not met";
  return { status, audits: n, withinOne, tooLow, midLoop: mid.length, midLoopReady, pass };
}

function overview({ step: steps, turn: turns, signal: signals, audit: audits, session: sessions }, joinAudit) {
  if (!steps.length && !turns.length) return null;
  // the mode: the newest of the steps' modes and the mode changes
  let mode = null, modeAt = -Infinity;
  for (const r of [...steps, ...sessions.filter((s) => s.event === "mode")]) {
    const t = timeOf(r);
    if (str(r.mode) && t >= modeAt) { mode = r.mode; modeAt = t; }
  }
  let routerModel = null, modelAt = -Infinity;
  for (const s of steps) {
    const t = timeOf(s);
    if (str(s.decision?.routerModel) && t >= modelAt) { routerModel = s.decision.routerModel; modelAt = t; }
  }
  const decisions = steps.filter((s) => s.decision && typeof s.decision === "object");
  const latencies = decisions.map((s) => s.decision.latencyMs).filter(finite).sort((a, b) => a - b);
  const ready = { turn: { ready: 0, of: 0 }, step: { ready: 0, of: 0 } };
  for (const s of decisions) {
    const at = s.decision.at;
    if (!ready[at] || typeof s.decision.ready !== "boolean") continue;
    ready[at].of += 1;
    if (s.decision.ready) ready[at].ready += 1;
  }
  // mode off is reported as the mode, not counted as a stand-down
  const standDowns = {};
  for (const s of steps) if (s.why === "stood-down" && str(s.standDown) && s.standDown !== "off") add(standDowns, s.standDown);
  const pauses = sessions.filter((s) => s.event === "pause");
  const audited = new Set(audits.map(joinAudit).filter(Boolean));
  return {
    mode,
    routerModel,
    steps: steps.length,
    turns: turns.length,
    sessions: new Set([...steps, ...turns].map((r) => r.session).filter(str)).size,
    decisions: decisions.length,
    signals: { classified: count(signals, (s) => str(s.kind)), unanswered: count(signals, (s) => !str(s.kind)) },
    routerCostUsd: sum(steps.map((s) => s.routerCostUsd).filter(finite)) + sum(signals.map((s) => s.costUsd).filter(finite)),
    latency: { n: latencies.length, p50: latencies.length ? percentile(latencies, 0.5) : null, p95: latencies.length ? percentile(latencies, 0.95) : null },
    ready,
    standDowns,
    held: { hook: count(steps, (s) => s.why === "held-hook"), env: count(steps, (s) => s.why === "held-env") },
    // a router call that came back without a usable level (timeout, API error, malformed answer)
    failures: count(decisions, (s) => rank(s.decision.level) < 0),
    pauses: { events: pauses.length, sessions: new Set(pauses.map((s) => s.session).filter(str)).size },
    audits: { done: audits.length, pending: count(steps, (s) => s.audit === true && !audited.has(s)) },
    goLive: goLive(steps, audits, joinAudit),
  };
}

// Per model: steps, cache hit rate, mean output and mean step cost. The hit rate is
// sum(cached) / sum(prompt) over each session's steps after its first (one definition with 1b's
// monitor, whose first request of a session is a cold start); a session's first step is its
// earliest record by time, as `step` is a per-turn index, picked from all the session's records
// (`allSteps`, before the range filter): a session that began before the range keeps every
// in-range step, which was warm. The mean cost is null when plan-billed.
function modelsSection(steps, allSteps) {
  if (!steps.length) return null;
  const first = new Set();
  const seen = new Map();
  allSteps.forEach((s) => {
    const key = str(s.session) ?? "";
    const prev = seen.get(key);
    const t = timeOf(s);
    if (!prev || t < prev.t) seen.set(key, { t, s });
  });
  for (const { s } of seen.values()) first.add(s);
  const rows = new Map();
  steps.forEach((s) => {
    const model = str(s.model) ?? "unknown";
    const provider = providerOf(s);
    const key = `${model}\u0000${provider}`;
    const r = rows.get(key) ?? { model, provider, steps: 0, cached: 0, prompt: 0, out: [], cost: [] };
    r.steps += 1;
    if (finite(s.usage?.output)) r.out.push(s.usage.output);
    if (finite(s.costUsd)) r.cost.push(s.costUsd);
    if (!first.has(s)) {
      r.cached += finite(s.usage?.cacheRead) ? s.usage.cacheRead : 0;
      r.prompt += promptTokens(s.usage, provider);
    }
    rows.set(key, r);
  });
  return [...rows.values()]
    .sort((a, b) => b.steps - a.steps || a.model.localeCompare(b.model))
    .map((r) => ({
      model: r.model, provider: r.provider, steps: r.steps,
      cacheHit: r.prompt > 0 ? r.cached / r.prompt : null,
      outputTokens: mean(r.out),
      costUsd: r.provider === "anthropic" ? mean(r.cost) : null,
    }));
}

function levels(steps, turns, stepsOfTurn) {
  if (!steps.length) return null;
  const table = (rows) => {
    const kinds = {};
    const all = { steps: 0, down: 0, same: 0, up: 0 };
    for (const [kind, dir] of rows) {
      if (!dir) continue;
      const k = (kinds[kind] ??= { steps: 0, down: 0, same: 0, up: 0 });
      for (const t of [k, all]) { t.steps += 1; t[dir] += 1; }
    }
    return all.steps ? { kinds, all } : null;
  };
  const ranAt = {};
  for (const s of steps) if (rank(s.level) >= 0) add(ranAt, s.level);
  const switches = {};
  for (const t of turns) {
    const mode = modeOfTurn(stepsOfTurn.get(t.turn) ?? []);
    if (!mode || !finite(t.switches)) continue;
    const m = (switches[mode] ??= { turns: 0, switches: 0, perTurn: 0 });
    m.turns += 1;
    m.switches += t.switches;
    m.perTurn = m.switches / m.turns;
  }
  return {
    asRun: table(steps.map((s) => [kindOf(s), direction(s.level, s.baseline)])),
    wouldHave: table(steps.filter((s) => s.mode === "shadow" && str(s.wouldHave)).map((s) => [kindOf(s), direction(s.wouldHave, s.baseline)])),
    ranAt,
    switches,
  };
}

// The effect estimate. Effort moves output and thinking tokens; cache reads follow context size
// and are most of the spend, so cost per step is too noisy to price a level change, and the
// estimate prices output alone. A routed step's counterfactual is the mean output cost of the
// steps of its model and kind that ran at its baseline: shadow steps whose decision would have set
// the step's own level when there are enough of them (they ran at the baseline on the same kind
// of work the router picked out), else every step that ran at its own baseline (a routed step at
// that level ran it for another reason, so it doesn't price the baseline). Cells under MIN_CELL steps
// price nothing and their steps count as not estimated. The cells are built from `priceSteps`,
// every step the caller passed in and not only the range's: once the router is on, the shadow
// week that prices its steps lies before a short range.
function effect(steps, signals, audits, priceSteps) {
  if (!steps.length) return null;
  const rows = new Map();
  for (const s of steps) {
    if (rank(s.level) < 0) continue;
    const model = str(s.model) ?? "unknown";
    const planBilled = planBilledStep(s);
    const key = `${model}\u0000${s.level}\u0000${planBilled}`;
    const r = rows.get(key) ?? { model, level: s.level, planBilled, n: 0, out: [], outCost: [], cost: [], ms: [] };
    r.n += 1;
    if (finite(s.usage?.output)) r.out.push(s.usage.output);
    if (finite(s.outputCostUsd)) r.outCost.push(s.outputCostUsd);
    if (finite(s.costUsd)) r.cost.push(s.costUsd);
    if (finite(s.ms)) r.ms.push(s.ms);
    rows.set(key, r);
  }
  const modelSteps = {};
  for (const r of rows.values()) add(modelSteps, r.model, r.n);
  const byModelLevel = [...rows.values()]
    .sort((a, b) => modelSteps[b.model] - modelSteps[a.model] || a.model.localeCompare(b.model) || rank(a.level) - rank(b.level))
    .map((r) => ({ model: r.model, level: r.level, planBilled: r.planBilled, steps: r.n, outputTokens: mean(r.out), outputCostUsd: r.planBilled ? null : mean(r.outCost), costUsd: r.planBilled ? null : mean(r.cost), ms: mean(r.ms) }));

  const cell = (map, key, v) => { const c = map.get(key) ?? []; c.push(v); map.set(key, c); };
  const all = new Map();
  const shadow = new Map();
  for (const s of priceSteps) {
    if (!finite(s.outputCostUsd) || rank(s.level) < 0 || planBilledStep(s)) continue;
    const base = `${str(s.model) ?? "unknown"}\u0000${kindOf(s)}\u0000${s.level}`;
    if (s.level === s.baseline) cell(all, base, s.outputCostUsd);
    if (s.mode === "shadow" && s.level === s.baseline && rank(s.wouldHave) >= 0) cell(shadow, `${base}\u0000${s.wouldHave}`, s.outputCostUsd);
  }
  const priced = (vals) => (vals && vals.length >= MIN_CELL ? mean(vals) : null);
  const down = { steps: 0, savedUsd: 0, basis: { shadow: 0, all: 0, none: 0 } };
  const up = { steps: 0, extraUsd: 0, basis: { shadow: 0, all: 0, none: 0 } };
  for (const s of steps) {
    if (s.why !== "router" || !finite(s.outputCostUsd) || planBilledStep(s)) continue;
    const dir = direction(s.level, s.baseline);
    if (dir !== "down" && dir !== "up") continue;
    const at = `${str(s.model) ?? "unknown"}\u0000${kindOf(s)}\u0000${s.baseline}`;
    const fromShadow = priced(shadow.get(`${at}\u0000${s.level}`));
    const fromAll = fromShadow === null ? priced(all.get(at)) : null;
    const baselineCost = fromShadow ?? fromAll;
    const g = dir === "down" ? down : up;
    g.steps += 1;
    g.basis[fromShadow !== null ? "shadow" : fromAll !== null ? "all" : "none"] += 1;
    if (baselineCost === null) continue;
    if (dir === "down") down.savedUsd += baselineCost - s.outputCostUsd;
    else up.extraUsd += s.outputCostUsd - baselineCost;
  }
  const routerCostUsd = sum(steps.map((s) => s.routerCostUsd).filter(finite)) + sum(signals.map((s) => s.costUsd).filter(finite));
  const auditCostUsd = sum(audits.map((a) => a.costUsd).filter(finite));
  return { byModelLevel, down, up, routerCostUsd, auditCostUsd, netUsd: down.savedUsd - up.extraUsd - routerCostUsd - auditCostUsd };
}

function auditSummary(audits, joinAudit) {
  if (!audits.length) return null;
  const blank = () => ({ n: 0, right: 0, "too low": 0, "too high": 0 });
  const verdicts = { right: 0, "too low": 0, "too high": 0 };
  const byKind = {};
  const byDirection = {};
  const misses = [];
  let n = 0, withinOne = 0;
  for (const a of audits) {
    if (!VERDICTS.includes(a.verdict)) continue;
    const s = joinAudit(a);
    const level = judged(a, s);
    n += 1;
    verdicts[a.verdict] += 1;
    if (a.verdict === "right" || (rank(level) >= 0 && rank(a.better) >= 0 && Math.abs(rank(level) - rank(a.better)) === 1)) withinOne += 1;
    const k = (byKind[kindOf(s)] ??= blank());
    k.n += 1; k[a.verdict] += 1;
    const dir = s ? direction(level, s.baseline) : null;
    if (dir) { const d = (byDirection[dir] ??= blank()); d.n += 1; d[a.verdict] += 1; }
    if (a.verdict !== "right") misses.push({ time: a.time, verdict: a.verdict, level, better: str(a.better), kind: kindOf(s), note: str(a.note) });
  }
  misses.sort((a, b) => (timeOf(b) || 0) - (timeOf(a) || 0));
  return { n, unanswered: audits.length - n, verdicts, withinOne, byKind, byDirection, misses: misses.slice(0, MISSES) };
}

// The rollback trigger (spec §6) over the last two weeks: corrections after downshifted turns
// against unrouted ones, and the share of routed sessions (shadow or on) that paused.
function rollback({ step: steps, turn: turns, signal: signals, session: sessions }) {
  const signalOf = signalsByTurn(signals);
  const down = correctionRate(turns.filter((t) => t.down === true), signalOf);
  const neither = correctionRate(turns.filter((t) => t.down !== true && t.up !== true), signalOf);
  // in whole counts, so a gap of exactly five points is five, not five and a rounding error
  const diffPoints = down.turns && neither.turns ? (100 * (down.corrected * neither.turns - neither.corrected * down.turns)) / (down.turns * neither.turns) : null;
  const routed = new Set(steps.filter((s) => s.mode === "shadow" || s.mode === "on").map((s) => s.session).filter(str));
  const paused = new Set(sessions.filter((s) => s.event === "pause").map((s) => s.session).filter(str)).size;
  const share = routed.size ? paused / routed.size : null;
  const corrections = { down, neither, diffPoints, triggered: diffPoints !== null && diffPoints > ROLLBACK.points };
  const pauses = { sessions: routed.size, paused, share, triggered: share !== null && share > ROLLBACK.pauseShare };
  return { days: ROLLBACK.days, corrections, pauses, triggered: corrections.triggered || pauses.triggered };
}

function quality(byType, recent, joinAudit) {
  const { turn: turns, signal: signals, audit: audits } = byType;
  if (!turns.length && !audits.length && !recent.turn.length) return null;
  const signalOf = signalsByTurn(signals);
  return {
    corrections: {
      down: correctionRate(turns.filter((t) => t.down === true), signalOf),
      up: correctionRate(turns.filter((t) => t.up === true), signalOf),
      neither: correctionRate(turns.filter((t) => t.down !== true && t.up !== true), signalOf),
    },
    signals: { classified: count(signals, (s) => str(s.kind)), unanswered: count(signals, (s) => !str(s.kind)) },
    interrupted: { turns: count(turns, (t) => t.interrupted === true), of: turns.length },
    redo: { turns: count(turns, (t) => finite(t.redo) && t.redo > 0), count: sum(turns.map((t) => t.redo).filter(finite)), of: turns.length },
    failedChecks: { total: sum(turns.map((t) => t.failedChecks).filter(finite)), of: turns.length },
    audits: auditSummary(audits, joinAudit),
    rollback: rollback(recent),
  };
}

// The levels an old self-routing turn ran at: its requests' levels when logged, else its routes
// and the level it carried over.
function selfRoutingLevels(t) {
  if (t.requestEfforts && typeof t.requestEfforts === "object") return Object.keys(t.requestEfforts).filter((l) => finite(t.requestEfforts[l]) && t.requestEfforts[l] > 0);
  return [...(Array.isArray(t.routedEfforts) ? t.routedEfforts : []), t.carriedEffort].filter(str);
}

function comparison(turns, stepsOfTurn, signals, self) {
  const signalOf = signalsByTurn(signals);
  const group = (name, list, f) => {
    const vals = (g) => list.map(g).filter(finite);
    const shares = (dir) => mean(list.map((t) => (f.dir(t, dir) ? 1 : 0)));
    const corrected = f.corrected ? correctionRate(list, signalOf) : null;
    return {
      name,
      turns: list.length,
      stepsPerTurn: mean(vals(f.steps)),
      mainCostUsd: mean(vals(f.cost)),
      routerCostUsd: f.router ? mean(vals(f.router)) : null,
      outputTokens: mean(vals(f.output)),
      ms: mean(vals(f.ms)),
      down: shares("down"),
      up: shares("up"),
      corrected: corrected && corrected.turns ? corrected : null,
    };
  };
  const ofTurn = (t) => stepsOfTurn.get(t.turn) ?? [];
  // a turn whose steps all ran on a plan has no dollars to compare: counted, then left out
  const planBilled = turns.filter((t) => { const l = ofTurn(t); return l.length > 0 && l.every(planBilledStep); });
  const left = new Set(planBilled);
  turns = turns.filter((t) => !left.has(t));
  const current = {
    steps: (t) => (finite(t.steps) ? t.steps : ofTurn(t).length || null),
    cost: (t) => t.mainCostUsd,
    router: (t) => t.routerCostUsd,
    output: (t) => { const o = ofTurn(t).map((s) => s.usage?.output).filter(finite); return o.length ? sum(o) : null; },
    ms: (t) => t.ms,
    dir: (t, dir) => t[dir] === true,
    corrected: true,
  };
  const groups = [];
  for (const mode of ["off", "shadow", "on"]) {
    const list = turns.filter((t) => modeOfTurn(ofTurn(t)) === mode);
    if (list.length) groups.push(group(mode, list, current));
  }
  if (self.length) {
    const g = group("self-routing", self, {
      steps: (t) => (t.requestEfforts && typeof t.requestEfforts === "object" ? sum(Object.values(t.requestEfforts).filter(finite)) : null),
      cost: (t) => t.costUsd,
      router: null,
      output: (t) => t.outputTokens,
      ms: (t) => t.elapsedMs,
      dir: (t, dir) => selfRoutingLevels(t).some((l) => direction(l, t.baselineEffort) === dir),
      corrected: false,
    });
    const timed = self.filter((t) => Number.isFinite(timeOf(t))).sort((a, b) => timeOf(a) - timeOf(b));
    g.from = timed.length ? timed[0].time : null;
    g.to = timed.length ? timed[timed.length - 1].time : null;
    groups.push(g);
  }
  if (planBilled.length) return { groups, planBilledTurns: planBilled.length, planBilledLabel: planBilledLabel(planBilled.flatMap(ofTurn)) };
  return groups.length >= 2 ? { groups } : null;
}

function recentDecisions(steps) {
  const out = steps
    .map((s, i) => ({ s, i, t: timeOf(s) }))
    .filter(({ s }) => s.decision && typeof s.decision === "object")
    .sort((a, b) => b.t - a.t || b.i - a.i)
    .slice(0, RECENT)
    .map(({ s }) => ({
      time: s.time, mode: str(s.mode), baseline: str(s.baseline), level: str(s.decision.level), ran: str(s.level),
      kind: str(s.decision.kind), confidence: finite(s.decision.confidence) ? s.decision.confidence : null,
      ready: typeof s.decision.ready === "boolean" ? s.decision.ready : null, at: str(s.decision.at), reason: str(s.decision.reason),
    }));
  return out.length ? out : null;
}

// ---- summary -------------------------------------------------------------------------------------

// Sums the records up for the range [since, now]. Old self-routing turns ({ period:
// "self-routing" }, from readSelfRoutingLog) are a closed period and are compared whole, whatever
// the range. Records before the range still serve two things: the effect estimate's price cells
// and the steps that audits in the range join to. The rollback check reads the last two weeks
// before `now`, so the caller passes records from that far back even for a shorter range.
export function summarizeRouter(records, { since = 0, now = Date.now() } = {}) {
  const list = (Array.isArray(records) ? records : []).filter((r) => r && typeof r === "object" && !Array.isArray(r));
  const self = list.filter((r) => r.period === "self-routing");
  const current = list.filter((r) => r.period !== "self-routing");
  const within = (from) => current.filter((r) => { const t = timeOf(r); return Number.isFinite(t) && t >= from && t <= now; });
  const byType = split(within(since));
  const recent = split(within(now - ROLLBACK.days * DAY));
  const every = split(within(-Infinity));
  const stepsOfTurn = new Map();
  for (const s of byType.step) {
    if (!str(s.turn)) continue;
    const l = stepsOfTurn.get(s.turn) ?? [];
    l.push(s);
    stepsOfTurn.set(s.turn, l);
  }
  const joinAudit = auditJoin(every.step);
  return {
    range: { since, now },
    overview: overview(byType, joinAudit),
    models: modelsSection(byType.step, every.step),
    levels: levels(byType.step, byType.turn, stepsOfTurn),
    effect: effect(byType.step, byType.signal, byType.audit, every.step),
    quality: quality(byType, recent, joinAudit),
    comparison: comparison(byType.turn, stepsOfTurn, byType.signal, self),
    recent: recentDecisions(byType.step),
  };
}

// ---- rendering -----------------------------------------------------------------------------------

const pct = (x) => (x === null || x === undefined ? "–" : `${Math.round(100 * x)}%`);
const money = (n) => (finite(n) ? `$${n.toFixed(4)}` : "–");
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function secs(ms) {
  if (!finite(ms)) return "–";
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  // whole seconds first, so 119.5s is 2m 0s and never 1m 60s
  const whole = Math.round(s);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}
function tokens(n) {
  if (!finite(n)) return "–";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
// a record's time as MM-DD HH:MM in UTC, the calendar the log is written in
const stamp = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toISOString().slice(5, 16).replace("T", " ") : "–".padEnd(11); };
const clip = (s, width) => (s.length <= width ? s : `${s.slice(0, Math.max(0, width - 1))}…`);
const cols = (cells, widths) => cells.map((c, i) => (i === 0 ? String(c).padEnd(widths[0]) : String(c).padStart(widths[i]))).join("");
const order = (keys) => [...keys].sort((a, b) => {
  const i = KINDS.indexOf(a), j = KINDS.indexOf(b);
  return (i < 0 ? KINDS.length + (a === "none" ? 0 : 1) : i) - (j < 0 ? KINDS.length + (b === "none" ? 0 : 1) : j) || a.localeCompare(b);
});

const SELF_SELECTED = {
  effect: "an estimate of output cost only, from self-selected steps: the router chose which to shift",
  quality: "self-selected: the router chose which turns to shift, so the rates compare the turns",
  comparison: "self-selected: each group is its own period's work, so averages compare the turns",
};

function renderOverview(o) {
  const out = ["Overview"];
  out.push(`  mode ${o.mode ?? "unknown"}${o.routerModel ? ` · router ${o.routerModel}` : ""}`);
  out.push(`  ${plural(o.turns, "turn")} · ${plural(o.steps, "step")} · ${plural(o.sessions, "session")}`);
  const unanswered = o.signals.unanswered ? ` (${o.signals.unanswered} unanswered)` : "";
  out.push(`  router: ${plural(o.decisions, "decision")}, ${plural(o.signals.classified + o.signals.unanswered, "signal")}${unanswered} · ${money(o.routerCostUsd)}`);
  if (o.latency.n) out.push(`  latency p50 ${secs(o.latency.p50)} · p95 ${secs(o.latency.p95)} (${plural(o.latency.n, "call")})`);
  const r = (x) => (x.of ? `${pct(x.ready / x.of)} (${x.ready} of ${x.of})` : "–");
  if (o.ready.turn.of || o.ready.step.of) out.push(`  ready in time: turn start ${r(o.ready.turn)} · mid-loop ${r(o.ready.step)}`);
  const downs = Object.entries(o.standDowns).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`);
  if (o.held.hook) downs.push(`held by hook ${o.held.hook}`);
  if (o.held.env) downs.push(`held by env ${o.held.env}`);
  if (downs.length) out.push(`  stand-downs: ${downs.join(" · ")}`);
  out.push(`  failures ${o.failures} · pauses ${o.pauses.events}${o.pauses.events ? ` (${plural(o.pauses.sessions, "session")})` : ""}`);
  if (o.audits.done || o.audits.pending) out.push(`  audits: ${o.audits.done} done, ${o.audits.pending} pending`);
  const g = o.goLive;
  if (g) {
    const head = g.status === "too few"
      ? `too few to judge (${plural(g.audits, "audit")}; needs ${MIN_GO_LIVE})`
      : `${g.status} (${plural(g.audits, "audit")}, ${plural(g.midLoop, "mid-loop decision")})`;
    const mark = (ok, x) => (x === null ? "no data" : ok ? "ok" : "fails");
    out.push(`  go-live (shadow): ${head}`);
    out.push(`    right or one level off ${pct(g.withinOne)} (needs ${pct(GO_LIVE.withinOne)}): ${mark(g.pass.withinOne, g.withinOne)}`);
    out.push(`    too low ${pct(g.tooLow)} (at most ${pct(GO_LIVE.tooLow)}): ${mark(g.pass.tooLow, g.tooLow)}`);
    out.push(`    mid-loop ready in time ${pct(g.midLoopReady)} (information only)`);
  }
  return out;
}

function renderModels(models) {
  const out = ["Models"];
  const W = [Math.max(18, ...models.map((m) => m.model.length + 2)), 7, 11, 10, 12];
  out.push(`  ${cols(["model", "steps", "cache hit", "out tok", "$/step"], W)}`);
  for (const m of models) out.push(`  ${cols([m.model, m.steps, pct(m.cacheHit), tokens(m.outputTokens), m.provider === "anthropic" ? money(m.costUsd) : "plan"], W)}`);
  return out;
}

function renderLevels(l) {
  const out = ["Levels"];
  const W = [12, 8, 8, 8, 8];
  const table = (title, t) => {
    if (!t) return;
    out.push(`  ${title}`);
    out.push(`  ${cols(["kind", "steps", "down", "same", "up"], W)}`);
    for (const k of order(Object.keys(t.kinds))) {
      const r = t.kinds[k];
      out.push(`  ${cols([k, r.steps, pct(r.down / r.steps), pct(r.same / r.steps), pct(r.up / r.steps)], W)}`);
    }
    const a = t.all;
    out.push(`  ${cols(["all", a.steps, pct(a.down / a.steps), pct(a.same / a.steps), pct(a.up / a.steps)], W)}`);
  };
  table("as run, against the user's level", l.asRun);
  table("would have, in shadow", l.wouldHave);
  const ran = Object.keys(l.ranAt).sort((a, b) => rank(a) - rank(b)).map((k) => `${k} ${l.ranAt[k]}`);
  if (ran.length) out.push(`  ran at: ${ran.join(" · ")}`);
  const sw = ["off", "shadow", "on"].filter((m) => l.switches[m]).map((m) => `${m} ${l.switches[m].perTurn.toFixed(1)} (${plural(l.switches[m].turns, "turn")})`);
  if (sw.length) out.push(`  switches per turn: ${sw.join(" · ")}`);
  return out;
}

function renderEffect(e) {
  const out = ["Effect"];
  const mw = Math.max(18, ...e.byModelLevel.map((r) => r.model.length + 2));
  const W = [mw, 7, 8, 10, 12, 10, 9];
  out.push(`  ${cols(["model", "level", "steps", "out tok", "out $/step", "$/step", "time"], W)}`);
  for (const r of e.byModelLevel) {
    const [outCost, cost] = r.planBilled ? ["plan", "plan"] : [money(r.outputCostUsd), money(r.costUsd)];
    out.push(`  ${cols([r.model, r.level, r.steps, tokens(r.outputTokens), outCost, cost, secs(r.ms)], W)}`);
  }
  out.push(`  downshifts: ${plural(e.down.steps, "step")}, ~${money(e.down.savedUsd)} saved · raises: ${plural(e.up.steps, "step")}, ~${money(e.up.extraUsd)} spent`);
  const net = e.netUsd >= 0 ? `~${money(e.netUsd)} saved` : `~${money(-e.netUsd)} spent`;
  out.push(`  router ${money(e.routerCostUsd)} · audits ${money(e.auditCostUsd)} · net ${net}`);
  out.push(`  ${SELF_SELECTED.effect}`);
  const b = { shadow: e.down.basis.shadow + e.up.basis.shadow, all: e.down.basis.all + e.up.basis.all, none: e.down.basis.none + e.up.basis.none };
  out.push(`  basis: ${b.shadow} from shadow cells, ${b.all} from all steps at the baseline, ${b.none} not estimated`);
  return out;
}

function renderQuality(q, width) {
  const out = ["Quality"];
  const c = q.corrections;
  if (c.down.turns || c.up.turns || c.neither.turns) {
    const W = [26, 7, 11, 8];
    out.push(`  ${cols(["corrections after turns", "turns", "corrected", "rate"], W)}`);
    for (const [label, r] of [["with a downshift", c.down], ["with a raise", c.up], ["with neither", c.neither]]) out.push(`  ${cols([label, r.turns, r.corrected, pct(r.rate)], W)}`);
    out.push(`  ${SELF_SELECTED.quality}`);
  }
  if (q.signals.classified || q.signals.unanswered) out.push(`  signals: ${q.signals.classified} classified, ${q.signals.unanswered} unanswered`);
  if (q.interrupted.of) {
    out.push(`  interrupted ${q.interrupted.turns} of ${plural(q.interrupted.of, "turn")} (${pct(q.interrupted.turns / q.interrupted.of)}) · redo in ${plural(q.redo.turns, "turn")} (${plural(q.redo.count, "edit")}) · failed checks ${q.failedChecks.total}`);
  }
  const a = q.audits;
  if (a) {
    out.push(`  audits: ${plural(a.n, "verdict")}${a.unanswered ? `, ${a.unanswered} unanswered` : ""}`);
    if (a.n) {
      const share = (k) => pct(a.verdicts[k] / a.n);
      out.push(`    right ${share("right")} · too low ${share("too low")} · too high ${share("too high")} · right or one level off ${pct(a.withinOne / a.n)}`);
      const W = [12, 8, 8, 9, 10];
      const table = (head, rows, keys) => {
        out.push(`  ${cols([head, "audits", "right", "too low", "too high"], W)}`);
        for (const k of keys) { const r = rows[k]; out.push(`  ${cols([k, r.n, pct(r.right / r.n), pct(r["too low"] / r.n), pct(r["too high"] / r.n)], W)}`); }
      };
      table("kind", a.byKind, order(Object.keys(a.byKind)));
      const dirs = ["down", "same", "up"].filter((d) => a.byDirection[d]);
      if (dirs.length) table("direction", a.byDirection, dirs);
    }
    if (a.misses.length) {
      out.push("  latest misses");
      for (const m of a.misses) out.push(clip(`    ${stamp(m.time)}  ${m.verdict} at ${m.level ?? "?"}, better ${m.better ?? "?"} · ${m.kind} · ${m.note ?? ""}`, width));
    }
  }
  const rb = q.rollback;
  const rc = rb.corrections;
  out.push(`  rollback check, last ${rb.days} days: ${rb.triggered ? "TRIGGERED" : "not triggered"}`);
  out.push(`    corrections after downshifts ${pct(rc.down.rate)} (${rc.down.corrected} of ${plural(rc.down.turns, "turn")}), after unrouted turns ${pct(rc.neither.rate)} (${rc.neither.corrected} of ${rc.neither.turns})`);
  const gap = rc.diffPoints === null ? "–" : `${rc.diffPoints >= 0 ? "+" : ""}${rc.diffPoints.toFixed(1)} points`;
  out.push(`    gap ${gap} (trigger above +${ROLLBACK.points}): ${rc.triggered ? "triggered" : "no"}`);
  const p = rb.pauses;
  out.push(`    pauses in ${p.paused} of ${plural(p.sessions, "routed session")} (${pct(p.share)}, trigger above ${pct(ROLLBACK.pauseShare)}): ${p.triggered ? "triggered" : "no"}`);
  return out;
}

function renderComparison(c) {
  const out = ["Comparison"];
  const W = [14, 7, 7, 10, 10, 9, 9, 7, 7, 12];
  const left = c.planBilledTurns > 0 ? `  ${c.planBilledTurns} ${c.planBilledLabel ?? "plan-billed"} turns left out: plan-billed, no dollar comparison` : null;
  // fewer than two groups: only the plan-billed line is worth printing
  if (c.groups.length < 2) { if (left) out.push(left); return out; }
  out.push(`  ${cols(["per turn", "turns", "steps", "main $", "router $", "out tok", "time", "down", "up", "corrected"], W)}`);
  for (const g of c.groups) {
    const corrected = g.corrected ? `${pct(g.corrected.rate)} of ${g.corrected.turns}` : "–";
    out.push(`  ${cols([g.name, g.turns, finite(g.stepsPerTurn) ? g.stepsPerTurn.toFixed(1) : "–", money(g.mainCostUsd), money(g.routerCostUsd), tokens(g.outputTokens), secs(g.ms), pct(g.down), pct(g.up), corrected], W)}`);
  }
  const self = c.groups.find((g) => g.name === "self-routing");
  if (self && self.from) out.push(`  self-routing is the Route tool's whole period, ${self.from.slice(0, 10)} to ${self.to.slice(0, 10)}, whatever the range`);
  out.push(`  ${SELF_SELECTED.comparison}`);
  if (left) out.push(left);
  return out;
}

function renderRecent(r, width) {
  const out = ["Recent decisions"];
  for (const d of r) {
    const move = `${d.baseline ?? "?"}→${d.level ?? "none"}`;
    const conf = d.confidence === null ? "  – " : d.confidence.toFixed(2);
    out.push(clip(`  ${stamp(d.time)} ${(d.mode ?? "?").padEnd(6)} ${move.padEnd(13)} ${(d.kind ?? "–").padEnd(6)} ${conf} ${d.reason ?? ""}`, width));
  }
  return out;
}

// The report as terminal text, sections in order, each skipped when empty. Free text (reasons and
// audit notes) is cut to `width`; the tables are laid out to fit 100 columns.
export function renderRouterStats(summary, { width = 100 } = {}) {
  const { range = { since: 0, now: Date.now() } } = summary ?? {};
  const days = Math.round((range.now - range.since) / DAY);
  const span = range.since > 0 ? `the last ${plural(days, "day")}` : "all time";
  const sections = [
    summary?.overview && renderOverview(summary.overview),
    summary?.models && renderModels(summary.models),
    summary?.levels && renderLevels(summary.levels),
    summary?.effect && renderEffect(summary.effect),
    summary?.quality && renderQuality(summary.quality, width),
    summary?.comparison && renderComparison(summary.comparison),
    summary?.recent && renderRecent(summary.recent, width),
  ].filter(Boolean);
  if (!sections.length) {
    return range.since > 0 ? `Effort router: nothing logged in ${span}. Try /route stats all.` : "Effort router: nothing logged yet (all time).";
  }
  const head = range.since > 0 ? `Effort router, last ${plural(days, "day")} (since ${day(range.since)})` : "Effort router, all time";
  return [head, ...sections.flatMap((s) => ["", ...s])].join("\n");
}

