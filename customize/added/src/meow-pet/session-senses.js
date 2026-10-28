// What patch 68 calls from inside the session to tell the cat what is going on (meow-pet/senses.js
// is the hub). Each call is one line in upstream's code; the shapes are read here, so the patch
// only passes upstream's own values through:
//   useCatSessionSense  ProgramStatusReporter: status (busy / idle / waiting), what it waits on,
//                       and each turn's end ("completed", "stopped" or a failure record)
//   useCatTypingSense   PromptInput: the draft's length and the cursor's column, gone 2 s after
//                       the last change (the text itself never leaves this function)
//   wrapSubmit          PromptInput's submit handler (the text is checked for the cat's name, then dropped)
//   catToolSense        executeToolUse: a tool's start and end, main session only

import { useEffect, useRef } from "../vendor/react/react.js";
import { emit, wrapSubmit } from "./senses.js";

export { wrapSubmit };

const TYPING_MS = 2000;
const STATUS = { busy: "working", idle: "idle", waiting: "waiting" };

export const catStatus = (status) => STATUS[status] ?? "idle";

export function turnOutcome(end) {
  if (end === "completed") return "ok";
  if (end === "stopped") return "interrupted";
  if (end && typeof end === "object") return "error";
  return null;
}

export function useCatSessionSense(status, blockedOn, lastTurnEnd) {
  useEffect(() => {
    emit({ type: "status", status: catStatus(status), blockedOn: blockedOn ?? null });
  }, [status, blockedOn]);
  // a turn that ended before this session drew (a resumed transcript) is not news
  const seen = useRef(lastTurnEnd);
  useEffect(() => {
    if (seen.current === lastTurnEnd) return;
    seen.current = lastTurnEnd;
    const outcome = turnOutcome(lastTurnEnd);
    if (outcome) emit({ type: "turn", outcome });
  }, [lastTurnEnd]);
}

// The cursor's column within its line.
export function typingColumn(value, cursor) {
  const at = Math.min(Math.max(Number(cursor) || 0, 0), value.length);
  return at - (value.lastIndexOf("\n", at - 1) + 1);
}

export function useCatTypingSense(value, cursor) {
  useEffect(() => {
    if (typeof value !== "string" || value.length === 0) {
      emit({ type: "typing", length: null });
      return undefined;
    }
    emit({ type: "typing", length: value.length, cursor: typingColumn(value, cursor ?? value.length) });
    const h = setTimeout(() => emit({ type: "typing", length: null }), TYPING_MS);
    h.unref?.();
    return () => clearTimeout(h);
  }, [value, cursor]);
}

// tool: the Tool object (its name); context: the tool use context, whose agentContext says whether
// the call is the main session's
export function catToolSense(context, tool, phase, ok) {
  try {
    if (context?.agentContext?.agentType !== "main" || typeof tool?.name !== "string") return;
    emit(phase === "end" ? { type: "tool", phase, name: tool.name, ok: ok !== false } : { type: "tool", phase: "start", name: tool.name });
  } catch {}
}
