// The effort router's runtime: the one stateful module. It owns the main session's turns and
// steps, the decision in flight, the turn-start wait, the effort lines, shadow mode, the
// stand-downs, the spending caps, the telemetry records, the signals and the idle audits. It has
// no upstream imports: everything upstream comes in through configureRouter, which
// ensureRouterConfigured (meow-router-query.js) calls once per process, so it runs in tests with
// stand-ins.
//
// How a turn goes, as patch 74 calls in (spec §2–§4):
// - onUserTurn: a main turn starts. The level returns to the user's, the turn-start decision
//   starts (unless the last request showed the turn can't be routed), and the user's message is
//   classified against the previous turn.
// - beforeRequest, then levelForRequest: each main request. In mode on the turn's first request
//   waits up to turnStartWaitMs for the turn-start decision. Every request gets the level the
//   router has committed for it, and reports through ran() the level it went out at.
// - recordUsage: the request's usage, cost and timing, once its response is in.
// - onToolCallsDispatched: the step's tools start, and so does the decision for the next step.
// - onToolResults: the step's tool results.
// - stepLine: where the query loop builds the next request. A decision that is back by then
//   applies there; in mode on a change of level comes back as an effort line for the tool-result
//   turn, and the step's record is written.
// - endTurn: the turn ends; its last step and turn records are written once its usage is in.
//
// Why mid-loop levels only change at a line: the API applies a request's per-message marker only
// after a user turn with new input. Mid-loop that input is the effort line, so the level a
// request runs at is the one the turn's first request or its last line named. The router keeps
// that level as `committed` and asks every mid-loop request for exactly it, so the marker, the
// line and the logged level always agree. A decision that lands after the line point waits for
// the next step's line. Where upstream still drops the line's marker (it folds a system reminder
// into a tool result when it repairs a turn's tool results), the first request after the line
// reports a level other than the line's through ran(): the router re-syncs to the level that ran,
// and the line counts as not applied (no switch, its row taken back); the next line point tries
// again.
//
// A registry id (meow-models.js) takes no effort line: the line would change the conversation's
// prefix and miss the provider's prompt cache. Its request hands the router the registry entry's
// effortPerRequest as perMessage (patch 74), so the router stands down (no-per-message) where an
// effort change misses that cache, and elsewhere routes as for a native model, except that
// stepLine returns no line: the level it commits goes top-level on the next request, which asks
// for exactly the committed level as every mid-loop request does.
//
// Nothing here throws into a request: every entry point is wrapped, and a failure is a step at
// the user's level that counts toward the router's pause. One main session per process; a change
// of session id resets it.
import { THRESHOLDS, initialState, rank, reduce, shouldAsk, toolCategory } from "./meow-router.js";
import { buildDigest, describeToolResult, messageText } from "./meow-router-digest.js";
import { ROUTER_MODELS, decide } from "./meow-router-client.js";
import { monthSpend, readRouterLog, redact, stepRecord, turnRecord, writeRecord } from "./meow-router-log.js";
import { foreignProviderOf } from "./meow-models.js";
import {
  AUDIT_MODELS,
  auditProbability,
  auditStep,
  classifyNextMessage,
  excerptAround,
  isPrompt,
  markForAudit,
  readTranscript,
  redoCount,
  transcriptPathFor,
} from "./meow-router-quality.js";

// The meta line the query loop adds to the tool-result turn when the level changes mid-loop.
export const EFFORT_LINE = (level) => `<system-reminder>Effort: ${level}.</system-reminder>`;

// how long a turn's end waits for its last request's usage before writing the records without it
const USAGE_WAIT_MS = 2000;
// the reasons a router switch records (`switchWhy`); a rebase is the user's level, not a switch
const SWITCH_WHYS = ["decision", "failure-raise", "held-raise"];
// what one audit is taken to cost until the log holds a few to go by
const AUDIT_COST_USD = 0.05;
const AUDIT_COST_SAMPLES = 3;
// the projected steps a month that audit sampling divides by never falls below this
const MIN_STEPS_PER_MONTH = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_MS = 30 * DAY_MS;
const DEFAULT_ROUTER_MODEL = "haiku-high";
const MODES = ["off", "shadow", "on"];

const isString = (v) => typeof v === "string" && v !== "";
const finite = (v) => typeof v === "number" && Number.isFinite(v);
// a level the user's setting can hold: one of LEVELS, or max
const isLevel = (v) => rank(v) >= 0;
const iso = (t) => {
  const d = new Date(t);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};

// ---- configuration --------------------------------------------------------------------------

function defaults() {
  return {
    query: null,
    settings: () => ({}),
    sessionId: () => null,
    now: () => Date.now(),
    random: () => Math.random(),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) },
    log: writeRecord,
    readLog: readRouterLog,
    envEffort: () => undefined,
    priceOutput: () => null,
  };
}
let cfg = defaults();

// The settings the router reads, with readSubagentSettings' defaults. Settings that can't be read
// (before a session allows its config, as in some tests) read as the router off.
function readSettings() {
  let s = null;
  try {
    const got = cfg.settings();
    if (got && typeof got === "object") s = got;
  } catch {}
  s = s ?? {};
  const budget = (v, d) => (finite(v) && v >= 0 ? v : d);
  return {
    routerMode: MODES.includes(s.routerMode) ? s.routerMode : "off",
    routerModel: Object.hasOwn(ROUTER_MODELS, String(s.routerModel)) ? s.routerModel : DEFAULT_ROUTER_MODEL,
    routerTiming: s.routerTiming === "step" ? "step" : "points",
    routerRows: s.routerRows !== false,
    routerBudget: budget(s.routerBudget, 20),
    routerAuditBudget: budget(s.routerAuditBudget, 5),
    routerAuditModel: Object.hasOwn(AUDIT_MODELS, String(s.routerAuditModel)) ? s.routerAuditModel : "opus-medium",
    maxEffort: isString(s.maxEffort) ? s.maxEffort : null,
  };
}

// ---- the session's state ----------------------------------------------------------------------

function freshState() {
  return {
    policy: initialState(), // the reducer's state: baseline, level in force, hold, recent, failures, pause
    session: undefined, // the session id the state belongs to
    headless: false, // a headless or SDK run: nothing is routed or written for the rest of the process
    mode: undefined, // the last mode seen, for mode records
    standing: null, // the stand-down period in force, for stand-down and stand-up records
    hookHeld: false, // the last turn's first request was held by a hook's effort
    turn: null, // the main turn in progress
    step: null, // the step whose request went out last and whose record isn't written yet
    ending: null, // an ended turn waiting for its last usage: { turn, step, timer }
    inflight: null, // the decision call in flight
    ready: null, // a decision that came back and hasn't applied yet: { call, decision }
    epoch: 0, // bumped whenever decisions in flight must be dropped
    committed: null, // the level this turn's mid-loop requests run at (see the header)
    routedTurn: false, // the router has set this turn's level itself (a routed first request, a line)
    committedByRouter: false, // `committed` is a level the router chose, not the user's level
    fresh: true, // the next request carries new input (a turn's start, a reset), so its level counts
    next: null, // what the last line point decided for the next step: { turn, switched, switchWhy, line }
    previous: null, // the last turn, kept in memory for the next turn's classification
    credentials: undefined, // the main session's latest credentials, for the side queries
    lastCeiling: null, // the last request's { model, ceiling }
    shown: null, // the display store's level
    changes: [], // changes applied since takeRouterChanges last ran
    waiters: new Set(), // the turn-start wait's release functions
    idle: null, // the idle-audit timer
    marked: new Set(), // request ids of this process's steps marked for audit and not audited yet
    auditing: new Set(), // request ids an audit is running for
    unauditable: new Set(), // request ids with no excerpt to audit
    idleRun: false, // an idle audit run is going
    spend: {
      readAt: null,
      base: { router: 0, audit: 0 }, // the month's spend in the log at the last read
      incurred: { router: 0, audit: 0 }, // this process's spend, ever
      written: { router: 0, audit: 0 }, // this process's spend that went into written records, ever
      mark: { router: 0, audit: 0 }, // `written` at the last read, which the read already counts
      stepsPerMonth: MIN_STEPS_PER_MONTH,
      auditCost: AUDIT_COST_USD,
    },
  };
}
let rt = freshState();
// display subscribers outlive configureRouter: the footer may subscribe before the first request
const listeners = new Set();

// Starts the router afresh with upstream's functions (called once per process). `query` is the side
// query, `settings` reads readSubagentSettings(), `sessionId` the current session id, `envEffort`
// CLAUDE_CODE_EFFORT_LEVEL's level or undefined, and `priceOutput(model, tokens)` prices output
// tokens in USD. `now`, `random`, `timers`, `log` and `readLog` default to the clock, Math.random,
// the global timers, writeRecord and readRouterLog.
export function configureRouter(options = {}) {
  try {
    stopAll();
    const o = options && typeof options === "object" ? options : {};
    const next = defaults();
    for (const key of ["query", "settings", "sessionId", "now", "random", "log", "readLog", "envEffort", "priceOutput"]) {
      if (typeof o[key] === "function") next[key] = o[key];
    }
    if (o.timers && typeof o.timers.setTimeout === "function" && typeof o.timers.clearTimeout === "function") next.timers = o.timers;
    cfg = next;
    const shown = rt.shown;
    rt = freshState();
    if (shown !== null) notify();
  } catch {}
}

// Every decision in flight aborted, every wait released, every timer stopped.
function stopAll() {
  rt.epoch += 1;
  abortInflight();
  releaseWaiters();
  cancel(rt.idle);
  rt.idle = null;
  if (rt.ending) cancel(rt.ending.timer);
}

// A failure inside the router counts toward the pause, and the caller gets `fallback`: the step
// runs at the user's level.
function guard(fn, fallback) {
  try {
    return fn();
  } catch {
    try {
      failure("error");
    } catch {}
    return fallback;
  }
}

// An unref'd timer that only fires for the state it was set for.
function later(ms, fn) {
  const owner = rt;
  try {
    const handle = cfg.timers.setTimeout(() => {
      if (rt === owner) guard(fn);
    }, ms);
    try {
      handle?.unref?.();
    } catch {}
    return handle ?? null;
  } catch {
    return null;
  }
}
function cancel(handle) {
  if (handle == null) return;
  try {
    cfg.timers.clearTimeout(handle);
  } catch {}
}

function write(record) {
  if (rt.headless) return false;
  try {
    return cfg.log(record) !== false;
  } catch {
    return false;
  }
}

function sessionRecord(event, reason, session = rt.session) {
  write({ v: 1, type: "session", time: iso(cfg.now()), session: session ?? null, event, mode: rt.mode ?? null, reason: reason ?? null });
}

// Another session (resumed, or switched to) starts from the user's level.
function follow() {
  let id = null;
  try {
    const v = cfg.sessionId();
    if (isString(v)) id = v;
  } catch {}
  if (rt.session !== undefined && id !== rt.session) reset(true);
  rt.session = id;
}

function noteMode(mode) {
  const changed = rt.mode !== undefined && rt.mode !== mode;
  rt.mode = mode;
  if (changed) sessionRecord("mode", null);
}

// Stand-down periods start and end with a session record; mode off and the pause have records
// of their own.
function noteStandDown(reason) {
  const next = reason && reason !== "off" && reason !== "paused" ? reason : null;
  if (next === rt.standing) return;
  if (rt.standing && !next) sessionRecord("stand-up", rt.standing);
  if (next) sessionRecord("stand-down", next);
  rt.standing = next;
}

function failure(reason) {
  const was = rt.policy.paused;
  rt.policy = reduce(rt.policy, { type: "failure" }).state;
  if (!was && rt.policy.paused) sessionRecord("pause", reason);
}

// ---- the display store ------------------------------------------------------------------------

function notify() {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {}
  }
}
function setShown(level) {
  if (level === rt.shown) return;
  rt.shown = level;
  notify();
}

// The level the main session's last request ran at when the router set it and it differs from
// the user's, else null. A string or null, so a useSyncExternalStore snapshot is stable.
export function routerLevel() {
  return rt.shown;
}
export function subscribeRouterLevel(fn) {
  if (typeof fn !== "function") return () => {};
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

// The level changes applied since the last call, for the display-only transcript rows: empty
// unless the mode is on and routerRows is on.
export function takeRouterChanges() {
  return guard(() => {
    const s = readSettings();
    const out = s.routerMode === "on" && s.routerRows ? rt.changes : [];
    rt.changes = [];
    return out;
  }, []);
}

// ---- spend ------------------------------------------------------------------------------------

// Reads the month's spend from the log: once, then again when spendRefreshMs has passed, wherever
// it is next needed; never per step. Also reads the steps of the last 30 days (the projection
// audit sampling divides by) and what audits have cost.
function readSpend() {
  const sp = rt.spend;
  const t = cfg.now();
  sp.readAt = t;
  const date = new Date(t);
  let records = [];
  try {
    const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const got = cfg.readLog({ since: Math.min(monthStart, t - LOOKBACK_MS), until: t });
    if (Array.isArray(got)) records = got;
  } catch {}
  sp.base = { router: monthSpend(records, "router", date), audit: monthSpend(records, "audit", date) };
  sp.mark = { ...sp.written };
  let steps = 0;
  const costs = [];
  for (const r of records) {
    if (!r || typeof r !== "object") continue;
    const at = Date.parse(r.time);
    if (!Number.isFinite(at) || at < t - LOOKBACK_MS) continue;
    if (r.type === "step") steps += 1;
    else if (r.type === "audit" && finite(r.costUsd) && r.costUsd > 0) costs.push(r.costUsd);
  }
  sp.stepsPerMonth = Math.max(MIN_STEPS_PER_MONTH, steps);
  if (costs.length >= AUDIT_COST_SAMPLES) sp.auditCost = costs.reduce((a, b) => a + b, 0) / costs.length;
}

// The month's spend: the log at the last read, plus this process's spend since that the log
// didn't hold then (what it has written since is in `written` past `mark`; what it hasn't written
// yet is in `incurred` past `written`).
function spent(kind) {
  const sp = rt.spend;
  if (sp.readAt === null || cfg.now() - sp.readAt >= THRESHOLDS.spendRefreshMs) readSpend();
  return sp.base[kind] + sp.incurred[kind] - sp.mark[kind];
}
const overBudget = (s) => spent("router") >= s.routerBudget;
function incur(kind, cost) {
  if (finite(cost) && cost > 0) rt.spend.incurred[kind] += cost;
}
function wrote(kind, cost) {
  if (finite(cost) && cost > 0) rt.spend.written[kind] += cost;
}

// ---- decisions --------------------------------------------------------------------------------

// The side query with the main session's latest credentials.
function routerQuery(args) {
  return cfg.query({ ...args, credentials: rt.credentials });
}

function abortInflight() {
  const call = rt.inflight;
  rt.inflight = null;
  if (call) {
    try {
      call.controller.abort();
    } catch {}
  }
}

function releaseWaiters() {
  const waiters = [...rt.waiters];
  rt.waiters.clear();
  for (const done of waiters) {
    try {
      done();
    } catch {}
  }
}

// Asks the router for the level of step `forStep` of the current turn: 0 at the turn's start,
// the next step's index when a step's tools are dispatched. A newer call supersedes the one in
// flight, which is aborted and is not a failure.
function startDecision(at, forStep, input, failedSeen = false) {
  abortInflight();
  if (typeof cfg.query !== "function") return;
  // built before the call counts as in flight, so a digest that can't be built leaves nothing
  // for the turn's first request to wait on; it counts as a failure
  let digest;
  try {
    digest = buildDigest(input);
  } catch {
    failure("error");
    return;
  }
  const call = {
    at,
    forStep,
    turn: rt.turn,
    epoch: rt.epoch,
    controller: new AbortController(),
    startedAt: cfg.now(),
    choice: readSettings().routerModel,
    failedSeen,
  };
  rt.inflight = call;
  const owner = rt;
  Promise.resolve(
    decide({
      digest,
      choice: call.choice,
      query: routerQuery,
      signal: call.controller.signal,
      timeoutMs: THRESHOLDS.decisionTimeoutMs,
      now: cfg.now,
    }),
  ).then(
    (res) => {
      if (rt === owner) guard(() => landed(call, res));
    },
    () => {},
  );
}

function tokensOf(u) {
  if (!u || typeof u !== "object") return null;
  const n = (...vals) => vals.find(finite) ?? null;
  return { input: n(u.input_tokens, u.input), output: n(u.output_tokens, u.output), cacheRead: n(u.cache_read_input_tokens, u.cacheRead) };
}

// The step record's `decision`. A failed call keeps its model, latency, tokens and cost, with no
// level, and was never ready.
function decisionRecord(call, res, ready) {
  const d = res.ok === true && res.decision ? res.decision : null;
  return {
    at: call.at,
    level: d ? d.level : null,
    confidence: d ? d.confidence : null,
    kind: d ? d.kind : null,
    reason: d ? d.reason : null,
    routerModel: call.choice ?? null,
    latencyMs: finite(res.latencyMs) ? res.latencyMs : null,
    ready: d ? ready : false,
    tokens: tokensOf(res.usage),
    costUsd: finite(res.costUsd) ? res.costUsd : 0,
  };
}

// A call came back. Its cost always counts. An aborted call (superseded, or its turn ended) is
// not a decision. One whose turn ended, or that a reset or a new baseline dropped, is dropped
// here too, so it never applies to another turn. A timeout, API error or malformed answer counts
// toward the pause. A decision waits in `ready` for its application point, replacing an older
// one that hasn't applied.
function landed(call, res) {
  if (rt.inflight === call) rt.inflight = null;
  const cost = finite(res?.costUsd) ? res.costUsd : 0;
  incur("router", cost);
  const turn = call.turn;
  if (turn && !turn.written && cost > 0) turn.costs.set(call.forStep, (turn.costs.get(call.forStep) ?? 0) + cost);
  // only this turn's own turn-start call ends the first request's wait, never a late abort of an
  // older call
  if (call.at === "turn" && turn === rt.turn) releaseWaiters();
  if (!res || res.error === "aborted") return;
  if (!turn || turn !== rt.turn || turn.ended || call.epoch !== rt.epoch) return;
  if (res.ok !== true) {
    turn.decisions.set(call.forStep, decisionRecord(call, res, false));
    failure(res.error);
    return;
  }
  // ready in time: back before the request it was for was built (turn start), or before the line
  // point of the step before it (mid-loop)
  const ready = call.at === "turn" ? turn.firstRequestAt === null : turn.lastLine < call.forStep - 1;
  turn.decisions.set(call.forStep, decisionRecord(call, res, ready));
  // a decision back is the end of a run of failures, whether or not it applies
  rt.policy = { ...rt.policy, failures: 0 };
  rt.ready = { call, decision: res.decision };
}

// Whether the router acts on this step now: a step it routes (not stood down or held), in mode
// shadow or on, not paused and within the month's budget.
function stepActive(step, s) {
  return step.active && (s.routerMode === "shadow" || s.routerMode === "on") && !rt.policy.paused && !overBudget(s);
}

// ---- turns ------------------------------------------------------------------------------------

function newTurn({ id, human, request, baseline }) {
  return {
    id,
    human,
    request,
    baseline,
    session: rt.session,
    start: cfg.now(),
    end: null,
    ended: false,
    interrupted: false,
    written: false,
    nextIndex: 0,
    firstRequestAt: null, // when its first request was built
    lastLine: -1, // the last step whose line point has passed
    decisions: new Map(), // step index → the decision made for that step, as recorded
    costs: new Map(), // step index → router spend for that step not yet in a record
    steps: [], // the written steps' facts the turn record sums
    lastRouted: baseline, // the router's level for the step before, for audit oversampling
    prevCategory: null,
    lastFailed: false,
    lastResults: [], // the last step's results, for the next decision's digest (memory only)
    byCategory: { read: 0, edit: 0, shell: 0, agents: 0, other: 0 },
    dispatched: 0,
    failedSteps: 0,
    failedChecks: 0,
    redoSteps: [], // [{ tools: [{ name, path, ok, failedCheck }] }] for redoCount (memory only)
  };
}

function replyText(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return messageText(v);
  if (v && typeof v === "object") return messageText(v.message?.content ?? v.content);
  return "";
}

// Every main turn: the user's own message, or one the session started (a task notification);
// `human` tells which. `baseline` is the level the turn's requests will run at before any
// routing. Returns the turn's token, which its own end hands back to endTurn (undefined when no
// turn started: a headless run, or a failure).
export function onUserTurn(args) {
  return guard(() => startTurn(args && typeof args === "object" ? args : {}), undefined);
}

function startTurn({ messages, human, baseline, model }) {
  if (rt.headless) return;
  follow();
  flushEnding();
  if (rt.turn) closeTurn(rt.turn, { wait: false });
  else if (rt.step) closeStep(rt.step);
  cancel(rt.idle);
  rt.idle = null;
  const s = readSettings();
  noteMode(s.routerMode);
  const list = Array.isArray(messages) ? messages.filter((m) => m && typeof m === "object") : [];
  // The turn's id is the uuid of its first new message that starts a turn by the test
  // transcriptSteps uses (the user's prompt, or a task notification; not a command echo, a
  // compaction summary or a meta message), so the ids in the records match the transcript's.
  const prompt = list.find(isPrompt) ?? list[0] ?? null;
  const base = isLevel(baseline) ? baseline : null;
  const ceiling = rt.lastCeiling && rt.lastCeiling.model === model ? rt.lastCeiling.ceiling : null;

  rt.epoch += 1;
  abortInflight();
  rt.ready = null;
  rt.next = null;
  releaseWaiters();
  rt.policy = reduce(rt.policy, { type: "turn_start", baseline: base, ceiling }).state;
  rt.committed = null;
  rt.routedTurn = false;
  rt.committedByRouter = false;
  rt.fresh = true;
  rt.changes = [];
  setShown(null);
  const turn = (rt.turn = newTurn({
    id: isString(prompt?.uuid) ? prompt.uuid : null,
    human: human === true,
    request: messageText(prompt?.message?.content ?? prompt?.content),
    baseline: base,
  }));
  const token = Object.freeze({});
  turn.token = token;

  // the user's message against the previous turn, once
  const previous = rt.previous;
  rt.previous = null;
  if (human === true && previous && s.routerMode !== "off" && !overBudget(s)) classify(previous, turn, s);

  // A turn the router can't route asks nothing, so its first request waits for nothing: the last
  // request on this model could carry no per-message effort (or no effort at all), or a hook held
  // the last turn's first request. The next request that can be routed clears either, so after a
  // change of model or hook at most one turn starts without a turn-start decision.
  const unfit = (rt.standing === "no-per-message" || rt.standing === "no-effort") && rt.lastCeiling?.model === model;
  if (unfit || rt.hookHeld) return token;
  if ((s.routerMode === "shadow" || s.routerMode === "on") && !rt.policy.paused && base !== null && !overBudget(s) && cfg.envEffort() == null) {
    startDecision("turn", 0, {
      request: turn.request,
      baseline: base,
      caps: [s.maxEffort].filter(isString),
      level: rt.policy.level,
      step: 0,
      minutes: 0,
      soFar: { steps: 0, byCategory: turn.byCategory, failedSteps: 0 },
      assistant: null,
      results: [],
      recent: rt.policy.recent,
    });
  }
  return token;
}

function classify(previous, turn, s) {
  if (typeof cfg.query !== "function") return;
  const { model, effort } = ROUTER_MODELS[s.routerModel];
  const owner = rt;
  const session = rt.session;
  Promise.resolve(
    classifyNextMessage({
      previous: { request: previous.request, lastReply: previous.lastReply },
      message: turn.request,
      query: routerQuery,
      model,
      effort,
    }),
  ).then(
    (res) => {
      if (rt !== owner || rt.headless || !res) return;
      guard(() => {
        const cost = finite(res.costUsd) ? res.costUsd : 0;
        incur("router", cost);
        const record = { v: 1, type: "signal", time: iso(cfg.now()), session, turn: previous.id ?? null, kind: res.kind ?? null, severity: res.severity ?? null, costUsd: cost };
        if (write(record)) wrote("router", cost);
      });
    },
    () => {},
  );
}

// The turn's end: anything in flight is aborted and a decision that lands later is dropped. The
// last step's record and the turn record wait for the last request's usage, up to USAGE_WAIT_MS.
// `lastReply` stays in memory for the next turn's classification. `turn` is the token onUserTurn
// returned: a turn's end closes only its own turn. A turn cancelled with Esc can still be unwinding
// when the next one starts, and its end must not close the new one. Without a token, the current
// turn ends.
export function endTurn(args) {
  guard(() => {
    if (rt.headless) return;
    follow();
    const { turn, interrupted, lastReply } = args && typeof args === "object" ? args : {};
    if (!rt.turn) return;
    if (turn !== undefined && rt.turn.token !== turn) return;
    closeTurn(rt.turn, { interrupted, lastReply, wait: true });
    scheduleAudits();
  });
}

function closeTurn(turn, { interrupted = false, lastReply, wait }) {
  turn.ended = true;
  turn.end = cfg.now();
  turn.interrupted = interrupted === true;
  if (rt.turn === turn) rt.turn = null;
  rt.epoch += 1;
  abortInflight();
  rt.ready = null;
  rt.next = null;
  releaseWaiters();
  rt.previous = { id: turn.id, request: turn.request, lastReply: replyText(lastReply) };
  const step = rt.step && rt.step.turn === turn && !rt.step.written ? rt.step : null;
  if (step) rt.step = null;
  flushEnding();
  if (step && !step.hasUsage && wait) rt.ending = { turn, step, timer: later(USAGE_WAIT_MS, flushEnding) };
  else writeTurn(turn, step);
}

function flushEnding() {
  const e = rt.ending;
  if (!e) return;
  rt.ending = null;
  cancel(e.timer);
  writeTurn(e.turn, e.step);
}

function writeTurn(turn, lastStep) {
  if (turn.written) return;
  if (lastStep) closeStep(lastStep, true);
  turn.written = true;
  // router spend no step record took (a decision for a step that never ran)
  let routerCostUsd = 0;
  for (const v of turn.costs.values()) routerCostUsd += v;
  turn.costs.clear();
  const levels = {};
  const wouldHave = {};
  let down = false;
  let up = false;
  let switches = 0;
  let mainCostUsd = 0;
  for (const st of turn.steps) {
    if (isString(st.level)) levels[st.level] = (levels[st.level] ?? 0) + 1;
    if (isString(st.wouldHave)) wouldHave[st.wouldHave] = (wouldHave[st.wouldHave] ?? 0) + 1;
    // down and up are the router's: a level a hook or the env held, or the user's own earlier
    // level after an /effort change, is not counted
    if (st.why === "router" && isLevel(st.level) && isLevel(st.baseline)) {
      if (rank(st.level) < rank(st.baseline)) down = true;
      if (rank(st.level) > rank(st.baseline)) up = true;
    }
    if (st.switched) switches += 1;
    if (finite(st.costUsd)) mainCostUsd += st.costUsd;
    routerCostUsd += st.routerCostUsd;
  }
  write(
    turnRecord({
      time: iso(turn.end),
      session: turn.session,
      turn: turn.id,
      human: turn.human,
      start: iso(turn.start),
      end: iso(turn.end),
      steps: turn.steps.length,
      levels,
      wouldHave,
      switches,
      down,
      up,
      mainCostUsd,
      routerCostUsd,
      ms: turn.end - turn.start,
      interrupted: turn.interrupted,
      failedChecks: turn.failedChecks,
      redo: redoCount(turn.redoSteps),
    }),
  );
}

// /clear, compaction and a session switch: anything in flight is aborted and the router returns
// to its initial state. A turn that goes on after a compaction keeps its telemetry; its next
// request carries new input (the summary), so the level it asks for counts from there. A pause
// holds for the rest of the session: compaction keeps it, and only a change of session lifts it,
// which includes /clear (it gives the conversation a new session id).
export function onReset() {
  guard(() => {
    if (rt.headless) return;
    follow();
    reset(false);
  });
}

function reset(sessionChanged) {
  const wasPaused = rt.policy.paused;
  const session = rt.session;
  rt.epoch += 1;
  abortInflight();
  rt.ready = null;
  rt.next = null;
  releaseWaiters();
  if (sessionChanged) {
    flushEnding();
    if (rt.turn) closeTurn(rt.turn, { interrupted: true, wait: false });
    else if (rt.step) closeStep(rt.step);
    rt.previous = null;
    rt.standing = null;
    rt.hookHeld = false;
    rt.marked.clear();
    cancel(rt.idle);
    rt.idle = null;
  }
  rt.policy = sessionChanged ? initialState() : { ...initialState(), paused: wasPaused };
  rt.committed = null;
  rt.routedTurn = false;
  rt.committedByRouter = false;
  rt.fresh = true;
  rt.changes = [];
  setShown(null);
  if (wasPaused && sessionChanged) sessionRecord("resume", "reset", session);
}

// A headless or SDK run is neither routed nor logged; a turn already started is dropped unwritten.
function goHeadless() {
  stopAll();
  rt.headless = true;
  rt.ready = null;
  rt.turn = null;
  rt.step = null;
  rt.ending = null;
  rt.previous = null;
  rt.changes = [];
  rt.marked.clear();
  setShown(null);
}

// ---- requests ---------------------------------------------------------------------------------

// The request builder awaits this before its effort code. In mode on, the turn's first request
// waits for the turn-start decision until turnStartWaitMs after it started; every other request,
// and every request in shadow, goes at once.
export function beforeRequest() {
  try {
    if (rt.headless) return Promise.resolve();
    follow();
    const turn = rt.turn;
    const call = rt.inflight;
    if (!turn || turn.firstRequestAt !== null || !call || call.at !== "turn" || call.turn !== turn) return Promise.resolve();
    if (readSettings().routerMode !== "on") return Promise.resolve();
    const left = call.startedAt + THRESHOLDS.turnStartWaitMs - cfg.now();
    if (!(left > 0)) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        rt.waiters.delete(done);
        cancel(timer);
        resolve();
      };
      rt.waiters.add(done);
      timer = later(left, done);
    });
  } catch {
    try {
      failure("error");
    } catch {}
    return Promise.resolve();
  }
}

const standAside = () => ({ effort: undefined, ran() {} });

function openStep(turn) {
  const facts = rt.next && rt.next.turn === turn ? rt.next : null;
  rt.next = null;
  return {
    turn,
    index: turn ? turn.nextIndex++ : null,
    start: cfg.now(),
    written: false,
    hasUsage: false,
    active: false,
    routable: false,
    model: null,
    provider: null,
    mode: null,
    baseline: null,
    caps: [],
    ceiling: null,
    level: null,
    why: null,
    standDown: null,
    effort: undefined,
    wouldHave: null,
    kind: null,
    switched: facts ? facts.switched : false,
    switchWhy: facts ? facts.switchWhy : null,
    line: facts ? facts.line : false,
    lineFacts: facts && facts.line ? facts : null, // the line this request follows, until it ran at the line's level
    usage: null,
    costUsd: null,
    outputCostUsd: null,
    ms: null,
    ttftMs: null,
    thinkingMs: null,
    requestId: null,
    messageUuid: null,
    calls: [],
    tools: [],
    text: "",
    outcome: null,
    failed: false,
  };
}

// The level for one main request, from inside the request builder's effort code (synchronous).
// `baseline` is the level the user's setting resolves to for it (undefined where the model takes
// no effort), `perMessage` whether it can carry the per-message marker, `ceiling` the model's,
// `turnEffort` the permission layer's turn effort (a cap), `hookEffort` a hook's turn effort (a
// hold). Returns { effort, ran }: `effort` the level to apply, undefined for the user's own;
// `ran(level)` for the level the request went out at. `levelFor` is accepted for the request's
// own resolution; the holds and the ceiling it applies are handled here already.
export function levelForRequest(args) {
  return guard(() => routeRequest(args && typeof args === "object" ? args : {}), standAside());
}

function routeRequest({ model, baseline, perMessage, ceiling, turnEffort, hookEffort, querySource, credentials }) {
  if (rt.headless) return standAside();
  if (typeof querySource !== "string" || !querySource.startsWith("repl_main_thread")) {
    goHeadless();
    return standAside();
  }
  follow();
  if (credentials !== undefined) rt.credentials = credentials;
  const s = readSettings();
  noteMode(s.routerMode);
  const turn = rt.turn;
  const base = isLevel(baseline) ? baseline : null;
  const ceil = isString(ceiling) ? ceiling : null;
  rt.lastCeiling = { model, ceiling: ceil };

  // a call before the open step's response came back is a retry of that step
  let step = rt.step;
  const retry = !!step && !step.written && !step.hasUsage && step.turn === turn;
  if (!retry) {
    // a request with no line point since the last one (a continuation without tools)
    if (step && !step.written) closeStep(step);
    step = rt.step = openStep(turn);
  }
  step.model = isString(model) ? model : null;
  // the provider that serves it: a registry id's takes no effort line (see stepLine)
  step.provider = foreignProviderOf(step.model) ?? "anthropic";
  step.mode = s.routerMode;
  step.baseline = base;
  step.caps = [s.maxEffort, turnEffort].filter(isString);
  step.ceiling = ceil;

  const standDown =
    s.routerMode === "off" ? "off"
    : base === null ? "no-effort"
    : perMessage !== true ? "no-per-message"
    : !turn ? "no-turn"
    : rt.policy.paused ? "paused"
    : overBudget(s) ? "budget"
    : null;
  const held = standDown ? null : hookEffort != null ? "held-hook" : cfg.envEffort() != null ? "held-env" : null;
  noteStandDown(standDown);
  step.standDown = standDown;
  step.why = standDown ? "stood-down" : held ?? (s.routerMode === "on" ? "router" : "user");
  step.active = !standDown && !held;
  // a request that would carry the router's level if the router acted: one the router stands
  // aside from for its own reasons (mode, pause, budget), not one held by a hook or the env, or
  // one with no marker to carry
  step.routable = !held && (standDown === null || standDown === "off" || standDown === "paused" || standDown === "budget");

  const first = !!turn && step.index === 0;
  // a hook's effort holds a whole turn, so the next turn's start reads it from this first request
  if (first && !retry) rt.hookHeld = hookEffort != null;
  // a new baseline is an /effort or model change: the router returns to it and decides afresh.
  // At the turn's first request it only settles the estimate onUserTurn had, so the turn-start
  // decision stays.
  if (turn && base !== null && base !== rt.policy.baseline) {
    rt.policy = reduce(rt.policy, { type: "baseline", baseline: base, ceiling: ceil }).state;
    if (!(first && !retry)) {
      rt.epoch += 1;
      abortInflight();
      rt.ready = null;
    }
  }

  let change = null;
  let applied = null;
  if (first && !retry) {
    turn.firstRequestAt = cfg.now();
    if (rt.ready && rt.ready.call.at === "turn" && rt.ready.call.turn === turn) {
      applied = rt.ready;
      rt.ready = null;
      if (step.active) {
        const r = reduce(rt.policy, { type: "decision", decision: applied.decision, caps: step.caps, ceiling: ceil, failedStep: false });
        rt.policy = r.state;
        change = r.change;
      }
    }
    step.switched = change !== null;
    step.switchWhy = change ? change.why : null;
  }

  const routing = step.active && s.routerMode === "on";
  const freshRequest = !!turn && (first || rt.fresh);
  if (freshRequest) {
    // this request carries new input, so the level it asks for is the one the API applies
    rt.committed = routing ? rt.policy.level ?? base : base;
    rt.committedByRouter = routing && rt.committed !== base;
    rt.routedTurn = rt.committedByRouter;
    rt.fresh = false;
  }
  // Mid-turn the API runs at the committed level until a line moves it, so a request asks for
  // exactly that level while the router routes. It does so too when the router has stood aside
  // for its own reasons (the mode changed, it paused, the budget ran out) after setting this
  // turn's level: the next line point returns the turn to the user's level.
  const carry = !!turn && !freshRequest && rt.routedTurn && step.routable;
  const effort = (routing || carry) && isString(rt.committed) && rt.committed !== base ? rt.committed : undefined;
  // a level the router chose is the router's; the user's own earlier level, held until a line
  // follows an /effort change, is the user's
  const routerOwned = effort !== undefined && rt.committedByRouter;
  if (effort !== undefined && !routerOwned) step.why = standDown ? "stood-down" : "user";
  else if (routerOwned) step.why = "router";
  step.effort = effort;
  step.wouldHave = step.active && s.routerMode === "shadow" ? rt.policy.level : null;
  // the kind of the decision behind the level in force (in shadow, behind wouldHave)
  step.kind = step.active && (s.routerMode === "shadow" || s.routerMode === "on") ? rt.policy.kind ?? null : null;
  if (change && routing && s.routerRows) rt.changes.push({ level: change.to, kind: applied.decision.kind, reason: applied.decision.reason });

  return {
    effort,
    ran(level) {
      guard(() => {
        if (step.written) return;
        step.level = isString(level) ? level : null;
        let shown = routerOwned && step.level === effort && step.level !== base ? effort : null;
        const facts = step.lineFacts;
        if (facts && isString(step.level) && step.turn && step.turn === rt.turn) {
          step.lineFacts = null;
          if (step.level !== facts.level) {
            lineNotApplied(step, facts);
            shown = rt.committedByRouter && step.level !== base ? step.level : null;
          }
        }
        if (rt.step === step) setShown(shown);
      });
    },
  };
}

// The first request after a line went out at another level than the line's: the line didn't take
// (upstream dropped its marker), so the API runs on at the level the request reports. The router
// re-syncs to that level, the step is no switch and carries no line, and the line's row is taken
// back, or, once the display took it, followed by one for the level that ran. The policy keeps the
// level it wanted, so the next line point tries again.
function lineNotApplied(step, facts) {
  const level = step.level;
  step.line = false;
  step.switched = false;
  step.switchWhy = null;
  rt.committed = level;
  rt.committedByRouter = level === facts.before.committed ? facts.before.byRouter : isLevel(step.baseline) && level !== step.baseline;
  if (facts.row) {
    const at = rt.changes.indexOf(facts.row);
    if (at >= 0) rt.changes.splice(at, 1);
    else rt.changes.push({ level, kind: null, reason: null });
  }
}

// The main request just finished (logApiSuccess): its usage as the API reports it, its cost, its
// request id, its duration and its time to first token.
export function recordUsage(args) {
  guard(() => {
    if (rt.headless) return;
    follow();
    const { usage, costUsd, requestId, ms, ttftMs } = args && typeof args === "object" ? args : {};
    const ending = rt.ending;
    const step = rt.step && !rt.step.written ? rt.step : ending?.step;
    // one usage per step: a stray one never replaces the request id audits find the step by
    if (!step || step.written || step.hasUsage) return;
    const n = (v) => (finite(v) ? v : null);
    step.usage =
      usage && typeof usage === "object"
        ? {
            input: n(usage.input_tokens),
            output: n(usage.output_tokens),
            cacheRead: n(usage.cache_read_input_tokens),
            cacheWrite: n(usage.cache_creation_input_tokens),
          }
        : null;
    step.costUsd = n(costUsd);
    step.requestId = isString(requestId) ? requestId : null;
    step.ms = n(ms);
    step.ttftMs = n(ttftMs);
    step.outputCostUsd = null;
    if (step.usage?.output !== null && step.usage?.output !== undefined) {
      try {
        step.outputCostUsd = n(cfg.priceOutput(step.model, step.usage.output));
      } catch {}
    }
    step.hasUsage = true;
    if (ending && ending.step === step) flushEnding();
  });
}

// ---- the query loop ---------------------------------------------------------------------------

const pathOf = (input) => {
  const p = input && typeof input === "object" ? input.file_path ?? input.notebook_path ?? input.path : null;
  return isString(p) ? p : null;
};

// The step's tool calls, once the response has streamed. It records the tools and starts the
// decision for the next step (when shouldAsk says so), whose digest has these calls and the
// previous step's results. A decision still in flight is superseded.
export function onToolCallsDispatched(args) {
  guard(() => dispatched(args && typeof args === "object" ? args : {}));
}

function dispatched({ assistantText, toolUses, messageUuid, thinkingMs }) {
  if (rt.headless) return;
  follow();
  const step = rt.step;
  if (!step || step.written) return;
  const uses = Array.isArray(toolUses) ? toolUses.filter((u) => u && typeof u === "object") : [];
  step.calls = uses.map((u) => ({ id: u.id, name: isString(u.name) ? u.name : "unknown", input: u.input }));
  step.tools = step.calls.map((c) => c.name);
  step.messageUuid = isString(messageUuid) ? messageUuid : null;
  step.thinkingMs = finite(thinkingMs) ? thinkingMs : null;
  step.text = typeof assistantText === "string" ? assistantText : messageText(assistantText);
  const turn = step.turn;
  if (!turn || turn !== rt.turn) return;
  const category = toolCategory(step.tools);
  const prevCategory = turn.prevCategory;
  turn.prevCategory = category;
  turn.byCategory[category] = (turn.byCategory[category] ?? 0) + 1;
  turn.dispatched += 1;
  abortInflight();
  const s = readSettings();
  if (!stepActive(step, s)) return;
  if (!shouldAsk(rt.policy, { timing: s.routerTiming, category, prevCategory, failedStep: turn.lastFailed })) return;
  startDecision(
    "step",
    step.index + 1,
    {
      request: turn.request,
      baseline: rt.policy.baseline,
      caps: step.caps,
      level: rt.policy.level,
      step: step.index,
      minutes: (cfg.now() - turn.start) / 60000,
      soFar: { steps: turn.dispatched, byCategory: turn.byCategory, failedSteps: turn.failedSteps },
      assistant: { text: step.text, toolCalls: step.calls.map(({ name, input }) => ({ name, input })) },
      results: turn.lastResults,
      recent: rt.policy.recent,
    },
    turn.lastFailed,
  );
}

// The step's tool results, [{ tool_use_id, name, content, is_error, toolDenialKind }]. A result
// failed when its is_error says so or, for a shell tool, when it reports failing tests; the
// digest's exit-code reading is used only for a shell tool whose result carries no is_error, since
// it can misread a command's output. Another tool's text that mentions failures (a file, a page)
// says nothing about the step. describeToolResult reads it so, for this and for the digest the
// router reads, so both agree. A call
// the user or a permission rule denied, or that was cancelled, carries upstream's toolDenialKind
// (user-rejected, permission-rule, automode-*, interrupted, cancelled): it never ran, so it is
// neither a failed check nor a failed step (no failure raise, no ask at a points-timing decision
// point, not in the digest's failed steps), though its is_error still makes the step's outcome an
// error, as the transcript has it.
export function onToolResults(args) {
  guard(() => resultsIn(args && typeof args === "object" ? args : {}));
}

function resultsIn({ results }) {
  if (rt.headless) return;
  follow();
  const step = rt.step;
  if (!step || step.written) return;
  const list = Array.isArray(results) ? results.filter((r) => r && typeof r === "object") : [];
  const facts = new Map();
  const unmatched = [];
  let error = false; // any result is an error: the step's outcome
  let failure = false; // a call that ran failed: the step failed
  let testFail = false;
  let checks = 0;
  const digestResults = [];
  for (const r of list) {
    const call = step.calls.find((c) => c.id !== undefined && c.id === r.tool_use_id);
    const name = isString(r.name) ? r.name : call?.name ?? "unknown";
    const shell = toolCategory([name]) === "shell";
    // read as the digest shows it: test counts and the exit code count for a shell tool only
    const d = describeToolResult({ ...r, name });
    const tests = (d.tests?.fail ?? 0) > 0;
    const errored = !d.ok;
    // a failed check: a failed command or failing tests, never a call that was denied or cancelled
    const denied = isString(r.toolDenialKind);
    const failedCheck = !denied && (tests || (errored && shell));
    const fact = { name, failed: errored || tests, failedCheck };
    if (call) facts.set(call, fact);
    else unmatched.push(fact);
    if (failedCheck) checks += 1;
    error = error || errored;
    failure = failure || (!denied && (errored || tests));
    testFail = testFail || tests;
    digestResults.push({ name, content: r.content, is_error: r.is_error });
  }
  step.outcome = !list.length ? null : testFail ? "test-fail" : error ? "error" : "ok";
  step.failed = failure;
  const turn = step.turn;
  if (!turn || turn !== rt.turn) return;
  turn.lastFailed = step.failed;
  if (step.failed) turn.failedSteps += 1;
  turn.failedChecks += checks;
  turn.lastResults = digestResults;
  turn.redoSteps.push({
    tools: [
      ...step.calls.map((c) => ({ name: c.name, path: pathOf(c.input), ok: !facts.get(c)?.failed, failedCheck: facts.get(c)?.failedCheck === true })),
      ...unmatched.map((f) => ({ name: f.name, path: null, ok: !f.failed, failedCheck: f.failedCheck })),
    ],
  });
}

// Called once per step where the query loop builds the next request, after the step's results
// and attachments are in. A decision that is back applies here. In mode on, when the level for
// the next request differs from the level the API is running at, that level is committed for
// the next request and its line is returned, to join the tool-result turn; in shadow the level
// it would have set is kept for the next step's record and nothing is returned. The step's
// record is written here.
export function stepLine() {
  return guard(() => lineFor(), null);
}

function lineFor() {
  if (rt.headless) return null;
  follow();
  const step = rt.step;
  if (!step || step.written) return null;
  const turn = step.turn;
  if (!turn || turn !== rt.turn) {
    closeStep(step);
    return null;
  }
  const s = readSettings();
  noteMode(s.routerMode);
  rt.policy = reduce(rt.policy, { type: "step" }).state;
  turn.lastLine = step.index;
  const active = stepActive(step, s);
  let change = null;
  let behind = null; // the decision behind `change`
  // only a decision made in this turn applies; a reset or the turn's end clears the rest too
  if (active && rt.ready && rt.ready.call.turn === turn) {
    const applied = rt.ready;
    const r = reduce(rt.policy, {
      type: "decision",
      decision: applied.decision,
      caps: step.caps,
      ceiling: step.ceiling,
      failedStep: step.failed || applied.call.failedSeen,
    });
    rt.policy = r.state;
    change = r.change;
    behind = applied.decision;
  }
  // a decision that couldn't apply here (stood down, held, paused) is dropped, and so is a raise
  // waiting for the hold to end
  rt.ready = null;
  if (!active) rt.policy = reduce(rt.policy, { type: "stand_down" }).state;
  // a raise that landed inside the hold applies at the first line point after it, unless the
  // decision above was newer and replaced it, under this step's caps and ceiling; it moves the
  // level here, so this line carries it
  if (active) {
    const held = rt.policy.pending;
    const r = reduce(rt.policy, { type: "line", caps: step.caps, ceiling: step.ceiling });
    rt.policy = r.state;
    if (r.change) {
      change = r.change;
      behind = held.decision;
    }
  }
  // The next request's level: the router's when it routes. When it steps aside (the mode
  // changed, it paused, the budget ran out) after setting this turn's level itself, the next
  // request goes at the user's level, and that takes a line too. A turn it never routed (shadow,
  // off, a hold) never gets one, so it stays what it is with the router off.
  const routing = active && s.routerMode === "on";
  const target = routing ? rt.policy.level : rt.routedTurn && step.routable ? rt.policy.baseline : null;
  let text = null;
  let switched = s.routerMode === "shadow" && change !== null;
  let row = null;
  const before = { committed: rt.committed, byRouter: rt.committedByRouter };
  if (isString(target) && isString(rt.committed) && target !== rt.committed) {
    // a switch is a line to or from a level the router chose; a line that only carries the
    // user's /effort change into the turn is not one
    const fromRouter = rt.committedByRouter;
    rt.committed = target;
    rt.committedByRouter = target !== rt.policy.baseline;
    rt.routedTurn = true;
    text = EFFORT_LINE(target);
    switched = fromRouter || rt.committedByRouter;
    if (switched && s.routerMode === "on" && s.routerRows) {
      row = { level: target, kind: change ? behind.kind : null, reason: change ? behind.reason : null };
      rt.changes.push(row);
    }
  }
  // why the level changed, for the record: the reducer's reason for this change or, for a line
  // that retries the router's level after one that didn't take, for the change that set it;
  // none when the switch is the router stepping aside or a rebase
  const why = change ? change.why : routing ? rt.policy.levelWhy : null;
  const switchWhy = switched && SWITCH_WHYS.includes(why) ? why : null;
  // the next request's facts, and what to re-sync to if the line doesn't take (see ran())
  rt.next = { turn, switched, switchWhy, line: text !== null, level: text === null ? null : target, row, before };
  closeStep(step);
  // a registry id's level goes top-level on the next request (it asks for the committed level),
  // never as a line: the line would change the prefix its provider caches
  return step.provider === "anthropic" ? text : null;
}

// Writes a step's record. Its router spend is every call made for it, and for the turn's last
// step every call left over; a step the router acted on is marked for audit while the audit
// budget lasts.
function closeStep(step, last = false) {
  if (step.written) return;
  step.written = true;
  if (rt.step === step) rt.step = null;
  if (rt.headless) return;
  const turn = step.turn;
  let routerCostUsd = 0;
  let decision = null;
  let raised = false;
  if (turn) {
    decision = turn.decisions.get(step.index) ?? null;
    for (const [k, v] of turn.costs) {
      if (last || k <= step.index) {
        routerCostUsd += v;
        turn.costs.delete(k);
      }
    }
    const routed = step.mode === "shadow" ? step.wouldHave : step.mode === "on" && step.active ? step.effort ?? step.baseline : null;
    if (routed !== null) {
      raised = step.switched && rank(routed) > rank(turn.lastRouted);
      turn.lastRouted = routed;
    }
  }
  const audit = markStep(step, raised);
  const record = stepRecord({
    time: iso(step.start),
    session: turn ? turn.session : rt.session,
    turn: turn?.id ?? null,
    step: step.index,
    model: step.model,
    provider: step.provider,
    mode: step.mode,
    baseline: step.baseline,
    caps: step.caps,
    ceiling: step.ceiling,
    level: step.level,
    why: step.why,
    standDown: step.standDown,
    decision,
    wouldHave: step.wouldHave,
    kind: step.kind,
    switched: step.switched,
    switchWhy: step.switchWhy,
    // only an anthropic step follows an effort line in the conversation; a registry id's level
    // went top-level (step.line still drives the re-sync in ran())
    line: step.line && step.provider === "anthropic",
    routerCostUsd,
    usage: step.usage,
    costUsd: step.costUsd,
    outputCostUsd: step.outputCostUsd,
    ms: step.ms,
    ttftMs: step.ttftMs,
    thinkingMs: step.thinkingMs,
    requestId: step.requestId,
    messageUuid: step.messageUuid,
    tools: step.tools,
    outcome: step.outcome,
    audit,
  });
  if (write(record)) wrote("router", routerCostUsd);
  if (turn) {
    turn.steps.push({
      why: step.why,
      level: step.level,
      baseline: step.baseline,
      wouldHave: record.wouldHave,
      switched: step.switched,
      costUsd: step.costUsd,
      routerCostUsd,
    });
  }
}

// Whether to audit a step: one the router acted on (shadow or on, not stood down or held) with a
// request id to find it by, sampled so the expected spend fits what is left of the audit budget,
// and never once less than one audit is left.
function markStep(step, raised) {
  if (!step.turn || !step.active || !isString(step.requestId)) return false;
  if (step.mode !== "shadow" && step.mode !== "on") return false;
  const s = readSettings();
  const left = s.routerAuditBudget - spent("audit");
  if (left < rt.spend.auditCost) return false;
  const probability = auditProbability({ budgetLeftUsd: left, stepsPerMonth: rt.spend.stepsPerMonth, costPerAudit: rt.spend.auditCost });
  const marked = markForAudit({ switched: step.switched, raised, step: step.index }, { probability, random: cfg.random });
  if (marked) rt.marked.add(step.requestId);
  return marked;
}

// ---- audits -----------------------------------------------------------------------------------

// After a turn ends, the session's marked steps are audited once it has been idle for
// idleAuditMs, a few at a time; a new turn cancels the wait. With nothing marked in this process
// the timer reads nothing: other sessions' pending audits are left for /route audit.
function scheduleAudits() {
  cancel(rt.idle);
  rt.idle = null;
  if (typeof cfg.query !== "function") return;
  rt.idle = later(THRESHOLDS.idleAuditMs, () => {
    rt.idle = null;
    if (rt.idleRun || !rt.marked.size) return;
    rt.idleRun = true;
    const owner = rt;
    runAudits({ max: 3, session: rt.session }).finally(() => {
      owner.idleRun = false;
    });
  });
}

// Audits pending marked steps (only `session`'s when it is given), oldest first, until `max` are
// done or the next would pass routerAuditBudget. Each reads its step's transcript around the
// step's request id, asks the auditor and writes an `audit` record; the excerpt goes to the
// auditor only. Resolves to { done, verdicts, overBudget }.
export async function runAudits(args) {
  try {
    const { max = 3, session } = args && typeof args === "object" ? args : {};
    return await audits(max, session);
  } catch {
    return { done: 0, verdicts: [], overBudget: false };
  }
}

// The level an audit judges: the level in force for the step, which is the one it ran at in mode
// on and the one the router would have set in shadow (the user's when it would have set none). The
// step's own decision is only context: most steps have none, and one may have come too late for
// its step or been held off by hysteresis.
function auditedLevel(step) {
  const level = step.mode === "shadow" ? step.wouldHave ?? step.baseline : step.level ?? step.baseline;
  return isString(level) ? level : null;
}

async function audits(max, session) {
  const out = { done: 0, verdicts: [], overBudget: false };
  if (rt.headless || typeof cfg.query !== "function") return out;
  const owner = rt;
  const s = readSettings();
  const t = cfg.now();
  let records = [];
  try {
    const got = cfg.readLog({ since: t - LOOKBACK_MS, until: t });
    if (Array.isArray(got)) records = got;
  } catch {}
  const done = new Set();
  for (const r of records) if (r?.type === "audit" && isString(r.requestId)) done.add(r.requestId);
  const pending = records
    .map((r, i) => ({ r, i, at: Date.parse(r?.time) }))
    .filter(({ r }) => r?.type === "step" && r.audit === true && isString(r.requestId) && !done.has(r.requestId))
    .filter(({ r }) => !rt.unauditable.has(r.requestId) && (!isString(session) || r.session === session))
    .sort((a, b) => (Number.isFinite(a.at) ? a.at : 0) - (Number.isFinite(b.at) ? b.at : 0) || a.i - b.i)
    .map(({ r }) => r);
  const limit = finite(max) ? Math.max(0, Math.floor(max)) : 3;
  const transcripts = new Map();
  const costs = [];
  for (const step of pending) {
    if (out.done >= limit || rt !== owner || rt.headless) break;
    const id = step.requestId;
    if (rt.auditing.has(id)) continue;
    const expected = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : rt.spend.auditCost;
    if (spent("audit") + expected > s.routerAuditBudget) {
      out.overBudget = true;
      break;
    }
    rt.auditing.add(id);
    try {
      if (!transcripts.has(step.session)) transcripts.set(step.session, readTranscript(transcriptPathFor(step.session)));
      const excerpt = excerptAround(transcripts.get(step.session), id);
      const shadow = step.mode === "shadow";
      const level = auditedLevel(step);
      const res = excerpt
        ? await auditStep({ excerpt, level, shadow, decision: step.decision, baseline: step.baseline, caps: step.caps, query: routerQuery, choice: s.routerAuditModel })
        : null;
      if (rt !== owner) break;
      // no excerpt (the transcript is gone, or the step isn't in it) never will have one; an
      // auditor call that threw is likely the API, so the run stops and the step stays pending
      if (!excerpt) {
        rt.unauditable.add(id);
        rt.marked.delete(id);
        continue;
      }
      if (!res) break;
      const cost = finite(res.costUsd) ? res.costUsd : 0;
      incur("audit", cost);
      if (cost > 0) costs.push(cost);
      const record = {
        v: 1,
        type: "audit",
        time: iso(cfg.now()),
        session: isString(step.session) ? step.session : null,
        turn: isString(step.turn) ? step.turn : null,
        step: Number.isInteger(step.step) ? step.step : null,
        requestId: id,
        level,
        verdict: res.verdict ?? null,
        better: res.better ?? null,
        confidence: res.confidence ?? null,
        note: res.note ?? null,
        auditModel: s.routerAuditModel,
        costUsd: cost,
      };
      if (write(record)) wrote("audit", cost);
      rt.marked.delete(id);
      out.done += 1;
      out.verdicts.push({ verdict: record.verdict, better: record.better, confidence: record.confidence, note: typeof record.note === "string" ? redact(record.note) : null });
    } finally {
      owner.auditing.delete(id);
    }
  }
  return out;
}
