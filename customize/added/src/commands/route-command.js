// /route stats: the self-routing experiment's turn log (meow-route.js), summed up. Every turn is
// logged while the experiment is on, routed or not, so the tables set turns by the level they
// mostly ran at and by model against each other, and the routed turns against the carried and
// unrouted ones, per turn, with cost, cache reads and writes and time, and count the Route calls
// that changed nothing:
//
//   Self-routing (on): 7 turns in ~/.local/share/meowcode/config/meowcode/route-log.jsonl, 3 routed (43%), 1 carried over
//
//   level      turns  cost/turn  read/turn write/turn  time/turn
//   low            3    $0.2917       100          0       5.0s
//   ...
//
//   routed         3    $0.5000       100          0      20.0s
//   carried        1    $0.3750       100          0       3.0s
//   unrouted       3    $0.2500       100          0      11.0s
//
//   model            turns routed  cost/turn  read/turn write/turn
//   claude-opus-5-5      7      3    $0.3571       100          0
//
//   The model chooses which turns to route, so routed and unrouted turns are different work: their
//   averages compare the turns, not what routing saves.
//
//   Route calls that changed nothing: 0
//
// Plain `/route` shows the same.
import os from "node:os";
import { readRouteLog, summarizeRouteLog, routeLogPath } from "../meow-route.js";
import { readSubagentSettings } from "../meow-subagent-settings.js";
import { EFFORTS } from "../meow-subagent-guide.js";

const USAGE = "Usage: /route stats";
export const SELF_SELECTED = "The model chooses which turns to route, so routed and unrouted turns are different work: their averages compare the turns, not what routing saves.";

const money = (n) => (n == null ? "–" : `$${n.toFixed(4)}`);
function time(ms) {
  if (ms == null) return "–";
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  // whole seconds first, so 119.5s is 2m 0s and never 1m 60s
  const whole = Math.round(s);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}
// tokens per turn: 950, 12.3k, 1.2M
function tokens(n) {
  if (n == null) return "–";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}
const row = (label, turns, cost, read, write, ms, width = 11) =>
  `${label.padEnd(width)}${String(turns).padStart(5)}${cost.padStart(11)}${read.padStart(11)}${write.padStart(11)}${ms.padStart(11)}`;
const group = (label, g) => row(label, g.turns, money(g.avgCostUsd), tokens(g.avgCacheReadTokens), tokens(g.avgCacheWriteTokens), time(g.avgElapsedMs));
const per = (t, k) => (t.turns ? t[k] / t.turns : null);

// the text for the log's entries; `on` is the experiment's setting, `file` the log's path as shown
export function routeStatsText(lines, { on, file }) {
  const s = summarizeRouteLog(lines);
  const turns = s.routed.turns + s.carried.turns + s.unrouted.turns;
  if (!turns) return `Self-routing: no turns logged yet (${file}).${on ? "" : " Turn it on in /config: Self-routing (experimental)."}`;
  // the effort levels in their order, then anything else (a baseline like max, or unknown)
  const levels = Object.keys(s.byLevel).sort((a, b) => {
    const i = EFFORTS.indexOf(a), j = EFFORTS.indexOf(b);
    return (i < 0 ? EFFORTS.length : i) - (j < 0 ? EFFORTS.length : j);
  });
  const models = Object.keys(s.byModel).sort((a, b) => s.byModel[b].turns - s.byModel[a].turns || a.localeCompare(b));
  const mw = Math.max(11, ...models.map((m) => m.length + 2));
  const modelRow = (label, turns, routed, cost, read, write) => `${label.padEnd(mw)}${String(turns).padStart(5)}${String(routed).padStart(7)}${cost.padStart(11)}${read.padStart(11)}${write.padStart(11)}`;
  const carried = s.carried.turns ? `, ${s.carried.turns} carried over` : "";
  return [
    `Self-routing (${on ? "on" : "off"}): ${turns} ${turns === 1 ? "turn" : "turns"} in ${file}, ${s.routed.turns} routed (${Math.round((100 * s.routed.turns) / turns)}%)${carried}`,
    "",
    row("level", "turns", "cost/turn", "read/turn", "write/turn", "time/turn"),
    ...levels.map((l) => {
      const v = s.byLevel[l];
      return row(l, v.turns, money(per(v, "costUsd")), tokens(per(v, "cacheReadTokens")), tokens(per(v, "cacheWriteTokens")), time(per(v, "elapsedMs")));
    }),
    "",
    group("routed", s.routed),
    ...(s.carried.turns ? [group("carried", s.carried)] : []),
    group("unrouted", s.unrouted),
    "",
    modelRow("model", "turns", "routed", "cost/turn", "read/turn", "write/turn"),
    ...models.map((m) => {
      const v = s.byModel[m];
      return modelRow(m, v.turns, v.routed, money(per(v, "costUsd")), tokens(per(v, "cacheReadTokens")), tokens(per(v, "cacheWriteTokens")));
    }),
    "",
    SELF_SELECTED,
    "",
    `Route calls that changed nothing: ${s.noops}`,
  ].join("\n");
}

const shown = (file) => {
  const home = process.env.HOME || os.homedir();
  return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
};

export const call = async (args) => {
  const sub = String(args ?? "").trim();
  if (sub && sub !== "stats") return { type: "text", value: USAGE };
  return { type: "text", value: routeStatsText(readRouteLog(), { on: readSubagentSettings().selfRouting, file: shown(routeLogPath()) }) };
};

export default { call };
