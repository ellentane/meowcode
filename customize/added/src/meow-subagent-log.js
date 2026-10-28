// The subagent launch log: evidence on whether the guide's advice on model, effort and context
// (meow-subagent-guide.js) holds in practice. Patch 67-subagent-log.js wires it in; /subagents
// stats (commands/subagents-command.js) sums it up. One JSON line per event, in the session's
// config directory:
//   - "launch": an Agent tool launch, once it has an agent id: its type, the model as clamped,
//     the effort as resolved, the context path (fresh, fork, briefing, with the briefing's size),
//     the description, whether it ran in the background, and the prompt check's outcome for the
//     call (passed, warned, repeat: launched after the same rule failed on the last call);
//   - "bounce": an Agent call the prompt check sent back, with the rules that failed;
//   - "outcome": how a logged launch ended (completed, failed, killed), joined by agent id: its
//     duration and tokens as the task recorded them, and the usage and credited cost of its own
//     requests, summed here as upstream logs each one (logApiSuccess, by the request's agent
//     context). Only the first settle is logged: a later run through SendMessage is not the launch.
// Nothing here throws into a launch, a request or a task: a failed append is dropped.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentSessionId } from "./vendor/lodash/is-equal.js";
import { EFFORTS, MODELS, modelFamily } from "./meow-subagent-guide.js";
import { emit as catSense } from "./meow-pet/senses.js";

// in the session's config directory (CLAUDE_CONFIG_DIR, which the meowcode launcher points at
// ~/.local/share/meowcode/config), else ~/.claude as upstream defaults it, as the route log
const home = () => process.env.HOME || os.homedir();
const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(home(), ".claude");
export const subagentLogPath = () => path.join(configDir(), "meowcode", "subagent-log.jsonl");

export function appendSubagentLog(entry) {
  try {
    const file = subagentLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
    return true;
  } catch {
    return false;
  }
}

// the log's entries; a missing log is empty, a line that doesn't parse is skipped
export function readSubagentLog() {
  let text;
  try { text = fs.readFileSync(subagentLogPath(), "utf8"); } catch { return []; }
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

const sessionId = () => {
  try { return currentSessionId() ?? null; } catch { return null; }
};
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === "string" && v ? v : null);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

// ---- what this process launched ----------------------------------------------------------------
// agent id -> { launchedAt, requests, usage and cost of its own requests }. An agent leaves when
// its outcome is logged; the cap only bounds what agents that never settle leave behind.
const live = new Map();
const LIVE_MAX = 500;
// verdicts already logged as bounces: the engine may validate one call twice, and the check hands
// the same verdict back for the same call id (meow-subagent-lint.js)
let bounced = new WeakSet();

// The launch's line. `check` is the prompt check's verdict for the call (meow-subagent-lint.js).
export function launchEntry({ agentId, agentType, model, effort, context, briefingTokens, description, background, check, time = Date.now(), session = null } = {}) {
  const resolved = str(model);
  return {
    event: "launch",
    time: new Date(time).toISOString(),
    sessionId: session,
    agentId: str(agentId),
    agentType: str(agentType),
    model: modelFamily(resolved) ?? resolved,
    modelId: resolved,
    effort: str(effort),
    context: str(context) ?? "fresh",
    ...(context === "briefing" && num(briefingTokens) !== null && { briefingTokens }),
    description: typeof description === "string" ? description : null,
    background: background === true,
    check: str(check?.outcome) ?? (check?.ok === false ? "bounced" : check ? "passed" : null),
    checkRules: strings(check?.rules),
    checkNotes: strings(check?.notes),
  };
}

export function logSubagentLaunch(args) {
  try {
    const entry = launchEntry({ ...args, session: sessionId() });
    if (!entry.agentId) return false;
    live.set(entry.agentId, { launchedAt: Date.now(), requests: 0, costUsd: 0, costed: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    if (live.size > LIVE_MAX) live.delete(live.keys().next().value);
    catSense({ type: "helpers", delta: 1 }); // the cat is more curious while helpers run
    return appendSubagentLog(entry);
  } catch {
    return false;
  }
}

// The prompt check's verdict for an Agent call (`check`): a line only when it sent the call back.
export function logPromptBounce({ description, check } = {}) {
  try {
    if (!check || typeof check !== "object" || check.ok !== false || bounced.has(check)) return false;
    bounced.add(check);
    return appendSubagentLog({
      event: "bounce",
      time: new Date().toISOString(),
      sessionId: sessionId(),
      description: typeof description === "string" ? description : null,
      rules: strings(check?.rules),
    });
  } catch {
    return false;
  }
}

// Each successful API request (logApiSuccess): its usage and credited cost, added to the agent the
// request ran for when that agent is a logged launch still running.
export function recordSubagentRequest(agentContext, usage, costUsd) {
  try {
    const own = live.get(agentContext?.agentId);
    if (!own) return;
    own.requests += 1;
    const cost = num(costUsd);
    if (cost !== null) {
      own.costUsd += cost;
      own.costed += 1;
    }
    own.inputTokens += num(usage?.input_tokens) ?? 0;
    own.outputTokens += num(usage?.output_tokens) ?? 0;
    own.cacheReadTokens += num(usage?.cache_read_input_tokens) ?? 0;
    own.cacheWriteTokens += num(usage?.cache_creation_input_tokens) ?? 0;
  } catch {}
}

// The outcome's line, from the task as it settled. The duration is the task's own (startTime to
// endTime), else the result's, else the time since launch; the tokens are the figure upstream
// reports for the agent (the task notification's total_tokens: the larger of the result's
// totalTokens and the progress count), else the progress count.
export function outcomeEntry({ agentId, status, task, own, now = Date.now(), session = null } = {}) {
  const start = num(task?.startTime), end = num(task?.endTime);
  const durationMs = start !== null && end !== null && end >= start ? end - start : num(task?.result?.totalDurationMs) ?? (own ? Math.max(0, now - own.launchedAt) : null);
  const resultTokens = num(task?.result?.totalTokens), progressTokens = num(task?.progress?.tokenCount);
  const totalTokens = resultTokens !== null || progressTokens !== null ? Math.max(resultTokens ?? 0, progressTokens ?? 0) : null;
  return {
    event: "outcome",
    time: new Date(now).toISOString(),
    sessionId: session,
    agentId,
    status,
    durationMs,
    totalTokens,
    requests: own?.requests ?? 0,
    inputTokens: own?.inputTokens ?? 0,
    outputTokens: own?.outputTokens ?? 0,
    cacheReadTokens: own?.cacheReadTokens ?? 0,
    cacheWriteTokens: own?.cacheWriteTokens ?? 0,
    // only where upstream credited a cost to the agent's requests; never made up
    ...(own?.costed > 0 && { costUsd: Math.round(own.costUsd * 1e8) / 1e8 }),
  };
}

// Where upstream marks a local agent task completed, failed or killed. `getTask` reads the task
// from the registry (called only for a logged launch, and inside the try).
export function recordSubagentSettled(agentId, status, getTask) {
  try {
    const own = live.get(agentId);
    if (!own) return false;
    live.delete(agentId);
    catSense({ type: "helpers", delta: -1 });
    let task;
    try { task = typeof getTask === "function" ? getTask() : undefined; } catch {}
    return appendSubagentLog(outcomeEntry({ agentId, status, task, own, session: sessionId() }));
  } catch {
    return false;
  }
}

// for tests: forget what this process launched and bounced
export function resetSubagentLog() {
  live.clear();
  bounced = new WeakSet();
}

// ---- the summary ---------------------------------------------------------------------------------
export function median(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function group() {
  return { launches: 0, completed: 0, failed: 0, killed: 0, ended: 0, durations: [], tokens: [], costs: [] };
}
function add(g, outcome) {
  g.launches += 1;
  if (!outcome) return;
  g.ended += 1;
  if (outcome.status === "completed" || outcome.status === "failed" || outcome.status === "killed") g[outcome.status] += 1;
  g.durations.push(outcome.durationMs);
  g.tokens.push(outcome.totalTokens);
  if (typeof outcome.costUsd === "number") g.costs.push(outcome.costUsd);
}
function finish(g) {
  return {
    launches: g.launches,
    ended: g.ended,
    completed: g.completed,
    failed: g.failed,
    killed: g.killed,
    // of the launches whose outcome is logged
    completionRate: g.ended ? g.completed / g.ended : null,
    medianDurationMs: median(g.durations),
    medianTokens: median(g.tokens),
    medianCostUsd: median(g.costs),
    costKnown: g.costs.length,
  };
}

const order = (list) => (a, b) => {
  const i = list.indexOf(a), j = list.indexOf(b);
  return (i < 0 ? list.length : i) - (j < 0 ? list.length : j) || String(a).localeCompare(String(b));
};
const CONTEXTS = ["fresh", "briefing", "fork"];

// /subagents stats: launches by model x effort and by context path, each joined to its first
// logged outcome; prompt-check bounces by rule, and the share of checked Agent calls bounced.
export function summarizeSubagentLog(lines) {
  const entries = (Array.isArray(lines) ? lines : []).filter((e) => e && typeof e === "object");
  const outcomes = new Map();
  for (const e of entries) if (e.event === "outcome" && typeof e.agentId === "string" && !outcomes.has(e.agentId)) outcomes.set(e.agentId, e);
  const byChoice = new Map(), byContext = new Map();
  const total = group();
  let checked = 0;
  for (const e of entries) {
    if (e.event !== "launch") continue;
    const outcome = typeof e.agentId === "string" ? outcomes.get(e.agentId) : undefined;
    const model = str(e.model) ?? "inherited", effort = str(e.effort) ?? "default", context = str(e.context) ?? "fresh";
    const key = `${model}\u0000${effort}`;
    if (!byChoice.has(key)) byChoice.set(key, { model, effort, g: group() });
    add(byChoice.get(key).g, outcome);
    if (!byContext.has(context)) byContext.set(context, group());
    add(byContext.get(context), outcome);
    add(total, outcome);
    if (e.check && e.check !== "off") checked += 1;
  }
  const bounces = entries.filter((e) => e.event === "bounce");
  const byRule = {};
  for (const b of bounces) for (const r of new Set(strings(b.rules))) byRule[r] = (byRule[r] ?? 0) + 1;
  const models = order(MODELS), efforts = order(EFFORTS);
  return {
    launches: total.launches,
    open: total.launches - total.ended,
    total: finish(total),
    byChoice: [...byChoice.values()]
      .sort((a, b) => models(a.model, b.model) || efforts(a.effort, b.effort))
      .map(({ model, effort, g }) => ({ model, effort, ...finish(g) })),
    byContext: [...byContext.entries()].sort(([a], [b]) => order(CONTEXTS)(a, b)).map(([context, g]) => ({ context, ...finish(g) })),
    bounces: {
      total: bounces.length,
      byRule,
      // the Agent calls the check judged: the bounced ones and the launches it let through
      calls: bounces.length + checked,
      rate: bounces.length + checked ? bounces.length / (bounces.length + checked) : null,
    },
  };
}
