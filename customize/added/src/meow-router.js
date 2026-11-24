// The effort router's policy, in one pure file (no imports): the levels and kinds it speaks in,
// the thresholds the evaluation tunes, the cap rule, and the reducer that turns the router's
// decisions and the session's events into the level in force. Nothing here talks to a model or
// a request; the query loop feeds events in and applies the changes that come out.

// the levels the router may route to; `max` is never one of them, but a user's `max` is a valid
// baseline the router may lower from
export const LEVELS = ["low", "medium", "high", "xhigh"];
export const KINDS = ["read", "run", "edit", "debug", "design", "answer", "other"];

// one table, so the evaluation can tune every threshold in one place
export const THRESHOLDS = {
  confidence: 0.75,
  holdSteps: 2,
  turnStartWaitMs: 1500,
  decisionTimeoutMs: 8000,
  pauseAfterFailures: 3,
  pointsEvery: 8,
  idleAuditMs: 60000,
  spendRefreshMs: 600000,
};

// a level's place in the order, `max` above `xhigh`, -1 for anything that isn't a level
export function rank(level) {
  if (level === "max") return LEVELS.length;
  return LEVELS.indexOf(level);
}

const lower = (a, b) => (rank(a) <= rank(b) ? a : b);
const higher = (a, b) => (rank(a) >= rank(b) ? a : b);

// Applies the caps to a routed level: min(level, max(baseline, lowest cap), ceiling). The caps
// (the user's subagentMaxEffort, the permission layer's turn effort) limit how far the router
// raises the level but never pull it below the user's own level; the model's ceiling caps
// everything. A cap that isn't one of LEVELS (`max`, undefined, junk) caps nothing, and so does a
// ceiling that isn't a level.
export function capLevel(level, { baseline = null, caps = [], ceiling = null } = {}) {
  let out = level;
  const valid = (caps ?? []).filter((c) => LEVELS.includes(c));
  if (valid.length) {
    const lowestCap = valid.reduce(lower);
    out = lower(out, rank(baseline) >= 0 ? higher(baseline, lowestCap) : lowestCap);
  }
  if (rank(ceiling) >= 0) out = lower(out, ceiling);
  return out;
}

// `kind` is the kind of work of the decision behind the level in force: null from a rebase until
// a confident decision sets it, a confident keep included, so a step at the user's level can
// carry one. It moves with the level and never decides anything. `levelWhy` is the reason the
// level in force was set (a change's `why`: turn, baseline, decision, failure-raise or
// held-raise), so a line that retries the level after one that didn't take can still say why.
// `pending` is a confident raise that landed inside the hold, { level (capped then), decision },
// waiting for the hold to end; null when none waits.
export function initialState() {
  return { baseline: null, level: null, kind: null, levelWhy: null, holdLeft: 0, pending: null, recent: [], failures: 0, paused: false, step: 0 };
}

const changed = (from, to, why) => (from === to ? null : { from, to, why });

// Moves the level to a new baseline (a turn's start, an /effort change): the user's level,
// under the model's ceiling only, since caps never pull a turn below the user's own level.
function rebase(state, { baseline, ceiling }, why, extra) {
  const level = capLevel(baseline ?? null, { baseline, ceiling });
  return {
    state: { ...state, ...extra, baseline: baseline ?? null, level, kind: null, levelWhy: why, holdLeft: 0, pending: null },
    change: changed(state.level, level, why),
  };
}

// Folds one event into the state and says whether the level in force changed. Never mutates
// `state`. Hysteresis: a decision switches only at or above the confidence threshold, and after
// a switch the level holds for `holdSteps` steps, except that a step whose tool results failed
// may raise it at once. A confident raise that lands inside the hold waits in `pending` and
// applies at the first line point after the hold ends (`why: "held-raise"`), so a raise is never
// lost to the hold while points timing asks again only steps later; a lower inside the hold is
// dropped, since too low is the costlier error. A newer confident decision replaces the waiting
// raise (a raise waits in its place; a keep, a lower or a switch clears it), and a rebase, a
// reset, a pause or a stand-down clears it. Where it applies it is capped again by the caps and
// ceiling in force there, which may have tightened since it was decided, and it is dropped when
// they leave it no higher than the level in force.
//
// Events: `turn_start` and `baseline` rebase; `step` counts a line point and the hold down;
// `decision` folds in a router answer; `line` ({ caps, ceiling }) closes a line point, after any
// decision back by then, and applies a waiting raise once the hold is over; `stand_down` is a
// line point the router stood down at, which drops a waiting raise as it drops a ready decision;
// `failure` counts a failed router call; `reset` starts over.
export function reduce(state, event, t = THRESHOLDS) {
  switch (event?.type) {
    case "turn_start":
      return rebase(state, event, "turn", { step: 0 });
    case "baseline":
      return rebase(state, event, "baseline", {});
    case "step":
      return { state: { ...state, step: state.step + 1, holdLeft: Math.max(0, state.holdLeft - 1) }, change: null };
    case "line": {
      const held = state.pending;
      if (!held || state.paused || state.holdLeft > 0) return { state, change: null };
      const to = capLevel(held.decision?.level ?? held.level, { baseline: state.baseline, caps: event.caps, ceiling: event.ceiling });
      if (rank(to) <= rank(state.level)) return { state: { ...state, pending: null }, change: null };
      const kind = typeof held.decision?.kind === "string" ? held.decision.kind : null;
      return {
        state: { ...state, level: to, kind, levelWhy: "held-raise", holdLeft: t.holdSteps, pending: null },
        change: { from: state.level, to, why: "held-raise" },
      };
    }
    case "stand_down":
      return { state: state.pending ? { ...state, pending: null } : state, change: null };
    case "failure": {
      const failures = state.failures + 1;
      const paused = state.paused || failures >= t.pauseAfterFailures;
      return { state: { ...state, failures, paused, pending: paused ? null : state.pending ?? null }, change: null };
    }
    case "reset":
      return { state: initialState(), change: null };
    case "decision": {
      if (state.paused) return { state, change: null };
      const decision = event.decision ?? {};
      const next = { ...state, recent: [...state.recent, decision].slice(-3), failures: 0 };
      // only a routable level may switch: checked before the caps, which would turn `max` into one
      if (!LEVELS.includes(decision.level)) return { state: next, change: null };
      const to = capLevel(decision.level, { baseline: state.baseline, caps: event.caps, ceiling: event.ceiling });
      const confident = typeof decision.confidence === "number" && decision.confidence >= t.confidence;
      if (!confident) return { state: next, change: null };
      // from here the decision is newer than any raise waiting for the hold to end
      const fresh = { ...next, pending: null };
      // a confident decision for the level in force is behind it from now on
      const kind = typeof decision.kind === "string" ? decision.kind : null;
      if (to === state.level) return { state: { ...fresh, kind }, change: null };
      const raise = rank(to) > rank(state.level);
      const failureRaise = !!event.failedStep && raise;
      if (state.holdLeft > 0 && !failureRaise) return { state: raise ? { ...fresh, pending: { level: to, decision } } : fresh, change: null };
      const why = state.holdLeft > 0 ? "failure-raise" : "decision";
      return {
        state: { ...fresh, level: to, kind, levelWhy: why, holdLeft: t.holdSteps },
        change: { from: state.level, to, why },
      };
    }
    default:
      return { state, change: null };
  }
}

const READ = ["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "ToolSearch"];
const CATEGORIES = {
  edit: ["Edit", "Write", "NotebookEdit", "MultiEdit"],
  shell: ["Bash", "PowerShell"],
  agents: ["Agent", "Task", "Workflow", "SendMessage"],
};

// What a step's tools did, for points timing: a step of only reads is a read, and a mixed step
// takes the category of its first tool that isn't a read (`other` when that one is unlisted).
export function toolCategory(names) {
  const list = Array.isArray(names) ? names : [];
  if (!list.length) return "other";
  const first = list.find((n) => !READ.includes(n));
  if (first === undefined) return "read";
  return Object.keys(CATEGORIES).find((c) => CATEGORIES[c].includes(first)) ?? "other";
}

// Whether to ask the router at this step. Never while paused; at every step with `step` timing;
// with `points` timing, when the kind of work changes, a step failed, or every `pointsEvery` steps.
export function shouldAsk(state, { timing, category, prevCategory, failedStep } = {}, t = THRESHOLDS) {
  if (state.paused) return false;
  if (timing === "step") return true;
  if (timing === "points") return category !== prevCategory || !!failedStep || state.step % t.pointsEvery === 0;
  return false;
}
