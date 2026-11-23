// The effort router's display and the turn's baseline (spec section 3, Display): the
// upstream-bound half of what patch 74 calls from the footer, the spinner, the transcript and the
// turn controller. The runtime (meow-router-session.js) holds the state; this module reads it with
// React, draws it with ink, and resolves a turn's level with upstream's effort functions.
//   - the footer: upstream's effort label (`\u25d0 xhigh \u00b7 /effort`) reads
//     `\u25d0 xhigh \u2192 \u25cf medium (router) \u00b7 /effort` while the main session's last
//     request ran at a level the router set;
//   - the spinner: ` with medium effort (router)`;
//   - the transcript: each change of level the router applies becomes one dim, display-only
//     system row, `router \u2192 medium \u00b7 reading test output` (subtype meow_router).
//     System rows never reach the model. Self-routing's old rows (subtype meow_route) draw the
//     same way, so a session resumed from that period still shows them;
//   - the turn: the level a new turn's requests will run at before any routing.
// Nothing here throws into a render or a turn: every entry point is wrapped. Non-ASCII text is
// written with \u escapes, here and in the comments (\u25d0 a half circle, \u2192 an arrow), as
// the patched modules need.
import { randomUUID } from "node:crypto";
import { jsx } from "./vendor/react/jsx-runtime.js";
import { useSyncExternalStore } from "./vendor/react/react.js";
import { Box2 as Box, Ansi as Text } from "./vendor/ink/screen-renderer.js";
import { resolveEffortLevel, normalizeEffortLevel, supportsEffort } from "./agent/models/permission-effort-config.js";
import { routerLevel, subscribeRouterLevel, takeRouterChanges } from "./meow-router-session.js";

const ARROW = "\u2192";
const DOT = "\u00b7";

// ---- the footer and the spinner ------------------------------------------------------------------

// The level the main session's last request ran at when the router set it and it differs from the
// user's, else null; a render reads it on every pass and redraws when it changes.
export const useRouterLevel = () => useSyncExternalStore(subscribeRouterLevel, routerLevel);

// Upstream's effort label (`\u25d0 xhigh \u00b7 /effort`) while the router's level is in force:
// `\u25d0 xhigh \u2192 \u25cf medium (router) \u00b7 /effort`, keeping what upstream shows after
// the level (an ultracode mark, the /effort hint); with the screen reader prefix, `effort: xhigh
// \u2192 effort: medium (router) \u00b7 /effort`. With no router level, the router's level the
// same as the user's, or no label shown, upstream's label is kept.
export function routerLabel(label, baselineLevel, routedLevel, usePrefix, icon) {
  try {
    if (!label || !baselineLevel || !routedLevel || routedLevel === baselineLevel) return label;
    const at = (l) => `${usePrefix ? "effort:" : icon(l)} ${l}`;
    const head = at(baselineLevel);
    const tail = label.startsWith(head) ? label.slice(head.length) : "";
    return `${head} ${ARROW} ${at(routedLevel)} (router)${tail}`;
  } catch {
    return label;
  }
}

// The spinner's ` with medium effort`, for a router level: ` with medium effort (router)`.
export function routerSuffix(suffix, level) {
  return suffix && level ? `${suffix} (router)` : suffix;
}

// ---- the transcript -------------------------------------------------------------------------------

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
// routerRows is on), for the query loop to yield. Never throws.
export function takeRouterRows() {
  try {
    return takeRouterChanges().map((c) => routerChangeRow(c.level, c.kind, c.reason));
  } catch {
    return [];
  }
}

// Draws a meow_router row, and self-routing's old meow_route rows, as one dim line.
export function routerRow({ message, addMargin } = {}) {
  try {
    return jsx(Box, { marginTop: addMargin ? 1 : 0, children: jsx(Text, { dimColor: true, children: String(message?.content ?? "") }) });
  } catch {
    return null;
  }
}

// ---- the turn --------------------------------------------------------------------------------------

// The level a new turn's requests will run at on `model` before any routing, the way the request
// resolves it: upstream's resolveEffortLevel with the turn's effort over the session's (so
// CLAUDE_CODE_EFFORT_LEVEL and an effort carried over from a refusal fallback rank as they do
// there, and the level is fitted to the model), then normalized. The model's ceiling is the
// runtime's to apply: it caps the turn's level by the last request's ceiling on the same model. A
// hook's effort for the turn is only known once its requests run, and the router stands down for
// it there. `fns` stands in for upstream's functions in tests, where the session's config can't be
// read. Undefined where the model takes no effort or nothing resolves.
export function turnLevel({ model, turnEffort, sessionEffort } = {}, fns = {}) {
  const { resolve = resolveEffortLevel, normalize = normalizeEffortLevel, takesEffort = supportsEffort } = fns;
  try {
    if (typeof model !== "string" || !model || !takesEffort(model)) return undefined;
    const resolved = resolve(model, sessionEffort, { turnEffort });
    if (resolved === undefined) return undefined;
    return normalize(resolved);
  } catch {
    return undefined;
  }
}

const textOf = (m) =>
  Array.isArray(m?.message?.content)
    ? m.message.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text)
    : typeof m?.message?.content === "string"
      ? [m.message.content]
      : [];

// The turn's last reply, from the transcript as the turn ends: the text of the last assistant
// response that has any (upstream stores one message per content block, so the blocks of that
// response, by its message id, are joined). An API error is not a reply. With `since`, the uuid of
// the turn's first new message, only the turn's own messages count, from that message on: a turn
// that ends without a reply of its own has none, and an earlier turn's never stands in for it;
// when that message isn't in the transcript (or `since` is null), there is none either. Null when
// there is none.
export function lastReplyText(messages, since) {
  try {
    if (!Array.isArray(messages)) return null;
    if (since !== undefined) {
      const from = typeof since === "string" ? messages.findLastIndex((m) => m?.uuid === since) : -1;
      if (from < 0) return null;
      messages = messages.slice(from);
    }
    const isReply = (m) => m?.type === "assistant" && !m.isApiErrorMessage;
    let at = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isReply(messages[i]) && textOf(messages[i]).length) {
        at = i;
        break;
      }
    }
    if (at < 0) return null;
    const id = messages[at].message?.id;
    const response = id === undefined ? [messages[at]] : messages.filter((m) => isReply(m) && m.message?.id === id);
    return response.flatMap(textOf).join("\n") || null;
  } catch {
    return null;
  }
}
