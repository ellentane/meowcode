// /route stats: the self-routing experiment's turn log (meow-route.js), summed up. Every turn is
// logged while the experiment is on, routed or not, so the table sets turns by level against
// each other and the routed turns against the unrouted ones, per turn:
//
//   Self-routing (on): 6 turns in ~/.local/share/meowcode/config/meowcode/route-log.jsonl
//
//   level      turns  cost/turn  time/turn
//   low            2    $0.3125       4.5s
//   high           2    $0.6250      27.0s
//
//   routed         3    $0.5000      20.0s
//   unrouted       3    $0.2500      11.0s
//
// Plain `/route` shows the same.
import os from "node:os";
import { readRouteLog, summarizeRouteLog, routeLogPath } from "../meow-route.js";
import { readSubagentSettings } from "../meow-subagent-settings.js";
import { EFFORTS } from "../meow-subagent-guide.js";

const USAGE = "Usage: /route stats";

const money = (n) => (n == null ? "–" : `$${n.toFixed(4)}`);
function time(ms) {
  if (ms == null) return "–";
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}
const row = (label, turns, cost, ms) => `${label.padEnd(11)}${String(turns).padStart(5)}${cost.padStart(11)}${ms.padStart(11)}`;

// the text for the log's entries; `on` is the experiment's setting, `file` the log's path as shown
export function routeStatsText(lines, { on, file }) {
  const s = summarizeRouteLog(lines);
  const turns = s.routed.turns + s.unrouted.turns;
  if (!turns) return `Self-routing: no turns logged yet (${file}).${on ? "" : " Turn it on in /config: Self-routing (experimental)."}`;
  // the effort levels in their order, then anything else (a baseline like max, or default)
  const levels = Object.keys(s.byLevel).sort((a, b) => {
    const i = EFFORTS.indexOf(a), j = EFFORTS.indexOf(b);
    return (i < 0 ? EFFORTS.length : i) - (j < 0 ? EFFORTS.length : j);
  });
  return [
    `Self-routing (${on ? "on" : "off"}): ${turns} ${turns === 1 ? "turn" : "turns"} in ${file}`,
    "",
    row("level", "turns", "cost/turn", "time/turn"),
    ...levels.map((l) => {
      const v = s.byLevel[l];
      return row(l, v.turns, money(v.costUsd / v.turns), time(v.elapsedMs / v.turns));
    }),
    "",
    row("routed", s.routed.turns, money(s.routed.avgCostUsd), time(s.routed.avgElapsedMs)),
    row("unrouted", s.unrouted.turns, money(s.unrouted.avgCostUsd), time(s.unrouted.avgElapsedMs)),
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
