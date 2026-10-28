// /subagents stats: the subagent launch log (meow-subagent-log.js), summed up. Launches by model
// and effort and by context path, each with how many completed of those whose outcome is logged,
// and the median time, tokens and credited cost; then the prompt check's bounces by rule:
//
//   Subagents: 9 launches, 2 bounced, in ~/.local/share/meowcode/config/meowcode/subagent-log.jsonl
//   Harder tasks get bigger models and more effort, so the rows are not a controlled comparison.
//
//   model    effort   launches   done     time   tokens       cost
//   haiku    low             4   100%     8.0s      12k    $0.0120
//   sonnet   medium          3    67%    42.0s      48k    $0.3100
//   opus     high            2      -        -        -          -
//
//   context  launches   done     time   tokens       cost
//   fresh           7    86%    12.0s      20k    $0.0400
//   briefing        2   100%    40.0s      52k    $0.2800
//
//   prompt check: 2 of 11 checked calls bounced (18%)
//     pressure      2
//     short         1
//
//   2 launches have no logged outcome (still running, or the session ended first).
//
// Plain `/subagents` shows the same.
import os from "node:os";
import { readSubagentLog, summarizeSubagentLog, subagentLogPath } from "../meow-subagent-log.js";

const USAGE = "Usage: /subagents stats";
export const CAVEAT = "Harder tasks get bigger models and more effort, so the rows are not a controlled comparison.";

const DASH = "-";
const money = (n) => (n == null ? DASH : `$${n.toFixed(4)}`);
function time(ms) {
  if (ms == null) return DASH;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}
function tokens(n) {
  if (n == null) return DASH;
  if (n < 1000) return String(Math.round(n));
  return n < 1e6 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`;
}
const pct = (r) => (r == null ? DASH : `${Math.round(r * 100)}%`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// the figures after a row's label(s): launches, done, time, tokens, cost
const figures = (g) => `${String(g.launches).padStart(8)}${pct(g.completionRate).padStart(7)}${time(g.medianDurationMs).padStart(9)}${tokens(g.medianTokens).padStart(9)}${money(g.medianCostUsd).padStart(11)}`;
const HEAD = `${"launches".padStart(8)}${"done".padStart(7)}${"time".padStart(9)}${"tokens".padStart(9)}${"cost".padStart(11)}`;

// the text for the log's entries; `file` is the log's path as shown
export function subagentStatsText(lines, { file }) {
  const s = summarizeSubagentLog(lines);
  if (!s.launches && !s.bounces.total) return `Subagents: nothing logged yet (${file}).`;
  const out = [
    `Subagents: ${plural(s.launches, "launch", "launches")}, ${s.bounces.total} bounced, in ${file}`,
    CAVEAT,
  ];
  if (s.launches) {
    const mw = Math.max(5, ...s.byChoice.map((r) => r.model.length)) + 2;
    const ew = Math.max(6, ...s.byChoice.map((r) => r.effort.length)) + 1;
    out.push("", `${"model".padEnd(mw)}${"effort".padEnd(ew)}${HEAD}`);
    for (const r of s.byChoice) out.push(`${r.model.padEnd(mw)}${r.effort.padEnd(ew)}${figures(r)}`);
    const cw = Math.max(7, ...s.byContext.map((r) => r.context.length)) + 1;
    out.push("", `${"context".padEnd(cw)}${HEAD}`);
    for (const r of s.byContext) out.push(`${r.context.padEnd(cw)}${figures(r)}`);
  }
  const b = s.bounces;
  out.push("", b.rate == null ? "prompt check: no checked calls logged" : `prompt check: ${b.total} of ${plural(b.calls, "checked call")} bounced (${pct(b.rate)})`);
  const rules = Object.entries(b.byRule).sort(([ra, a], [rb, c]) => c - a || ra.localeCompare(rb));
  const rw = Math.max(12, ...rules.map(([r]) => r.length)) + 2;
  for (const [rule, n] of rules) out.push(`  ${rule.padEnd(rw)}${String(n).padStart(3)}`);
  if (s.open) out.push("", `${plural(s.open, "launch has", "launches have")} no logged outcome (still running, or the session ended first).`);
  return out.join("\n");
}

const shown = (file) => {
  const home = process.env.HOME || os.homedir();
  return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
};

export const call = async (args) => {
  const sub = String(args ?? "").trim();
  if (sub && sub !== "stats") return { type: "text", value: USAGE };
  return { type: "text", value: subagentStatsText(readSubagentLog(), { file: shown(subagentLogPath()) }) };
};

export default { call };
