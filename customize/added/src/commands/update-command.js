// /update: the fork's self-update, from inside the TUI. Everything runs through `bun fork`
// (tools/fork/cli.js in the checkout recorded in the store's state); this file reads that state,
// starts the CLI and shows what it does.
//
//   /update            what's new since the installed release, in a review dialog; then update
//                      (in the background, followed live in a chat message) or skip that release
//   /update status     installed build, this session's build, latest release, progress
//   /update now        update without the review
//   /update rollback   switch back to the previous build (instant)
//   /update log        the end of the update log
//   /update check      look for a newer release now (a few bytes)
//
// The review dialog fades the rest of the screen (meow-scrim.js). The chat messages are
// meow-update.js's: one follows the flow from the check to the installed build, a second says
// how it ended. When it is done, /restart brings this conversation onto the new build.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { jsx, jsxs } from "../vendor/react/jsx-runtime.js";
import { Box2 as Box, Ansi as Text } from "../vendor/ink/screen-renderer.js";
import { useEffect, useMemo, useRef, useState } from "../vendor/react/react.js";
import { useResolvedTheme } from "../ui/theme/theme-provider.js";
import { chalkInstance as chalk } from "../vendor/chalk/chalk.js";
import { useTerminalSize } from "../ui/hooks/terminal/use-terminal-size.js";
import { useKeybindings } from "../ui/hooks/keybindings/double-press-keybinding.js";
import { MeowMascot } from "../meow-mascot.js";
import { useScrim } from "../meow-scrim.js";
import { getFlow, setFlow, useFlow, newFlowId, updateNote, elapsedSince, STAGE_LABEL } from "../meow-update.js";
import { canRestartOnCurrent } from "../meow-current.js";

const STORE = process.env.MEOWCODE_FORK_STORE ?? path.join(os.homedir(), ".local/share/meowcode/fork");
const STATE = path.join(STORE, "state.json");
const LOG = path.join(STORE, "update.log");
const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

const text = (value) => ({ type: "text", value });
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } };
const cmp = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const ago = (iso) => { const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); return s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
// this binary's build (defined at build time; absent when run from source)
const RUNNING = typeof MEOWCODE_BUILD_ID === "string" ? MEOWCODE_BUILD_ID : null;

// ---- the CLI ------------------------------------------------------------------------------
// awaited without blocking the TUI (a release check on a slow network can take seconds)
function cli(st, args, { detached = false, timeout = 30_000 } = {}) {
  const script = st.repo && path.join(st.repo, "tools/fork/cli.js");
  if (!script || !fs.existsSync(script)) return detached ? { error: NO_REPO } : Promise.resolve({ status: 1, out: "", err: NO_REPO, missing: true });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE") delete env[k];
  if (detached) {
    fs.mkdirSync(STORE, { recursive: true });
    const log = fs.openSync(LOG, "a");
    fs.writeSync(log, `\n=== ${args.join(" ")} @ ${new Date().toISOString()}\n`);
    const child = spawn("bun", [script, ...args], { cwd: st.repo, detached: true, stdio: ["ignore", log, log], env });
    fs.closeSync(log); // the child has its own copy
    child.on("error", () => {});
    child.unref();
    return { pid: child.pid };
  }
  return new Promise((resolve) => {
    const child = spawn("bun", [script, ...args], { cwd: st.repo, env, stdio: ["ignore", "pipe", "pipe"], timeout });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => resolve({ status: 1, out: "", err: e.message }));
    child.on("close", (status) => resolve({ status: status ?? 1, out: out.trim(), err: err.trim() }));
  });
}
const NO_REPO = "the meowcode-src checkout (tools/fork) wasn't found; run `bun fork update` there once";
const lastLine = (s) => String(s ?? "").trim().split("\n").filter(Boolean).pop()?.replace(/^fork: /, "") ?? "";

function status(st) {
  const lines = [];
  const inst = st.installed;
  if (inst) {
    const build = inst.id.split("-")[1];
    lines.push(`Meowcode ${inst.version} · build ${build}`);
    if (RUNNING && RUNNING !== build) lines.push(`This session runs build ${RUNNING}; /restart switches to ${build} and keeps this conversation.`);
  } else lines.push("No build installed by the fork pipeline yet.");
  const run = st.run;
  if (run?.pid && alive(run.pid)) {
    lines.push(`Running: ${run.label ?? "update"} · ${run.step ?? "?"}/${run.of ?? 6} ${run.stage ?? "starting"} (${ago(run.stageAt ?? run.at)})`);
    return lines.join("\n");
  }
  const latest = st.latest?.version;
  if (latest && inst && cmp(latest, inst.version) > 0) lines.push(`Update available: ${inst.version} → ${latest}${st.skipped === latest ? " (skipped)" : ""}. /update shows what's new.`);
  else if (latest) lines.push(`Latest release ${latest} (checked ${ago(st.latest.at)} ago): up to date.`);
  if (st.last && !st.last.ok) lines.push(`Last update failed at ${st.last.stage ?? "?"}: ${st.last.error}\n\`/update log\` has the details.`);
  if (st.last?.drift) lines.push(`Edits you had made in src/ were saved to ${st.last.drift}.`);
  if (st.last?.ok && st.last.repaired) lines.push(`It fixed ${st.last.repaired.patches.join(", ") || "customize"} itself (commit ${st.last.repaired.commit.slice(0, 8)}): ${st.last.repaired.summary}`);
  const older = (st.history ?? []).slice(0, -1);
  if (older.length) lines.push(`\`/update rollback\` returns to build ${older[older.length - 1].split("-")[1]}.`);
  return lines.join("\n");
}

// ---- the flow ------------------------------------------------------------------------------
// One per /update: { id, ctx } plus the flow's state in meow-update.js's store (what its chat
// message shows). Lives in this module, not in React, so the update goes on being followed after
// the dialog closes, until the background run ends.
function newFlow(ctx, state) {
  const flow = { id: newFlowId(), ctx };
  Object.defineProperties(flow, { from: { get: () => getFlow(flow.id)?.from }, to: { get: () => getFlow(flow.id)?.to } });
  setFlow(flow.id, { startedAt: new Date().toISOString(), ...state });
  return flow;
}
// the flow's first message, which follows it from here on
function openNote(flow, content) {
  const note = updateNote({ flow: flow.id, kind: "start", from: flow.from, to: flow.to }, content);
  setFlow(flow.id, { note });
  append(flow.ctx, note);
}
function append(ctx, message) {
  if (ctx.appendSystemMessage) ctx.appendSystemMessage(message);
  else ctx.applyMessageOp?.({ type: "append", messages: [message] });
}
// the saved text of the flow's first message, kept in step with it (a resumed session shows that)
function settle(flow, content) {
  const f = getFlow(flow.id);
  if (!f?.note) return;
  f.note = { ...f.note, content };
  flow.ctx.applyMessageOp?.({ type: "replace-by-uuid", uuid: f.note.uuid, message: f.note });
}

// While a background update runs: its stage each second; when it ends, how (state.last).
function follow(flow, pid, since = new Date().toISOString()) {
  setFlow(flow.id, { phase: "updating", startedAt: since, run: { step: 1, of: 6, stage: "fetch" } });
  settle(flow, `Updating to ${flow.to}\nin the background`);
  const timer = setInterval(() => {
    const st = readState();
    if (alive(pid)) {
      // (until it holds the run lock, the state's run is someone else's or none)
      if (st.run?.pid === pid) setFlow(flow.id, { run: { step: st.run.step, of: st.run.of, stage: st.run.stage } });
      return;
    }
    clearInterval(timer);
    finish(flow, st);
  }, 1000);
  timer.unref?.();
}

// the last thing the CLI said in the update log (why a run that never got going stopped)
function logTail() {
  try { return lastLine(fs.readFileSync(LOG, "utf8").split("\n").slice(-20).filter((l) => !l.startsWith("===")).join("\n")); } catch { return ""; }
}

// a release whose patches the update fixed itself (tools/fork/stages/repair.js) says so
const repairedLine = (last) => last?.repaired ? `fixed ${last.repaired.patches.join(", ") || "customize"} for it, commit ${last.repaired.commit.slice(0, 8)} · ` : "";

function finish(flow, st) {
  // state.last is this run's only if it was written after the run started
  const fresh = Date.parse(st.last?.at ?? 0) >= Date.parse(getFlow(flow.id).startedAt) - 5000;
  if (!fresh) st = { ...st, last: { ok: false, error: logTail() || "the update ended before it started; /update log has the details" } };
  const ok = st.last?.ok;
  const build = st.last?.id?.split("-")[1];
  const restart = canRestartOnCurrent()
    ? "type /restart to switch: this conversation comes with you"
    : "restart Meowcode to switch";
  // this message keeps the record (how long, how far); the next one says what it means
  const took = elapsedSince(getFlow(flow.id).startedAt);
  const run = getFlow(flow.id).run ?? {};
  if (ok) {
    setFlow(flow.id, { phase: "done", result: build, took });
    settle(flow, `Updated to ${flow.to} in ${took}\nbuild ${build}`);
  } else {
    const where = `${run.step ?? "?"}/${run.of ?? 6} ${STAGE_LABEL[st.last?.stage ?? run.stage] ?? st.last?.stage ?? run.stage ?? ""}`.trim();
    setFlow(flow.id, { phase: "failed", took, where });
    settle(flow, `The update to ${flow.to} stopped after ${took}\nat ${where}`);
  }
  // the outcome as its own message, once no reply is streaming (it would land inside the reply)
  const note = ok
    ? updateNote({ flow: flow.id, kind: "done", from: flow.from, to: flow.to, build }, `Meowcode ${flow.to} is installed\n${repairedLine(st.last)}${restart}`)
    : updateNote({ flow: flow.id, kind: "failed", from: flow.from, to: flow.to },
      `The update to ${flow.to} stopped${st.last?.stage ? ` at ${st.last.stage}` : ""}\n${lastLine(st.last?.error)} · your current build keeps working; /update log has the details`);
  const post = () => {
    if (flow.ctx.getIsResponseStreaming?.()) { setTimeout(post, 1000).unref?.(); return; }
    append(flow.ctx, note);
  };
  post();
}

// starts the update of the release the user reviewed (not whatever is newest by then)
function startUpdate(flow) {
  const st = readState();
  const r = cli(st, ["update", flow.to, "--notify"], { detached: true });
  if (r.error) {
    setFlow(flow.id, { phase: "failed", error: r.error });
    settle(flow, `The update to ${flow.to} couldn't start\n${r.error}`);
    return;
  }
  follow(flow, r.pid);
}

// check -> review (the dialog) -> update or skip. True when there is a release to review; otherwise
// the first message says why not.
async function check(flow) {
  let st = readState();
  if (!st.latest || Date.now() - Date.parse(st.latest.at) > HOUR) {
    const r = await cli(st, ["latest"], { timeout: 20_000 });
    if (r.missing) return fail(flow, r.err);
    st = readState();
  }
  const from = st.installed?.version, to = st.latest?.version;
  if (!from || !to) return fail(flow, from ? "couldn't reach the release channel" : "no build installed by the fork pipeline yet; run `bun fork update` once");
  setFlow(flow.id, { from, to });
  if (cmp(to, from) <= 0) {
    setFlow(flow.id, { phase: "uptodate" });
    settle(flow, `Meowcode is up to date\n${from} is the newest release`);
    return false;
  }
  const r = await cli(st, ["notes", from, to, "--json"], { timeout: 150_000 });
  let notes = null;
  try { notes = JSON.parse(r.out); } catch {}
  if (!notes) return fail(flow, lastLine(r.err) || "couldn't read the release notes");
  const count = notes.versions.reduce((n, v) => n + v.notes.length, 0);
  setFlow(flow.id, { phase: "review", notes, count });
  return true;
}
function fail(flow, error) {
  setFlow(flow.id, { phase: "error", error });
  settle(flow, `Couldn't check for updates\n${error}`);
  return false;
}

// ---- the review dialog -------------------------------------------------------------------------
// display width: wide (CJK, emoji) characters take two columns
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1F300}-\u{1FAFF}]/u;
const width = (s) => { let n = 0; for (const ch of s) n += WIDE.test(ch) ? 2 : 1; return n; };

// `code` spans keep their own colour; words wrap at spaces, longer ones are cut
export function wrapText(str, cols) {
  const tokens = [];
  String(str).split("`").forEach((part, i) => { for (const m of part.matchAll(/ +|[^ ]+/g)) tokens.push({ text: m[0], code: i % 2 === 1 }); });
  const lines = [];
  let line = [], used = 0;
  const flush = () => { while (line.length && /^ +$/.test(line.at(-1).text)) used -= width(line.pop().text); lines.push(line); line = []; used = 0; };
  for (let t of tokens) {
    if (/^ +$/.test(t.text)) { if (used && used < cols) { line.push({ ...t, text: " " }); used += 1; } continue; }
    if (used + width(t.text) > cols && used) flush();
    while (width(t.text) > cols) {
      let cut = "", w = 0;
      for (const ch of t.text) { if (w + width(ch) > cols - used) break; cut += ch; w += width(ch); }
      line.push({ ...t, text: cut }); flush();
      t = { ...t, text: t.text.slice(cut.length) };
    }
    if (t.text) { line.push(t); used += width(t.text); }
  }
  if (line.length || !lines.length) flush();
  return lines;
}

const GROUPS = [
  ["new", "New", "+", "success"],
  ["improved", "Improved", "↑", "meow_body"],
  ["changed", "Changed", "~", "warning"],
  ["fixed", "Fixed", "•", "suggestion"],
  ["other", "Also", "·", "inactive"],
];

// every line the dialog can scroll through: { segs, prefix, prefixColor, color, dim, bold }
export function reviewLines(notes, cols) {
  const out = [];
  const blank = () => out.push({ segs: [] });
  const para = (str, opts = {}) => { for (const segs of wrapText(str, cols)) out.push({ segs, ...opts }); };
  const item = (str, bullet, bulletColor, opts = {}) => {
    wrapText(str, cols - 2).forEach((segs, i) => out.push({ segs, prefix: i ? "  " : `${bullet} `, prefixColor: bulletColor, ...opts }));
  };
  const heading = (str, color = "meow_body") => out.push({ segs: [{ text: str }], color, bold: true });
  // a release out before its notes: said first, so nobody scrolls for them
  for (const v of notes.missing ?? []) para(`${v} has no release notes published yet${notes.versions.length ? "; below is everything up to it" : ""}.`, { dim: true });
  if (notes.missing?.length && notes.versions.length) blank();
  if (notes.summary) para(notes.summary.text);
  else if (notes.summaryError && notes.versions.length) para(`No summary this time (${notes.summaryError}). Everything that changed is below.`, { dim: true });
  const flat = notes.versions.flatMap((v) => v.notes.map((n, i) => ({ ...n, version: v.version, i })));
  const highlights = (notes.summary?.highlights ?? []).map(([v, i]) => flat.find((n) => n.version === v && n.i === i)).filter(Boolean);
  if (highlights.length) {
    blank(); heading("Worth knowing");
    for (const n of highlights) item(n.text, "◆", "meow_body");
  }
  const many = notes.versions.length > 1;
  const elsewhere = [];
  for (const v of notes.versions) {
    const here = v.notes.filter((n) => !n.where);
    elsewhere.push(...v.notes.filter((n) => n.where));
    if (!here.length) continue;
    blank();
    if (many) heading(`${v.version}`, "text");
    for (const [kind, label, bullet, color] of GROUPS) {
      const list = here.filter((n) => n.kind === kind);
      if (!list.length) continue;
      out.push({ segs: [{ text: `${label} (${list.length})` }], color, bold: true });
      for (const n of list) item(n.text, bullet, color);
    }
  }
  if (elsewhere.length) {
    blank();
    out.push({ segs: [{ text: `Not about the terminal (${elsewhere.length})` }], color: "inactive", bold: true });
    for (const n of elsewhere) item(`${n.where}: ${n.text}`, "·", "inactive", { dim: true });
  }
  return out;
}

function stats(notes) {
  const all = notes.versions.flatMap((v) => v.notes);
  if (!all.length) return "release notes not published yet";
  const here = all.filter((n) => !n.where);
  const parts = GROUPS.map(([kind, label]) => [here.filter((n) => n.kind === kind).length, label.toLowerCase()]).filter(([n]) => n);
  const elsewhere = all.length - here.length;
  return [...parts.map(([n, l]) => `${n} ${l === "also" ? "other" : l}`), ...(elsewhere ? [`${elsewhere} elsewhere`] : [])].join(" · ");
}

function Line({ line, cols }) {
  const children = [];
  if (line.prefix) children.push(jsx(Text, { color: line.prefixColor, dimColor: line.dim, children: line.prefix }, "p"));
  line.segs.forEach((s, i) => children.push(jsx(Text, { color: s.code ? "suggestion" : line.color, bold: line.bold, dimColor: line.dim, children: s.text }, i)));
  return jsx(Box, { width: cols, height: 1, children: jsx(Text, { wrap: "truncate", children: children.length ? children : " " }) });
}

function Button({ label, selected }) {
  return selected
    ? jsx(Text, { backgroundColor: "meow_body", color: "meow_background", bold: true, children: ` ${label} ` })
    : jsx(Text, { color: "inactive", children: ` ${label} ` });
}

function ReviewDialog({ flow, onUpdate, onSkip, onLater }) {
  const { columns, rows } = useTerminalSize();
  const theme = useResolvedTheme();
  const scrimRef = useScrim(theme, (chalk.level ?? 0) >= 3);
  const notes = flow.notes;
  // a popup: centred, and short enough that the faded session shows above it
  const outer = Math.max(30, Math.min(columns - 4, 100));
  const inner = outer - 4; // border + padding
  const lines = useMemo(() => reviewLines(notes, inner - 2), [notes, inner]); // a column for the scrollbar
  const tall = Math.min(rows - 2, Math.max(18, Math.floor(rows * 0.7)));
  // border 2, header 3, gap 1, more 1, buttons 1, hint 1: the rest scrolls
  const view = Math.max(3, Math.min(lines.length, tall - 9));
  const [top, setTop] = useState(0);
  const [choice, setChoice] = useState(0);
  const maxTop = Math.max(0, lines.length - view);
  const scroll = (d) => setTop((t) => Math.max(0, Math.min(maxTop, t + d)));
  const choices = [[`Update to ${flow.to}`, onUpdate], [`Skip ${flow.to}`, onSkip]];
  useKeybindings({
    "select:next": () => scroll(1),
    "select:previous": () => scroll(-1),
    "select:pageDown": () => scroll(view - 1),
    "select:pageUp": () => scroll(-(view - 1)),
    "select:first": () => setTop(0),
    "select:last": () => setTop(maxTop),
    "select:accept": () => choices[choice][1](),
    "select:cancel": () => onLater(),
  }, { context: "Select" });
  useKeybindings({
    "tabs:next": () => setChoice((c) => (c + 1) % choices.length),
    "tabs:previous": () => setChoice((c) => (c + choices.length - 1) % choices.length),
  }, { context: "Tabs" });
  useKeybindings({ "scroll:lineDown": () => scroll(3), "scroll:lineUp": () => scroll(-3) }, { context: "Scroll" });

  // scrollbar: a thumb as tall as the visible share, where the view is
  const thumb = Math.max(1, Math.round((view * view) / Math.max(view, lines.length)));
  const thumbAt = maxTop ? Math.round((top / maxTop) * (view - thumb)) : 0;
  const shown = lines.slice(top, top + view);
  const body = jsxs(Box, {
    flexDirection: "row",
    children: [
      jsx(Box, { flexDirection: "column", width: inner - 2, children: shown.map((l, i) => jsx(Line, { line: l, cols: inner - 2 }, top + i)) }),
      jsx(Box, { flexDirection: "column", width: 2, children: Array.from({ length: view }, (_, i) =>
        jsx(Text, { color: lines.length > view && i >= thumbAt && i < thumbAt + thumb ? "meow_body" : "subtle", children: lines.length > view ? (i >= thumbAt && i < thumbAt + thumb ? " ┃" : " │") : " " }, i)) }),
    ],
  });
  const more = lines.length - top - view;
  return jsxs(Box, {
    ref: scrimRef,
    flexDirection: "column",
    width: outer,
    marginLeft: Math.max(0, Math.floor((columns - outer) / 2)),
    borderStyle: "round",
    borderColor: "meow_body",
    paddingX: 1,
    children: [
      jsxs(Box, {
        flexDirection: "row",
        children: [
          jsx(Box, { flexShrink: 0, marginRight: 2, children: jsx(MeowMascot, {}) }),
          jsxs(Box, {
            flexDirection: "column",
            children: [
              jsxs(Text, { children: [jsx(Text, { bold: true, color: "meow_body", children: "What's new in Meowcode" })] }),
              jsxs(Text, { children: [jsx(Text, { bold: true, children: flow.from }), jsx(Text, { dimColor: true, children: " → " }), jsx(Text, { bold: true, color: "success", children: flow.to }),
                jsx(Text, { dimColor: true, children: notes.versions.length > 1 ? `  ${notes.versions.length} releases` : "" })] }),
              jsx(Text, { dimColor: true, wrap: "truncate", children: stats(notes) }),
            ],
          }),
        ],
      }),
      jsx(Text, { children: " " }),
      body,
      jsx(Text, { dimColor: true, children: more > 0 ? `  ↓ ${more} more line${more === 1 ? "" : "s"}` : " " }),
      jsxs(Box, { flexDirection: "row", justifyContent: "center", gap: 3, children: choices.map(([label], i) => jsx(Button, { label, selected: i === choice }, i)) }),
      jsx(Box, { justifyContent: "center", children: jsx(Text, { dimColor: true, wrap: "truncate", children: "↑↓ scroll · ←→ choose · enter confirm · esc decide later" }) }),
    ],
  });
}

// The panel /update shows where the prompt was: a line while it checks, then the dialog.
function UpdatePanel({ flow, onDone }) {
  const state = useFlow(flow.id);
  const settled = useRef(false);
  const close = () => { if (!settled.current) { settled.current = true; onDone(undefined, { display: "skip" }); } };
  const later = () => {
    setFlow(flow.id, { phase: "later" });
    if (flow.to) settle(flow, `${flow.to} can wait\n/update when you're ready`);
  };
  useEffect(() => {
    let live = true;
    check(flow).then((review) => { if (live && !review) close(); }, (e) => { fail(flow, e.message); close(); });
    return () => {
      live = false;
      // closed by something else (the dialog host, a new session) before a choice: it can wait
      if (["checking", "review"].includes(getFlow(flow.id)?.phase)) later();
    };
  }, []);
  const reviewing = state?.phase === "review";
  useKeybindings({ "select:cancel": () => { later(); close(); } }, { context: "Select", isActive: !reviewing });
  if (!reviewing) return jsx(Text, { dimColor: true, children: "  esc to stop checking" });
  return jsx(ReviewDialog, {
    flow: { ...state, from: flow.from, to: flow.to },
    onUpdate: () => { startUpdate(flow); close(); },
    onSkip: () => {
      setFlow(flow.id, { phase: "skipped" });
      settle(flow, `Skipped ${flow.to}\n/update still offers it`);
      cli(readState(), ["skip", flow.to]);
      close();
    },
    onLater: () => { later(); close(); },
  });
}

// ---- the command --------------------------------------------------------------------------
export const call = async (onDone, ctx, args) => {
  const sub = String(args ?? "").trim().split(/\s+/)[0] || "review";
  const say = (value) => { onDone(value, { display: "system" }); return null; };
  let st = readState();

  if (sub === "check" || (sub === "status" && (!st.latest || Date.now() - Date.parse(st.latest.at) > DAY))) {
    const r = await cli(st, ["latest"], { timeout: 20_000 });
    if (r.missing) return say(r.err);
    if (r.status !== 0 && sub === "check") return say(`Couldn't reach the release channel. ${lastLine(r.err)}`.trim());
    st = readState();
  }
  if (sub === "status" || sub === "check") return say(status(st));
  if (sub === "rollback") {
    const r = await cli(st, ["rollback"]);
    if (r.missing) return say(r.err);
    return say(r.status === 0 ? `${r.out}\n/restart switches this session to it.` : `Rollback failed: ${lastLine(r.err || r.out)}`);
  }
  if (sub === "log") {
    try { return say(fs.readFileSync(LOG, "utf8").trimEnd().split("\n").slice(-25).join("\n")); }
    catch { return say("No update log yet."); }
  }
  if (sub !== "review" && sub !== "now") return say(`Unknown subcommand "${sub}". /update, /update now, status, check, rollback, log.`);

  // an update already running: follow it instead; the naming pass after one gives way to an update
  if (st.run?.pid && alive(st.run.pid) && /^update/.test(st.run.label ?? "update")) {
    const flow = newFlow(ctx, { phase: "updating", from: st.installed?.version, to: st.run.label?.split(" ")[1] ?? st.latest?.version });
    openNote(flow, `Updating to ${flow.to}\nin the background`);
    follow(flow, st.run.pid, st.run.at);
    onDone(undefined, { display: "skip" });
    return null;
  }

  const flow = newFlow(ctx, { phase: "checking", from: st.installed?.version });
  openNote(flow, `Checked for updates${flow.from ? ` from ${flow.from}` : ""}`);
  if (sub === "now") {
    if (await check(flow)) startUpdate(flow);
    onDone(undefined, { display: "skip" });
    return null;
  }
  return jsx(UpdatePanel, { flow, onDone });
};

export default { call };
