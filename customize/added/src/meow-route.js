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
import { isMainAgentContext, supportsPerMessageEffort, resolveModelIdentity } from "./services/api/cloud/cloud-provider-cache.js";
import { getEffortLevelFromEnvironment, resolveEffortLevel, normalizeEffortLevel, supportsEffort } from "./agent/models/permission-effort-config.js";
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
// {type: "lapse"} ends it too: a request that can no longer apply it cheaply; and {type:
// "reset"}: the conversation was cleared or compacted (patch 62), so the work it was chosen for is
// gone from it.
export function routedEffortFor(state, event) {
  const now = typeof state === "string" && state ? state : null;
  if (event?.type === "route") {
    if (typeof event.effort !== "string" || !event.effort) return now;
    return event.effort === event.baseline ? null : event.effort;
  }
  if (event?.type === "user_turn" || event?.type === "lapse" || event?.type === "reset") return null;
  return now;
}

// ---- the session's state -------------------------------------------------------------------
// One main session per process: the routed level in force (as the request resolves it), the
// main session's last request (below, mainRouteRequest), the routed level that request actually
// ran at (what the footer and the spinner show), and the main turn in progress (the log).
let routed = null;
let last = null;
let shown = null;
let turn = null;
let session; // the session the state belongs to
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

function setShown(level) {
  if (level === shown) return;
  shown = level;
  for (const fn of [...listeners]) {
    try { fn(); } catch {}
  }
}

// Another session (resumed, or switched to) starts without the last one's route and requests.
export function followSession(id) {
  if (session !== undefined && id !== session) forget();
  session = id;
}
function follow() {
  try { followSession(currentSessionId()); } catch {}
}
function forget() {
  routed = null;
  last = null;
  setShown(null);
}

export function routeEvent(event) {
  // /clear and compaction: no route, and no request to judge the next one by
  if (event?.type === "reset") {
    forget();
    return;
  }
  if (event?.type === "route" && turn && typeof event.effort === "string") turn.routes.push({ effort: event.effort, reason: event.reason ?? "" });
  // a Route call that changed nothing: counted, nothing changes
  if (event?.type === "noop") {
    if (turn) turn.noops += 1;
    return;
  }
  const next = routedEffortFor(routed, event);
  if (next === routed) return;
  routed = next;
  // an ended route is no longer shown; a new one is shown once a request has run at it
  if (routed === null) setShown(null);
}

// The routed level the main session's last request ran at, or null (nothing routed, or the route
// did not reach the request). For the footer (useSyncExternalStore): a string or null, so the
// snapshot is stable.
export const routedEffort = () => shown;
export function subscribeRoutedEffort(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
// the same, as a hook (the spinner)
export const useRoutedEffort = () => useSyncExternalStore(subscribeRoutedEffort, routedEffort);

// The request builder, for each request of the main session, before it applies an agent's own
// turn effort (patch 62). `baseline` is the level the user's setting resolves to for the request
// (its per-turn effort before any route; undefined where the model takes no effort or thinking
// is off), `perMessage` whether the request can carry the per-message marker, `levelFor(effort)`
// the level the request would run at with `effort` as its turn effort: the resolution patch 54
// gives an agent's own effort, where hook effort, CLAUDE_CODE_EFFORT_LEVEL and the model's ceiling
// rank above a turn effort. `model` is the request's model, `ceiling` the model's effort ceiling.
// Returns { effort, ran }: `effort` the routed level for the request to apply (undefined for
// none), `ran(level)` for the builder to report the level the request went out at, once its body
// is built. That level, not the one asked for, is what Route and the footer go by.
export function mainRouteRequest({ model, baseline, perMessage, levelFor, ceiling } = {}) {
  follow();
  const req = {
    model: typeof model === "string" ? model : null,
    baseline: typeof baseline === "string" ? baseline : null,
    perMessage: perMessage === true,
    levelFor: (effort) => {
      try {
        const l = typeof levelFor === "function" ? levelFor(effort) : undefined;
        return typeof l === "string" ? l : undefined;
      } catch {
        return undefined;
      }
    },
    ceiling: typeof ceiling === "string" ? ceiling : null,
    ran: undefined,
  };
  last = req;
  if (turn) turn.requests.push(req);
  // A request that can't carry the marker (the session moved to a model without per-message
  // effort, or the API turned the beta down) would send the routed level top-level, and on such
  // a model every change of the top-level effort writes the cached prompt again: the route ends
  // here, and the request runs at the user's level.
  if (routed !== null && (!req.perMessage || req.baseline === null)) routeEvent({ type: "lapse" });
  const effort = routed ?? undefined;
  return {
    effort,
    ran(level) {
      req.ran = typeof level === "string" && level ? level : null;
      if (last === req) setShown(effort !== undefined && req.ran === effort && req.ran !== req.baseline ? effort : null);
    },
  };
}

// an effort level's place among the levels (max, which a user's setting can hold, above them all)
const rank = (l) => (l === "max" ? EFFORTS.length : EFFORTS.indexOf(l));

// ---- the turn's note -------------------------------------------------------------------------
// The model can't see the level it runs at, and nothing asks it to choose one: left to itself
// it routed in about 4% of turns, and most of those routes asked for the level already in
// force. So each turn that starts with the user's message carries this note (patch 62 adds it
// to the turn's new messages as a meta message, as upstream adds its reminders): it is part of
// the stored conversation from then on, so the history stays append-only and the cache holds.
// A cap above the turn's level is named; one at or below it leaves only lower levels to route to,
// and the note offers those alone.
export function turnNoteText({ level, cap } = {}) {
  if (typeof level !== "string" || !level) return null;
  const hasCap = typeof cap === "string" && cap !== "";
  if (hasCap && rank(cap) <= rank(level)) {
    return `<system-reminder>
Self-routing: This turn runs at ${level} effort, the user's setting. Judge the work in front of you before you start: if it needs a lower level, for a lookup, a mechanical edit, a status check or a short answer, call Route first; the user's cap keeps it from going higher. Otherwise go ahead without it.
</system-reminder>`;
  }
  const capped = hasCap ? ` You can route up to ${cap}.` : "";
  return `<system-reminder>
Self-routing: This turn runs at ${level} effort, the user's setting. Judge the work in front of you before you start: if it needs a different level, lower for a lookup, a mechanical edit, a status check or a short answer, higher for hard reasoning, call Route first.${capped} Otherwise go ahead without it.
</system-reminder>`;
}

// The level a new turn's requests will run at on `model` before any route, the way the request
// resolves it: upstream's resolveEffortLevel with the turn's effort over the session's (so
// CLAUDE_CODE_EFFORT_LEVEL and an effort carried over from a refusal fallback rank as they do
// there, and the level is fitted to the model), capped by the model's effort ceiling as the last
// request on that model had it, then normalized. A hook's effort for the turn is only known once
// its requests run; Route reports a level a hook holds then. `fns` stands in for upstream's
// functions in tests, where the session's config can't be read. Undefined where the model takes
// no effort or nothing resolves.
export function turnLevel({ model, turnEffort, sessionEffort } = {}, fns = {}) {
  const { resolve = resolveEffortLevel, normalize = normalizeEffortLevel, takesEffort = supportsEffort, identity = resolveModelIdentity } = fns;
  try {
    if (typeof model !== "string" || !model || !takesEffort(model)) return undefined;
    let resolved = resolve(model, sessionEffort, { turnEffort });
    if (resolved === undefined) return undefined;
    const ceiling = last?.model && last.ceiling && identity(last.model) === identity(model) ? last.ceiling : null;
    if (ceiling && typeof resolved === "string" && rank(resolved) > rank(ceiling)) resolved = ceiling;
    return normalize(resolved);
  } catch {
    return undefined;
  }
}

// The note for a new user turn of the main session on `model`, with the turn's effort and the
// session's, at the level its requests will run at (turnLevel), or null: self-routing off, no
// effort for this model, effort set by CLAUDE_CODE_EFFORT_LEVEL, or a model where routing isn't
// cheap (routeAvailable; Route refuses in those cases).
export function routeTurnNote({ model, turnEffort, sessionEffort } = {}, s = settings(), fns) {
  try {
    if (!s?.selfRouting || getEffortLevelFromEnvironment() !== undefined || !routeAvailable(model)) return null;
    return turnNoteText({ level: turnLevel({ model, turnEffort, sessionEffort }, fns), cap: s.maxEffort });
  } catch {
    return null;
  }
}

// ---- the Route tool -------------------------------------------------------------------------
export const MAIN_ONLY = "Route sets the main session's own effort; a subagent's effort is set when it is launched";

export const NO_REQUEST = "Route sets the effort of the session's requests, and this session has not made one yet";
export const NO_EFFORT = "this model's requests carry no effort setting here (the model takes none, or thinking is off), so there is nothing to route";
export const NO_PER_MESSAGE = "Route needs per-message effort, which this model doesn't take or the API turned down for this conversation; without it a route would rewrite the prompt cache, so effort stays the user's setting";

// Why `context` (a tool context, or the view wrapTool gives create()) can't route, or undefined.
// Only the main session's own requests read the routed level. A fork's tool list is the parent's
// (it shares the parent's cache), so it carries Route too and is turned away here. Under
// CLAUDE_CODE_EFFORT_LEVEL every request's effort is the env's: nothing to change. The rest
// comes from the main session's last request: a request whose model takes no effort, or that
// runs with thinking off, has no level a route could change; one that can't carry the per-message
// marker would send the level top-level, and on such a model that rewrites the prompt cache.
// The tool stays in the pool either way: the tool list is part of the cached prompt, so taking it
// out when the model or the beta changes mid-session would itself rewrite the cache.
export function routeRefusal(context) {
  if (context?.agentContext !== undefined && !isMainAgentContext(context.agentContext)) return MAIN_ONLY;
  if (getEffortLevelFromEnvironment() !== undefined) return EFFORT_SET_BY_ENV;
  follow();
  if (!last) return NO_REQUEST;
  if (last.baseline === null) return NO_EFFORT;
  if (!last.perMessage) return NO_PER_MESSAGE;
  return undefined;
}
const REFUSAL_CODES = [MAIN_ONLY, EFFORT_SET_BY_ENV, NO_REQUEST, NO_EFFORT, NO_PER_MESSAGE];

// Whether a turn on `model` can route cheaply: the model takes per-message effort and the API
// hasn't turned the beta down for this conversation (upstream's supportsPerMessageEffort, on the
// session's latched betas), and the main session's last request on that model could carry the
// marker. Never throws.
export function routeAvailable(model) {
  try {
    if (typeof model !== "string" || !model) return false;
    const canonical = resolveModelIdentity(model);
    if (!supportsPerMessageEffort({ model, canonical })) return false;
    return !(last && last.model && resolveModelIdentity(last.model) === canonical && !last.perMessage);
  } catch {
    return false;
  }
}

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// `effort now: high (routed from medium)`, with the clamp's notes after the baseline; a call
// that changed nothing, `effort is already high; nothing changed`; one that went back to the
// user's level, `effort now: high (back to the user's setting)`. A baseline that isn't known
// names none (`routed`), never a level the request didn't have.
export function routeResultText({ effort, baseline: from, notes = [], noop = false, back = false }) {
  if (noop) return `effort is already ${effort}; nothing changed${notes.length ? ` (${notes.join(", ")})` : ""}`;
  return `effort now: ${effort} (${[back ? "back to the user's setting" : from ? `routed from ${from}` : "routed", ...notes].join(", ")})`;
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

// One short sentence, as the tool asks for: the reason on one line, cut at REASON_MAX characters.
export const REASON_MAX = 160;
export function reasonText(reason) {
  const line = oneLine(reason);
  return line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 3).trimEnd()}...` : line;
}

// A Route call, once routeRefusal has let it through. The level it sets is the one the next
// request will run at, as the last request resolves it (levelFor): where a hook's effort or the
// model's ceiling decides the level, the call says so and changes nothing. A call that leaves the
// level in force where it is changes nothing either; one that lands on the user's level ends
// the route. The user's effort cap limits how high a route goes, never below the user's own
// level: a call for the user's level or above that the cap would bring to or below it asks for
// the user's level.
const CAPPED = "effort capped from ";
export function routeCall({ effort, reason }, s = settings()) {
  const req = last;
  const from = req.baseline;
  const cap = s?.maxEffort ?? null;
  let { effort: asked, notes } = clampSubagentChoice({ effort }, { maxEffort: cap });
  const capNote = notes.find((n) => n.startsWith(CAPPED));
  if (capNote && rank(capNote.slice(CAPPED.length)) >= rank(from) && rank(asked) <= rank(from)) {
    asked = from;
    notes = [...notes.filter((n) => n !== capNote), `the effort cap, ${cap}, is not above the user's ${from}`];
  }
  const why = reasonText(reason);
  const level = req.levelFor(asked) ?? from;
  if (level !== asked) notes.push(`${asked} runs at ${level} here: a hook's effort or the model's ceiling sets it`);
  if (level === (routed ?? from)) {
    routeEvent({ type: "noop" });
    return { data: { effort: level, baseline: from, notes, reason: why, noop: true } };
  }
  const back = level === from;
  routeEvent({ type: "route", effort: level, baseline: from, reason: why });
  return { data: { effort: level, baseline: from, notes, reason: why, back }, newMessages: [routeNote(level, why, { back }), routeEffectMessage(level, back)] };
}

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
        return refused === undefined ? { result: true } : { result: false, message: refused, errorCode: REFUSAL_CODES.indexOf(refused) + 1 };
      },
      // again here: a call that runs elsewhere (a session tool runner) skips validateInput
      async call({ effort, reason }) {
        const refused = routeRefusal(context);
        if (refused !== undefined) throw Error(refused);
        return routeCall({ effort, reason });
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

// Upstream's effort label (`◐ medium · /effort`) while the last request ran at a routed level:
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

// How many of a turn's requests went out at each level ({ high: 3, low: 1 }), and the model most
// of them went to (the first of those tied). Requests that carried no effort aren't counted.
export function requestLevels(requests = []) {
  const out = {};
  for (const r of requests) if (typeof r?.ran === "string" && r.ran) out[r.ran] = (out[r.ran] ?? 0) + 1;
  return out;
}
export function turnModel(requests = []) {
  const n = new Map();
  for (const r of requests) if (typeof r?.model === "string" && r.model) n.set(r.model, (n.get(r.model) ?? 0) + 1);
  let best = null;
  for (const [m, k] of n) if (best === null || k > n.get(best)) best = m;
  return best;
}

// The spec's fields, in this order, then the Route calls that changed nothing (`noops`), the main
// model the turn's requests went to, a level carried over from an earlier turn (`carried`: the
// turn started with a route in force, not with the user's message: a task notification, a cron
// or a teammate's message) and how many requests ran at each level. `routes` are [{effort,
// reason}] as the turn made them, its own only.
export function turnEntry({ startedAt, endedAt, sessionId, baselineEffort, routes, noops = 0, start, end, model = null, carried = null, requests = {} }) {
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
    model: typeof model === "string" && model ? model : null,
    carriedEffort: typeof carried === "string" && carried ? carried : null,
    requestEfforts: requests && typeof requests === "object" ? { ...requests } : {},
  };
}

// The main session's turn starts (after a new user turn has cleared the routed level). A level
// still in force (the turn did not start with the user's message) is carried over: logged as
// such, not as a route of this turn's. Whether the experiment was on is read here, as the turn
// starts: a turn that started with it on is logged even if it is turned off before the end, and
// one that started with it off is not.
export function beginRouteTurn(s = settings()) {
  try {
    follow();
    turn = { startedAt: Date.now(), start: mainLoopTotals(), on: s?.selfRouting === true, carried: routed, routes: [], noops: 0, requests: [] };
  } catch {
    turn = null;
  }
}

// The turn ended: every turn that started while the experiment was on and made a request is
// logged, routed or not (the unrouted ones are the baseline).
export function endRouteTurn() {
  const t = turn;
  turn = null;
  if (!t) return;
  try {
    if (!t.on) return;
    const baselineEffort = t.requests.findLast((r) => r.baseline !== null)?.baseline ?? null;
    const entry = turnEntry({ startedAt: t.startedAt, endedAt: Date.now(), sessionId: currentSessionId(), baselineEffort, routes: t.routes, noops: t.noops, start: t.start, end: mainLoopTotals(), model: turnModel(t.requests), carried: t.carried, requests: requestLevels(t.requests) });
    if (entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens === 0) return;
    logTurn(entry);
  } catch {}
}

// ---- the summary -----------------------------------------------------------------------------
// the level most of a turn's requests ran at; a tie goes to the level other than the baseline,
// then to the higher one. Null for a line without request levels (older lines).
function mostRun(requestEfforts, base) {
  if (!requestEfforts || typeof requestEfforts !== "object") return null;
  const n = (l) => requestEfforts[l];
  const before = (l, best) => (n(l) !== n(best) ? n(l) > n(best) : (l !== base) !== (best !== base) ? l !== base : rank(l) > rank(best));
  let best = null;
  for (const l of Object.keys(requestEfforts)) if (Number.isFinite(n(l)) && n(l) > 0 && (best === null || before(l, best))) best = l;
  return best;
}

// /route stats: turns by the level they mostly ran at (by requests; older lines without request
// levels: a routed turn at the highest level it routed to, a carried one at its carried level,
// an unrouted one at its baseline), turns by model, and the routed, carried and unrouted turns
// against each other, each with cost, cache reads and writes and time; and the Route calls that
// changed nothing. A turn is routed when it routed to a level other than its baseline itself;
// one that only carried an earlier turn's level over is carried, not routed. Older lines: a
// carried level was logged as the first route, with the reason CARRIED, and no-op calls were
// listed in routedEfforts before noopRoutes was logged; both are read that way here.
export function summarizeRouteLog(lines) {
  const blank = () => ({ turns: 0, costUsd: 0, cacheReadTokens: 0, cacheWriteTokens: 0, elapsedMs: 0 });
  const byLevel = {};
  const byModel = {};
  const sums = { routed: blank(), carried: blank(), unrouted: blank() };
  let noops = 0;
  const num = (v) => (Number.isFinite(v) ? v : 0);
  for (const e of Array.isArray(lines) ? lines : []) {
    if (!e || typeof e !== "object") continue;
    let raw = Array.isArray(e.routedEfforts) ? e.routedEfforts : [];
    const reasons = Array.isArray(e.reasons) ? e.reasons : [];
    let carried = typeof e.carriedEffort === "string" && e.carriedEffort ? e.carriedEffort : null;
    if (!("carriedEffort" in e) && raw.length && reasons[0] === CARRIED) {
      carried = typeof raw[0] === "string" && raw[0] ? raw[0] : null;
      raw = raw.slice(1);
    }
    const routes = raw.filter((l) => typeof l === "string" && l);
    const base = typeof e.baselineEffort === "string" && e.baselineEffort ? e.baselineEffort : null;
    if (Number.isFinite(e.noopRoutes)) noops += Math.max(0, e.noopRoutes);
    else noops += routes.filter((l) => l === base).length;
    const own = routes.filter((l) => l !== base);
    const kind = own.length ? "routed" : carried && carried !== base ? "carried" : "unrouted";
    const level = mostRun(e.requestEfforts, base) ?? (kind === "routed" ? routes.reduce((a, b) => (rank(b) > rank(a) ? b : a)) : kind === "carried" ? carried : base ?? "unknown");
    const model = typeof e.model === "string" && e.model ? e.model : "unknown";
    const m = (byModel[model] ??= { ...blank(), routed: 0 });
    if (kind === "routed") m.routed += 1;
    for (const t of [(byLevel[level] ??= blank()), m, sums[kind]]) {
      t.turns += 1;
      t.costUsd += num(e.costUsd);
      t.cacheReadTokens += num(e.cacheReadTokens);
      t.cacheWriteTokens += num(e.cacheWriteTokens);
      t.elapsedMs += num(e.elapsedMs);
    }
  }
  const avg = (t) => ({
    turns: t.turns,
    avgCostUsd: t.turns ? t.costUsd / t.turns : null,
    avgCacheReadTokens: t.turns ? t.cacheReadTokens / t.turns : null,
    avgCacheWriteTokens: t.turns ? t.cacheWriteTokens / t.turns : null,
    avgElapsedMs: t.turns ? t.elapsedMs / t.turns : null,
  });
  return { byLevel, byModel, routed: avg(sums.routed), carried: avg(sums.carried), unrouted: avg(sums.unrouted), noops };
}
