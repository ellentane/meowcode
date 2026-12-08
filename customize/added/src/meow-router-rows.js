// The effort router's display-only transcript rows (spec section 3, Display), for the query loop:
// each change of level the router applies becomes one dim system row (subtype meow_router),
// `router \u2192 medium \u00b7 reading test output`, which the loop yields and never adds to a step's
// results, so it never reaches the model. meow-router-ui.js draws the rows; this module has no React
// or ink, so the query loop, which headless and SDK runs load too, doesn't pull in the renderer.
// Non-ASCII text is written with \u escapes, as the patched modules need.
import { randomUUID } from "node:crypto";
import { takeProviderNotices } from "./meow-cache-monitor.js";
import { takeRouterChanges } from "./meow-router-session.js";

const ARROW = "\u2192";
const DOT = "\u00b7";

const oneLine = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");

// The display-only row for a change of level: `router \u2192 medium \u00b7 reading test output`.
// A change with no reason (the router re-synced to the level a request ran at) reads
// `router \u2192 medium`.
export function routerChangeRow(level, kind, reason) {
  const detail = oneLine(reason) || oneLine(kind);
  return {
    type: "system",
    subtype: "meow_router",
    level: "notice",
    isMeta: false,
    content: `router ${ARROW} ${level}${detail ? ` ${DOT} ${detail}` : ""}`,
    timestamp: new Date().toISOString(),
    uuid: randomUUID(),
  };
}

// The rows for the changes the router applied since the last call (none unless the mode is on and
// routerRows is on), then the provider notices queued since then (the GPT cache monitor's
// warning, meow-cache-monitor.js; auto mode's yolo notice, meow-auto-yolo.js), for the query loop to
// yield. Never throws.
export function takeRouterRows() {
  let rows;
  try {
    rows = takeRouterChanges().map((c) => routerChangeRow(c.level, c.kind, c.reason));
  } catch {
    rows = [];
  }
  try {
    return [...rows, ...takeProviderNotices()];
  } catch {
    return rows;
  }
}
