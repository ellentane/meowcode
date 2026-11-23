// /route stats [7d | 30d | all]: the effort router's log (meow-router-log.js) summed up and
// rendered by meow-router-stats.js, 7 days by default, with the old self-routing period
// (readSelfRoutingLog) as a whole for comparison. The log is read from at least 90 days back
// whatever the range: the rollback check reads the last two weeks, and the effect estimate prices
// routed steps from earlier ones (the shadow week before the router went on). A month's file is
// about 15 MB, so 90 days stays a few files. Plain `/route` shows the same, and a range may be
// given without `stats`.
// /route audit: audits up to AUDIT_MAX of the steps marked for audit that have no audit yet, oldest
// first, within routerAuditBudget (the runtime's runAudits, meow-router-session.js), and sums up
// the verdicts. Audits read transcripts and ask the auditor through the router's side query, so
// the router is configured first (ensureRouterConfigured, meow-router-query.js; loaded only here,
// since it imports upstream).
import { readRouterLog, readSelfRoutingLog } from "../meow-router-log.js";
import { parseStatsRange, renderRouterStats, summarizeRouter, ROLLBACK } from "../meow-router-stats.js";
import { runAudits } from "../meow-router-session.js";

const USAGE = "Usage: /route stats [7d | 30d | all], or /route audit";
const AUDIT_MAX = 10;
const VERDICTS = ["right", "too low", "too high"];
const DAY = 864e5;
const LOOKBACK_DAYS = Math.max(90, ROLLBACK.days);

// the report for `arg` (a range, or empty), or null when the range isn't one
export function routeStats(arg, { now = Date.now(), width } = {}) {
  const range = parseStatsRange(arg, now);
  if (!range) return null;
  const from = Math.min(range.since, now - LOOKBACK_DAYS * DAY);
  const records = [...readRouterLog({ since: from, until: now }), ...readSelfRoutingLog()];
  return renderRouterStats(summarizeRouter(records, { since: range.since, now }), width ? { width } : undefined);
}

async function configureRouter() {
  const { ensureRouterConfigured } = await import("../meow-router-query.js");
  ensureRouterConfigured();
}

// The summary of one audit run: how many steps were audited and their verdicts, each miss with the
// level the auditor would have used and its note, and whether the budget stopped the run.
export function auditSummary({ done = 0, verdicts = [], overBudget = false } = {}) {
  const lines = [];
  if (!done) lines.push(overBudget ? "No step audited." : "No step audited: none is pending, or the auditor didn't answer.");
  else {
    const counts = [...VERDICTS, null]
      .map((v) => [v, verdicts.filter((x) => (VERDICTS.includes(x?.verdict) ? x.verdict : null) === v).length])
      .filter(([, n]) => n > 0)
      .map(([v, n]) => `${n} ${v ?? "without a verdict"}`);
    lines.push(`Audited ${done} step${done === 1 ? "" : "s"}: ${counts.join(", ")}.`);
    for (const x of verdicts) {
      if (x?.verdict !== "too low" && x?.verdict !== "too high") continue;
      const better = typeof x.better === "string" ? ` (${x.better} would have been better)` : "";
      lines.push(`  ${x.verdict}${better}${typeof x.note === "string" && x.note ? `: ${x.note}` : ""}`);
    }
  }
  if (overBudget) lines.push("Stopped at the audit budget (routerAuditBudget); the rest wait in the log.");
  return lines.join("\n");
}

// Runs the pending audits and sums them up. `configure` and `run` stand in for the router's
// configuration and runAudits in tests. Never throws.
export async function routeAudit({ configure = configureRouter, run = runAudits } = {}) {
  try {
    await configure();
  } catch {}
  let result;
  try {
    result = await run({ max: AUDIT_MAX });
  } catch {
    result = null;
  }
  return auditSummary(result ?? {});
}

export const call = async (args) => {
  const words = String(args ?? "").trim().split(/\s+/).filter(Boolean);
  if (words[0] === "audit") return { type: "text", value: words.length === 1 ? await routeAudit() : USAGE };
  if (words[0] === "stats") words.shift();
  const text = words.length > 1 ? null : routeStats(words[0]);
  return { type: "text", value: text ?? USAGE };
};

export default { call };
