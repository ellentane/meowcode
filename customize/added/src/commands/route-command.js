// /route stats [7d | 30d | all]: the effort router's log (meow-router-log.js) summed up and
// rendered by meow-router-stats.js, 7 days by default, with the old self-routing period
// (readSelfRoutingLog) as a whole for comparison. The log is read from at least 90 days back
// whatever the range: the rollback check reads the last two weeks, and the effect estimate prices
// routed steps from earlier ones (the shadow week before the router went on). A month's file is
// about 15 MB, so 90 days stays a few files. Plain `/route` shows the same, and a range may be
// given without `stats`.
import { readRouterLog, readSelfRoutingLog } from "../meow-router-log.js";
import { parseStatsRange, renderRouterStats, summarizeRouter, ROLLBACK } from "../meow-router-stats.js";

const USAGE = "Usage: /route stats [7d | 30d | all]";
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

export const call = async (args) => {
  const words = String(args ?? "").trim().split(/\s+/).filter(Boolean);
  if (words[0] === "stats") words.shift();
  const text = words.length > 1 ? null : routeStats(words[0]);
  return { type: "text", value: text ?? USAGE };
};

export default { call };
