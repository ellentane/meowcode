// Self-routing (spec §7, experimental). With the /config entry "Self-routing (experimental)" on,
// the main session has a Route tool and sets its own effort for the work in front of it. The
// level holds until the user's next message, which returns the session to the user's /effort
// level; the user's setting itself never changes. Patch 62-self-routing.js wires in the tool,
// the request's effort, the reset, the footer and the transcript row; 63-route-stats.js the turn
// log and /route stats.
//
// The routed level reaches the API the way a fork's own effort does (meow-turn-effort.js, patch
// 54): the main session's request states it in the per-message effort marker, and upstream
// copies the last marker's level to the top-level effort as well (since 2.1.312). On a model with
// per-message effort that leaves the cached prompt in place in practice; on one without it a
// top-level change writes the cached prompt again.
// A marker only counts after a user turn with new input, so each route adds a short meta note
// to its result's turn (routeEffectText); without it a route would never apply inside its turn.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { jsx } from "./vendor/react/jsx-runtime.js";
import { useSyncExternalStore } from "./vendor/react/react.js";
import { Box2 as Box, Ansi as Text } from "./vendor/ink/screen-renderer.js";
import { strictObject, string2, enumSchema } from "./vendor/zod/zod.js";
import { wrapTool } from "./services/api/model-catalog/model-capabilities.js";
import { isMainAgentContext } from "./services/api/cloud/cloud-provider-cache.js";
import { getEffortLevelFromEnvironment } from "./agent/models/permission-effort-config.js";
import { currentSessionId } from "./vendor/lodash/is-equal.js";
import { EFFORTS, ROUTE_GUIDE_TEXT, clampSubagentChoice } from "./meow-subagent-guide.js";
import { readSubagentSettings } from "./meow-subagent-settings.js";
import { EFFORT_SET_BY_ENV } from "./meow-send-effort.js";
import { createUserMessage } from "./meowcode-engine.js";

// ---- the rule -----------------------------------------------------------------------------
// The routed effort in force after an event, or null for none. Events: {type: "route", effort,
// baseline?}, {type: "user_turn"} (a new turn that starts with the user's own message), {type:
// "queued_user_input"} (what the user typed while a turn ran, delivered into that turn after
// its tool results) and {type: "tool_result"}. Only a new user turn clears it: the work the
// level was chosen for goes on through queued input and tool results. A route to the level the
// user's setting resolves to (`baseline`) ends the routed one instead of pinning that level.
export function routedEffortFor(state, event) {
  const now = typeof state === "string" && state ? state : null;
  if (event?.type === "route") {
    if (typeof event.effort !== "string" || !event.effort) return now;
    return event.effort === event.baseline ? null : event.effort;
  }
  if (event?.type === "user_turn") return null;
  return now;
}

// ---- the session's state -------------------------------------------------------------------
// One main session per process: the level in force, the level the user's setting resolved to
// on the main session's last request (the baseline), and the main turn in progress (the log).
let routed = null;
let baseline = null;
let turn = null;
const listeners = new Set();
const CARRIED = "carried over from the previous turn";

// The settings, or none where they can't be read yet (before a session allows its config, as in
// tests): self-routing then counts as off and no cap applies. A turn never fails over them.
function settings() {
  try {
    return readSubagentSettings();
  } catch {
    return { selfRouting: false, maxEffort: null };
  }
}

export function routeEvent(event) {
  if (event?.type === "route" && turn && typeof event.effort === "string") turn.routes.push({ effort: event.effort, reason: event.reason ?? "" });
  // a Route call that asked for the level already in force: counted, nothing changes
  if (event?.type === "noop") {
    if (turn) turn.noops += 1;
    return;
  }
  const next = routedEffortFor(routed, event);
  if (next === routed) return;
  routed = next;
  for (const fn of [...listeners]) {
    try { fn(); } catch {}
  }
}

// for the footer (useSyncExternalStore): a string or null, so the snapshot is stable
export const routedEffort = () => routed;
export function subscribeRoutedEffort(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
// the same, as a hook (the spinner)
export const useRoutedEffort = () => useSyncExternalStore(subscribeRoutedEffort, routedEffort);

// The request builder, for each request of the main session: `level` is the effort the user's
// setting resolves to for it (undefined where the model takes no effort). Returns the routed
// level, which the request then sends the way it sends an agent's own turn effort.
export function mainTurnEffort(level) {
  baseline = typeof level === "string" ? level : null;
  return routed ?? undefined;
}

// ---- the turn's note -------------------------------------------------------------------------
// The model can't see the level it runs at, and nothing asks it to choose one: left to itself
// it routed in about 4% of turns, and most of those routes asked for the level already in
// force. So each turn that starts with the user's message carries this note (patch 62 adds it
// to the turn's new messages as a meta message, as upstream adds its reminders): it is part of
// the stored conversation from then on, so the history stays append-only and the cache holds.
export function turnNoteText({ level, cap } = {}) {
  if (typeof level !== "string" || !level) return null;
  const capped = typeof cap === "string" && cap ? ` You can route up to ${cap}.` : "";
  return `<system-reminder>
Self-routing: This turn runs at ${level} effort, the user's setting. Judge the work in front of you before you start: if it needs a different level, lower for a lookup, a mechanical edit, a status check or a short answer, higher for hard reasoning, call Route first.${capped} Otherwise go ahead without it.
</system-reminder>`;
}

// The note for a new user turn of the main session at `level` (what the user's setting resolves
// to for the turn's model), or null: self-routing off, no effort for this model, or effort set
// by CLAUDE_CODE_EFFORT_LEVEL (Route refuses then).
export function routeTurnNote(level, s = settings()) {
  try {
    if (!s?.selfRouting || getEffortLevelFromEnvironment() !== undefined) return null;
    return turnNoteText({ level, cap: s.maxEffort });
  } catch {
    return null;
  }
}

// ---- the Route tool -------------------------------------------------------------------------
export const MAIN_ONLY = "Route sets the main session's own effort; a subagent's effort is set when it is launched";

// Why `context` (a tool context, or the view wrapTool gives create()) can't route, or undefined.
// Only the main session's own requests read the routed level. A fork's tool list is the parent's
// (it shares the parent's cache), so it carries Route too and is turned away here. Under
// CLAUDE_CODE_EFFORT_LEVEL every request's effort is the env's: nothing to change.
export function routeRefusal(context) {
  if (context?.agentContext !== undefined && !isMainAgentContext(context.agentContext)) return MAIN_ONLY;
  if (getEffortLevelFromEnvironment() !== undefined) return EFFORT_SET_BY_ENV;
  return undefined;
}

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// `effort now: high (routed from medium)`, with the clamp's notes after the baseline; a call
// that asked for the level in force, `effort is already high; nothing changed`; one that went
// back to the user's level, `effort now: high (back to the user's setting)`
export function routeResultText({ effort, baseline: from, notes = [], noop = false, back = false }) {
  if (noop) return `effort is already ${effort}; nothing changed${notes.length ? ` (${notes.join(", ")})` : ""}`;
  return `effort now: ${effort} (${[back ? "back to the user's setting" : `routed from ${from ?? "default"}`, ...notes].join(", ")})`;
}

// the transcript's line for a route: a display-only system row (system rows never reach the
// model), drawn dim by routeRow
export function routeNote(effort, reason, { back = false } = {}) {
  const what = back ? `routed back to ${effort}, the user's setting` : `routed to ${effort}`;
  return {
    type: "system", subtype: "meow_route", level: "notice", isMeta: false,
    content: reason ? `${what}: ${reason}` : what,
    timestamp: new Date().toISOString(), uuid: randomUUID(),
  };
}
export function routeRow({ message, addMargin }) {
  return jsx(Box, { marginTop: addMargin ? 1 : 0, children: jsx(Text, { dimColor: true, children: message.content }) });
}

// Meow's per-message effort rule: a marker placed after a user turn that holds only tool_result
// blocks waits for the next user turn with new input (upstream's attachOutputConfig sends none
// there). A Route call's result is such a turn, so on its own the routed level would wait for the
// user's next message, which ends it. This note, a meta message the tool adds as upstream's tools
// add theirs, joins the tool result's turn as text: the turn has new input, the marker follows
// it, and the routed level holds from the very next reply.
export function routeEffectText({ effort, back = false }) {
  const what = back ? `effort is back to ${effort}, the user's setting.` : `effort is ${effort} from your next reply until the user's next message.`;
  return `<system-reminder>\nRoute: ${what}\n</system-reminder>`;
}
const routeEffectMessage = (effort, back) => createUserMessage({ content: routeEffectText({ effort, back }), isMeta: true });

let inputSchema;
export const RouteTool = wrapTool({
  name: "Route",
  searchHint: "set your own effort for the task in front of you",
  backgrounding: "never",
  maxResultSizeChars: 1e4,
  // built on first use, as upstream's tools build theirs
  get inputSchema() {
    return (inputSchema ??= strictObject({
      effort: enumSchema(EFFORTS).describe("Your effort from your next request until the user's next message."),
      reason: string2().describe("One short sentence: why this level for the work in front of you."),
    }));
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  // no tool row in the transcript: the route's own dim line (routeNote) stands for it
  userFacingName: () => "",
  async description() {
    return ROUTE_GUIDE_TEXT;
  },
  async prompt() {
    return ROUTE_GUIDE_TEXT;
  },
  create(context) {
    return {
      async validateInput() {
        const refused = routeRefusal(context);
        return refused === undefined ? { result: true } : { result: false, message: refused, errorCode: refused === MAIN_ONLY ? 1 : 2 };
      },
      // again here: a call that runs elsewhere (a session tool runner) skips validateInput
      async call({ effort, reason }) {
        const refused = routeRefusal(context);
        if (refused !== undefined) throw Error(refused);
        const { effort: level, notes } = clampSubagentChoice({ effort }, { maxEffort: settings().maxEffort });
        const why = oneLine(reason);
        const from = baseline;
        // the level in force: the routed one, else the user's (as the last request resolved it)
        if (level === (routed ?? from)) {
          routeEvent({ type: "noop" });
          return { data: { effort: level, baseline: from, notes, reason: why, noop: true } };
        }
        const back = level === from;
        routeEvent({ type: "route", effort: level, baseline: from, reason: why });
        return { data: { effort: level, baseline: from, notes, reason: why, back }, newMessages: [routeNote(level, why, { back }), routeEffectMessage(level, back)] };
      },
    };
  },
  mapToolResultToToolResultBlockParam(data, toolUseId) {
    return { tool_use_id: toolUseId, type: "tool_result", content: routeResultText(data) };
  },
  renderToolUseMessage() {
    return null;
  },
});

// ---- the footer ------------------------------------------------------------------------------
// The spinner's ` with low effort`, for a routed level: ` with low effort (routed)`
export function routedEffortSuffix(suffix, routedLevel) {
  return suffix && routedLevel ? `${suffix} (routed)` : suffix;
}

// Upstream's effort label (`◐ medium · /effort`) while a routed level is in force:
// `◐ medium → ● high (routed) · /effort`, keeping what upstream shows after the level (an
// ultracode mark, the /effort hint); with the screen reader prefix, `effort: medium → effort:
// high (routed) · /effort`. Without a routed level, with the routed level the same as the
// user's, or with no label shown, upstream's label is kept.
export function routedEffortLabel(label, baselineLevel, routedLevel, usePrefix, icon) {
  if (!label || !baselineLevel || !routedLevel || routedLevel === baselineLevel) return label;
  const at = (l) => `${usePrefix ? "effort:" : icon(l)} ${l}`;
  const head = at(baselineLevel);
  const tail = label.startsWith(head) ? label.slice(head.length) : "";
  return `${head} → ${at(routedLevel)} (routed)${tail}`;
}

// ---- the turn log ----------------------------------------------------------------------------
// in the session's config directory (CLAUDE_CONFIG_DIR, which the meowcode launcher points at
// ~/.local/share/meowcode/config), else ~/.claude as upstream defaults it; ~ is HOME, as
// meow-yolo.js reads it
const home = () => process.env.HOME || os.homedir();
const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(home(), ".claude");
export const routeLogPath = () => path.join(configDir(), "meowcode", "route-log.jsonl");

// One JSON line per turn. Never throws: a turn must not fail over its log line.
export function logTurn(entry) {
  try {
    const file = routeLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
    return true;
  } catch {
    return false;
  }
}

// the log's entries; a missing log is empty, a line that doesn't parse is skipped
export function readRouteLog() {
  let text;
  try { text = fs.readFileSync(routeLogPath(), "utf8"); } catch { return []; }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object") out.push(v);
    } catch {}
  }
  return out;
}

// The main loop's own requests, summed: patch 63 adds each request upstream counts as the main
// loop's (logApiSuccess, isTrackedMainThreadSource: the main thread's query sources in the main
// agent context) with the cost it credited. Subagents running during a turn are not in it, so a
// turn's line is the main session's own work, which is what routing changes.
const mainLoop = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const tokens = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
export function recordMainLoopUsage(usage, costUsd) {
  try {
    mainLoop.costUsd += tokens(costUsd);
    mainLoop.inputTokens += tokens(usage?.input_tokens);
    mainLoop.outputTokens += tokens(usage?.output_tokens);
    mainLoop.cacheReadTokens += tokens(usage?.cache_read_input_tokens);
    mainLoop.cacheWriteTokens += tokens(usage?.cache_creation_input_tokens);
  } catch {}
}
export const mainLoopTotals = () => ({ ...mainLoop });

// a turn's own usage is the totals' growth over it (a ledger cleared meanwhile gives 0)
const gain = (a, b) => Math.max(0, (Number(b) || 0) - (Number(a) || 0));

// The spec's fields, in this order, then the Route calls that changed nothing (`noops`). `routes`
// are [{effort, reason}] as the turn made them.
export function turnEntry({ startedAt, endedAt, sessionId, baselineEffort, routes, noops = 0, start, end }) {
  return {
    time: new Date(startedAt).toISOString(),
    sessionId: sessionId ?? null,
    baselineEffort: baselineEffort ?? null,
    routedEfforts: routes.map((r) => r.effort),
    reasons: routes.map((r) => r.reason),
    inputTokens: gain(start.inputTokens, end.inputTokens),
    outputTokens: gain(start.outputTokens, end.outputTokens),
    cacheReadTokens: gain(start.cacheReadTokens, end.cacheReadTokens),
    cacheWriteTokens: gain(start.cacheWriteTokens, end.cacheWriteTokens),
    costUsd: Math.round(gain(start.costUsd, end.costUsd) * 1e8) / 1e8,
    elapsedMs: Math.max(0, endedAt - startedAt),
    noopRoutes: Number.isInteger(noops) && noops > 0 ? noops : 0,
  };
}

// The main session's turn starts (after a new user turn has cleared the routed level). A level
// still in force (the turn did not start with the user's message) is this turn's first route.
export function beginRouteTurn() {
  try {
    turn = { startedAt: Date.now(), start: mainLoopTotals(), routes: routed ? [{ effort: routed, reason: CARRIED }] : [], noops: 0 };
  } catch {
    turn = null;
  }
}

// The turn ended: while the experiment is on, every turn that made a request is logged, routed
// or not (the unrouted ones are the baseline).
export function endRouteTurn() {
  const t = turn;
  turn = null;
  if (!t) return;
  try {
    if (!settings().selfRouting) return;
    const entry = turnEntry({ startedAt: t.startedAt, endedAt: Date.now(), sessionId: currentSessionId(), baselineEffort: baseline, routes: t.routes, noops: t.noops, start: t.start, end: mainLoopTotals() });
    if (entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens === 0) return;
    logTurn(entry);
  } catch {}
}

// ---- the summary -----------------------------------------------------------------------------
const rank = (l) => EFFORTS.indexOf(l);

// /route stats: turns by level (a routed turn at the highest level it routed to, an unrouted one
// at its baseline), with their total cost and time, the routed turns against the unrouted, and
// the Route calls that changed nothing. A turn is routed when it ran at a level other than its
// baseline: one whose routes all asked for the baseline ran at the baseline. Lines from before
// noopRoutes was logged list such calls in routedEfforts, and they count as no-ops here.
export function summarizeRouteLog(lines) {
  const byLevel = {};
  const sums = { routed: { turns: 0, costUsd: 0, elapsedMs: 0 }, unrouted: { turns: 0, costUsd: 0, elapsedMs: 0 } };
  let noops = 0;
  for (const e of Array.isArray(lines) ? lines : []) {
    if (!e || typeof e !== "object") continue;
    const routes = Array.isArray(e.routedEfforts) ? e.routedEfforts.filter((l) => typeof l === "string" && l) : [];
    const base = typeof e.baselineEffort === "string" && e.baselineEffort ? e.baselineEffort : null;
    const isRouted = routes.some((l) => l !== base);
    if (Number.isFinite(e.noopRoutes)) noops += Math.max(0, e.noopRoutes);
    else noops += routes.filter((l) => l === base).length;
    const level = isRouted ? routes.reduce((a, b) => (rank(b) > rank(a) ? b : a)) : base ?? "default";
    const cost = Number.isFinite(e.costUsd) ? e.costUsd : 0;
    const ms = Number.isFinite(e.elapsedMs) ? e.elapsedMs : 0;
    for (const s of [(byLevel[level] ??= { turns: 0, costUsd: 0, elapsedMs: 0 }), sums[isRouted ? "routed" : "unrouted"]]) {
      s.turns += 1;
      s.costUsd += cost;
      s.elapsedMs += ms;
    }
  }
  const avg = (s) => ({ turns: s.turns, avgCostUsd: s.turns ? s.costUsd / s.turns : null, avgElapsedMs: s.turns ? s.elapsedMs / s.turns : null });
  return { byLevel, routed: avg(sums.routed), unrouted: avg(sums.unrouted), noops };
}
