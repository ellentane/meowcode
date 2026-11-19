// /update's chat messages: the mascot beside what the update is doing.
//
// A message is a system row of subtype "meow_update" (display-only: system rows never reach the
// model), drawn by MeowUpdateNote (patch 46-update-note routes the subtype here). Its
// `meowUpdate.flow` names an update flow of this process; while that flow runs, the message
// follows it live (checking, reviewing, updating with each stage, done) and the cat works along.
// A message from another process (a resumed session) shows the text it was saved with.
//
// Animation runs on the renderer's frame clock (useAnimationFrame), which only ticks while the
// row is on screen, and stops once the flow has settled.
import { randomUUID } from "node:crypto";
import { jsx, jsxs } from "./vendor/react/jsx-runtime.js";
import { Box2 as Box, Ansi as Text, useAnimationFrame } from "./vendor/ink/screen-renderer.js";
import { useRef, useSyncExternalStore } from "./vendor/react/react.js";
import { MeowMascot } from "./meow-mascot.js";

// ---- flows ------------------------------------------------------------------------------
// id -> { phase, from, to, run?, error?, result?, notes?, startedAt }
//   phase: checking | review | updating | done | failed | skipped | later | uptodate | error
const flows = new Map();
const listeners = new Set();
const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

export const getFlow = (id) => flows.get(id) ?? null;
export function setFlow(id, patch) {
  flows.set(id, { ...flows.get(id), ...patch });
  for (const fn of [...listeners]) fn();
}
export function newFlowId() { return randomUUID().slice(0, 8); }
export function useFlow(id) {
  return useSyncExternalStore(subscribe, () => (id ? flows.get(id) ?? null : null));
}

// ---- the message --------------------------------------------------------------------------
// kind: "start" (follows the flow from /update to installed) or "done" / "failed" (the outcome).
// Only outcomes are saved with the conversation: the start message is this process's live view
// (a resumed session would show it frozen at whatever it said first). `build`: the build a "done"
// message installed, so a session resumed on it can say so.
export function updateNote({ flow, kind, from, to, build }, content) {
  return {
    type: "system", subtype: "meow_update", level: "notice", content, isMeta: false,
    ...(kind === "start" && { persist: false }),
    meowUpdate: { flow, kind, from, to, ...(build && { build }) }, timestamp: new Date().toISOString(), uuid: randomUUID(),
  };
}

// this binary's build (defined at build time; absent when run from source)
const RUNNING = typeof MEOWCODE_BUILD_ID === "string" ? MEOWCODE_BUILD_ID : null;

export const STAGE_LABEL = {
  fetch: "getting the release",
  names: "carrying names over",
  customize: "making it Meowcode",
  repair: "fixing its patches",
  build: "building",
  verify: "checking the build",
  install: "installing",
};

export const elapsedSince = (iso) => {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

// What a message says. `flow` is the live flow (null once it isn't in this process).
export function noteView(info, flow, content = "") {
  const [savedTitle = "", ...savedRest] = String(content).split("\n");
  const saved = { title: savedTitle, detail: savedRest.join(" "), activity: "rest" };
  const { kind } = info;
  const to = flow?.to ?? info.to, from = flow?.from ?? info.from;
  if (kind === "done") {
    // resumed on the build it installed (after /restart): no need to restart again
    if (info.build && info.build === RUNNING) return { title: saved.title, detail: "and this session is running it", tone: "done", activity: "rest", pose: "arms-up" };
    return { ...saved, tone: "done", activity: flow ? "celebrate" : "rest", pose: "arms-up" };
  }
  if (kind === "failed") return { ...saved, tone: "error" };
  if (!flow) return saved;
  switch (flow.phase) {
    case "checking":
      return { title: `Checking what's new since ${from}`, detail: to ? `reading the release notes for ${to}` : "asking for the newest release", activity: "busy" };
    case "review": {
      const n = flow.count ?? 0;
      if (!n) return { title: `${to} is out`, detail: "its release notes aren't published yet; update or skip", activity: "rest" };
      return { title: `${n} change${n === 1 ? "" : "s"} between ${from} and ${to}`, detail: "have a look, then update or skip", activity: "rest" };
    }
    case "updating": {
      const r = flow.run ?? {};
      const step = r.step ?? 1, of = r.of ?? 6;
      return {
        title: `Updating to ${to}`, activity: "busy",
        detail: `${step}/${of} ${STAGE_LABEL[r.stage] ?? r.stage ?? "starting"} · ${elapsedSince(flow.startedAt)}`,
        bar: { done: step - 1, of },
      };
    }
    case "done": return { title: `Updated to ${to}${flow.took ? ` in ${flow.took}` : ""}`, detail: flow.result ? `build ${flow.result}` : "", activity: "rest" };
    case "failed": return { title: `The update to ${to} stopped${flow.took ? ` after ${flow.took}` : ""}`, detail: flow.where ? `at ${flow.where}` : flow.error ?? "", tone: "error", activity: "rest" };
    case "skipped": return { title: `Skipped ${to}`, detail: "/update still offers it; the statusline leaves it out until a newer release", activity: "rest" };
    case "later": return { title: `${to} can wait`, detail: "/update when you're ready", activity: "rest" };
    case "uptodate": return { title: `Meowcode is up to date`, detail: `${from} is the newest release`, activity: "rest" };
    case "error": return { title: "Couldn't check for updates", detail: flow.error ?? "", tone: "error", activity: "rest" };
    default: return saved;
  }
}

// ---- animation ----------------------------------------------------------------------------
// busy: a shimmer sweep every 2.4s and a look around (reading the notes, watching the build)
// celebrate: paws up and down a few times, one sweep, then rest
const CELEBRATE_MS = 3200;
function frameFor(activity, t) {
  if (activity === "busy") {
    const sweep = (t % 2400) / 1100;
    const c = t % 4800;
    const eyes = c >= 4560 && c < 4720 ? "closed" : c >= 1200 && c < 1900 ? "left" : c >= 3000 && c < 3700 ? "right" : "open";
    return { pose: { eyes, arms: "down", feet: "both" }, shimmer: sweep < 1 ? sweep : null };
  }
  if (activity === "celebrate" && t < CELEBRATE_MS) {
    const up = Math.floor(t / 400) % 2 === 0;
    return { pose: { eyes: up ? "closed" : "open", arms: up ? "up" : "down", feet: "both" }, shimmer: t < 1100 ? t / 1100 : null };
  }
  return null;
}

// a stage per segment: finished ones lit, the running one half-lit
function Bar({ done, of }) {
  return jsx(Text, {
    children: Array.from({ length: of }, (_, i) =>
      jsx(Text, { color: i <= done ? "meow_body" : "subtle", dimColor: i === done, children: i < of - 1 ? "━━━ " : "━━━" }, i)),
  });
}

export function MeowUpdateNote({ message, addMargin }) {
  const info = message.meowUpdate ?? {};
  const flow = useFlow(info.flow);
  const view = noteView(info, flow, message.content);
  // the frame clock only wakes this row up; poses are timed from when it appeared
  const shownAt = useRef(Date.now());
  const t = Date.now() - shownAt.current;
  const animating = view.activity === "busy" || (view.activity === "celebrate" && t < CELEBRATE_MS);
  const [ref] = useAnimationFrame(animating ? 80 : null);
  const frame = animating ? frameFor(view.activity, t) : null;
  const pose = frame?.pose ?? view.pose ?? "default";
  const titleColor = view.tone === "error" ? "error" : view.tone === "done" ? "success" : "meow_body";
  return jsxs(Box, {
    ref,
    flexDirection: "row",
    marginTop: addMargin ? 1 : 0,
    children: [
      jsx(Box, { flexShrink: 0, marginRight: 2, children: jsx(MeowMascot, { pose, shimmer: frame ? frame.shimmer : null }) }),
      jsxs(Box, {
        flexDirection: "column",
        flexGrow: 1,
        flexShrink: 1,
        justifyContent: "center",
        children: [
          jsx(Text, { bold: true, color: titleColor, wrap: "truncate", children: view.title }),
          view.detail ? jsx(Text, { dimColor: true, wrap: "wrap", children: view.detail }) : null,
          view.bar ? jsx(Bar, view.bar) : null,
        ],
      }),
    ],
  });
}

// the system-message renderer's entry (patch 46-update-note)
export function meowUpdateRow(props) {
  return jsx(MeowUpdateNote, { message: props.message, addMargin: props.addMargin });
}
