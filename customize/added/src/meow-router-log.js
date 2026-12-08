// The effort router's local telemetry: one JSONL file per month in the session config directory,
// meowcode/router/router-YYYY-MM.jsonl, holding step, turn, signal, audit and session records.
// Several sessions append to the same file, so every record is a single appendFileSync of one
// line under 4 KB (O_APPEND keeps such lines whole) and readers skip a line that doesn't parse.
// Nothing is buffered and the file is never rewritten. No prompt text, digest, tool output, path
// or command is stored; the model text that is (reasons and audit notes) is redacted on write.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The session's config directory (CLAUDE_CONFIG_DIR, which the meowcode launcher sets), else
// ~/.claude as upstream defaults it; ~ is HOME, as the other meowcode modules read it.
const home = () => process.env.HOME || os.homedir();
const upstreamConfigDir = () => path.join(home(), ".claude");
const configDir = () => process.env.CLAUDE_CONFIG_DIR || upstreamConfigDir();

export const routerLogDir = () => path.join(configDir(), "meowcode", "router");

// Months are UTC months, the same calendar the records' ISO times are written in.
const monthKey = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
export const routerLogPath = (date = new Date()) => path.join(routerLogDir(), `router-${monthKey(date)}.jsonl`);

// ---- privacy -----------------------------------------------------------------------------------
// A word that contains / or \ is taken for a path and replaced whole, and any run of 20 or more
// letters, digits, _ or - (an id, a key, a hash) is replaced too.
const REDACTED = "[redacted]";
export function redact(text) {
  if (typeof text !== "string") return text;
  return text
    .split(/(\s+)/)
    .map((w) => (/[\\/]/.test(w) ? REDACTED : w))
    .join("")
    .replace(/[\p{L}\p{N}_-]{20,}/gu, REDACTED);
}

// ---- writing -----------------------------------------------------------------------------------
const MAX_LINE = 4000;

// Cuts every string to `chars` and every list to `items`, so an oversized record still fits on
// one line. Applied only to a record that would not fit as it is.
function shrink(v, chars, items) {
  if (typeof v === "string") return v.length > chars ? v.slice(0, chars) : v;
  if (Array.isArray(v)) return v.slice(0, items).map((x) => shrink(x, chars, items));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x, chars, items)]));
  return v;
}

// The record as one JSON line under 4 KB, cutting long strings and lists when needed; null when
// even the cut record does not fit or does not serialize.
function line(record) {
  for (const [chars, items] of [[Infinity, Infinity], [300, 40], [60, 10]]) {
    const text = JSON.stringify(chars === Infinity ? record : shrink(record, chars, items));
    if (Buffer.byteLength(text, "utf8") < MAX_LINE) return `${text}\n`;
  }
  return null;
}

// Appends one record to this month's file, adding v: 1 and the time when they are missing and
// redacting reasons and notes. The directory is made 0700 and the file 0600, readable by the user
// alone. Never throws: a step must not fail over its log line.
export function writeRecord(record) {
  try {
    if (!record || typeof record !== "object" || Array.isArray(record)) return false;
    const rec = { ...record };
    if (rec.v == null) rec.v = 1;
    if (rec.time == null) rec.time = new Date().toISOString();
    if (typeof rec.reason === "string") rec.reason = redact(rec.reason);
    if (typeof rec.note === "string") rec.note = redact(rec.note);
    if (rec.decision && typeof rec.decision === "object" && typeof rec.decision.reason === "string") {
      rec.decision = { ...rec.decision, reason: redact(rec.decision.reason) };
    }
    const text = line(rec);
    if (!text) return false;
    const t = Date.parse(rec.time);
    const file = routerLogPath(Number.isFinite(t) ? new Date(t) : new Date());
    const dir = path.dirname(file);
    // the parent is shared with other meowcode files and keeps its usual mode; only the router's
    // own directory is private
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    fs.appendFileSync(file, text, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// ---- reading -----------------------------------------------------------------------------------
// The objects in a JSONL file; a missing file is empty and a line that doesn't parse is skipped.
function readJsonl(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const out = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l);
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(v);
    } catch {}
  }
  return out;
}

const ms = (v, fallback) => {
  const n = v instanceof Date ? v.getTime() : Number(v);
  return Number.isNaN(n) ? fallback : n;
};

// Every record whose time falls in [since, until], from each monthly file overlapping the range,
// oldest file first. A record without a readable time is skipped.
export function readRouterLog({ since = 0, until = Infinity } = {}) {
  const from = ms(since, 0);
  const to = ms(until, Infinity);
  let names;
  try { names = fs.readdirSync(routerLogDir()); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    const m = /^router-(\d{4})-(\d{2})\.jsonl$/.exec(name);
    if (!m) continue;
    const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, 1);
    const end = Date.UTC(Number(m[1]), Number(m[2]), 1);
    if (end <= from || start > to) continue;
    for (const r of readJsonl(path.join(routerLogDir(), name))) {
      const t = Date.parse(r.time);
      if (Number.isFinite(t) && t >= from && t <= to) out.push(r);
    }
  }
  return out;
}

// The old Route tool's turn log (meowcode/route-log.jsonl), in the config dir and in ~/.claude,
// each line as a turn of the "self-routing" period. Older lines logged a level carried over from
// the previous turn as the first route, with a "carried over…" reason; that level is read back
// as carriedEffort and left out of the turn's own routes.
export function readSelfRoutingLog() {
  const files = [...new Set([configDir(), upstreamConfigDir()].map((d) => path.resolve(d, "meowcode", "route-log.jsonl")))];
  const out = [];
  for (const file of files) {
    for (const e of readJsonl(file)) {
      const entry = { type: "turn", period: "self-routing", ...e };
      const reasons = Array.isArray(e.reasons) ? e.reasons : [];
      const routes = Array.isArray(e.routedEfforts) ? e.routedEfforts : [];
      if (!("carriedEffort" in e) && routes.length && typeof reasons[0] === "string" && reasons[0].startsWith("carried over")) {
        entry.carriedEffort = typeof routes[0] === "string" && routes[0] ? routes[0] : null;
        entry.routedEfforts = routes.slice(1);
        entry.reasons = reasons.slice(1);
      } else if (!("carriedEffort" in e)) {
        entry.carriedEffort = null;
      }
      entry.type = "turn";
      entry.period = "self-routing";
      out.push(entry);
    }
  }
  return out;
}

// ---- record normalizers --------------------------------------------------------------------------
// Each gives exactly the record's fields: unknown or ill-typed values are null, lists [] and maps
// {}. Anything else passed in is dropped, so nothing outside the record's shape reaches the log.
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === "string" && v ? v : null);
const bool = (v) => (typeof v === "boolean" ? v : null);
const int = (v) => (Number.isInteger(v) ? v : null);
const oneOf = (list) => (v) => (list.includes(v) ? v : null);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : []);
const counts = (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([, n]) => num(n) !== null));
};
// a time as an ISO string: epoch ms are converted, and a string that doesn't parse is unknown
const time = (v) => {
  const t = typeof v === "number" ? v : typeof v === "string" && v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const common = (type, f) => ({ v: 1, type, time: str(f.time), session: str(f.session) });

const MODES = ["off", "shadow", "on"];
const WHY = ["router", "user", "held-hook", "held-env", "stood-down"];
const SWITCH_WHY = ["decision", "failure-raise", "held-raise"];
const STAND_DOWN = ["off", "no-per-message", "no-effort", "budget", "paused", "no-turn"];
// the provider that serves a step's model; google is Plan 2's, kept so its records need no change
const PROVIDERS = ["anthropic", "openai", "google", "fake"];
const OUTCOMES = ["ok", "error", "test-fail"];
const REASON_CHARS = 120;

function decision(d) {
  if (!d || typeof d !== "object") return null;
  const t = d.tokens && typeof d.tokens === "object" ? d.tokens : null;
  return {
    at: oneOf(["turn", "step"])(d.at),
    level: str(d.level),
    confidence: num(d.confidence),
    kind: str(d.kind),
    // redacted before the cut, so a cut can't shorten a long token below the redaction rule
    reason: typeof d.reason === "string" ? redact(d.reason).slice(0, REASON_CHARS) : null,
    routerModel: str(d.routerModel),
    latencyMs: num(d.latencyMs),
    ready: bool(d.ready),
    tokens: t ? { input: num(t.input), output: num(t.output), cacheRead: num(t.cacheRead) } : null,
    costUsd: num(d.costUsd),
  };
}

function usage(u) {
  if (!u || typeof u !== "object") return null;
  return { input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite) };
}

// One per main-loop response. `decision` is the decision made for this step, if any; `kind` is the
// kind of work of the decision behind the level in force, which in shadow is the one behind
// `wouldHave` (null when no confident decision has set it since the turn's start or an /effort
// change, and on a stand-down, a hook hold or mode off; a confident keep at the user's level
// sets it).
// Most steps under points timing have no decision of their own but do have a kind. `switched`
// says the step follows a change of level, and `switchWhy` why the router changed it: `decision`
// (a decision applied when it landed), `failure-raise` (a raise a failed step let through the
// hold) or `held-raise` (a raise that landed inside the hold and applied once the hold ended);
// a line retried after one the request didn't carry keeps the reason of the change it retries.
// Null when the step follows no switch, or a switch that is the router stepping aside.
// `provider` is the provider that serves `model` (null for any other value). `line` says the step
// follows a line point that moved the level: for an anthropic model an effort line joined the
// conversation there; for a registry id the level went top-level instead, with no line.
export function stepRecord(f = {}) {
  f = f && typeof f === "object" ? f : {};
  return {
    ...common("step", f),
    turn: str(f.turn),
    step: int(f.step),
    model: str(f.model),
    provider: oneOf(PROVIDERS)(f.provider),
    mode: oneOf(MODES)(f.mode),
    baseline: str(f.baseline),
    caps: strings(f.caps),
    ceiling: str(f.ceiling),
    level: str(f.level),
    why: oneOf(WHY)(f.why),
    standDown: oneOf(STAND_DOWN)(f.standDown),
    decision: decision(f.decision),
    wouldHave: str(f.wouldHave),
    kind: str(f.kind),
    switched: bool(f.switched),
    switchWhy: oneOf(SWITCH_WHY)(f.switchWhy),
    line: bool(f.line),
    routerCostUsd: num(f.routerCostUsd),
    usage: usage(f.usage),
    costUsd: num(f.costUsd),
    outputCostUsd: num(f.outputCostUsd),
    ms: num(f.ms),
    ttftMs: num(f.ttftMs),
    thinkingMs: num(f.thinkingMs),
    requestId: str(f.requestId),
    messageUuid: str(f.messageUuid),
    tools: strings(f.tools),
    outcome: oneOf(OUTCOMES)(f.outcome),
    audit: bool(f.audit),
  };
}

// One per user turn. `start` and `end` are ISO times, `down` and `up` whether the router ran a
// request below or above the user's level (router-set steps only, not an /effort change, a hook
// or the env), and `redo` a count.
export function turnRecord(f = {}) {
  f = f && typeof f === "object" ? f : {};
  return {
    ...common("turn", f),
    turn: str(f.turn),
    human: bool(f.human),
    start: time(f.start),
    end: time(f.end),
    steps: int(f.steps),
    levels: counts(f.levels),
    wouldHave: counts(f.wouldHave),
    switches: int(f.switches),
    down: bool(f.down),
    up: bool(f.up),
    mainCostUsd: num(f.mainCostUsd),
    routerCostUsd: num(f.routerCostUsd),
    ms: num(f.ms),
    interrupted: bool(f.interrupted),
    failedChecks: int(f.failedChecks),
    redo: int(f.redo),
  };
}

// One per audited step, written by the runtime (meow-router-session.js) with no normalizer: the
// step's session, turn, step index and requestId; `level`, the level the auditor judged, which is
// the level in force for the step (the one it ran at in mode on, the one the router would have set
// in shadow, the user's when it would have set none) and not the step's own decision; the
// auditor's verdict, better level, confidence and redacted note; auditModel and costUsd.

// ---- spend ---------------------------------------------------------------------------------------
// The month's spend in USD, for the month `date` falls in: "router" is every step's router calls
// and every signal classification, "audit" every audit.
export function monthSpend(records, kind, date = new Date()) {
  const month = monthKey(date);
  let sum = 0;
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== "object") continue;
    const t = Date.parse(r.time);
    if (!Number.isFinite(t) || monthKey(new Date(t)) !== month) continue;
    const cost =
      kind === "router" ? (r.type === "step" ? r.routerCostUsd : r.type === "signal" ? r.costUsd : null)
      : kind === "audit" ? (r.type === "audit" ? r.costUsd : null)
      : null;
    if (typeof cost === "number" && Number.isFinite(cost)) sum += cost;
  }
  return sum;
}
