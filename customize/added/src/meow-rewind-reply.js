// Explicit conversation-only rewind. Native SessionController owns persistence,
// reset/cancellation bookkeeping, and branch history; this module never edits files.
export function parseRewindArgument(input) {
  const value = String(input ?? "").trim().toLowerCase();
  if (!value) return "picker";
  return value === "last" || value === "reply" ? "reply" : "invalid";
}

const queuedHuman = message => {
  const a = message?.type === "attachment" ? message.attachment : null;
  return a?.type === "queued_command" && a.commandMode !== "task-notification" &&
    a.isMeta !== true && (a.origin === undefined || a.origin?.kind === "human");
};
const boundary = message => message?.isCompactSummary === true ||
  (message?.type === "system" && message.subtype === "compact_boundary");
const assistant = message => message?.type === "assistant" && !message.isMeta && message.isVirtual !== true;
const visible = message => assistant(message) && Array.isArray(message.message?.content) &&
  message.message.content.some(block => block?.type === "tool_use" ||
    (block?.type === "text" && typeof block.text === "string" && block.text.trim()));
const responseKey = message => message.message?.id ?? message.requestId ?? null;
const contentText = message => typeof message?.message?.content === "string" ? message.message.content :
  (message?.message?.content ?? []).filter(block => block?.type === "text").map(block => block.text).join("\n");
const commandEcho = (messages, index) => {
  const row = messages[index];
  if (row?.type !== "user" || !/^\s*<command-name>\//.test(contentText(row))) return false;
  const next = messages[index + 1];
  return (next?.type === "system" && next.subtype === "local_command") ||
    (next?.type === "user" && (next.localCommandOutput !== undefined || /^\s*<local-command-std(?:out|err)>/.test(contentText(next))));
};

export function findLatestReplyStart(messages, isHumanMessage) {
  if (!Array.isArray(messages)) return null;
  let end = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if ((isHumanMessage(row) && !commandEcho(messages, i)) || queuedHuman(row) || boundary(row)) return null;
    if (visible(row)) { end = i; break; }
  }
  if (end < 0) return null;
  let start = end;
  const key = responseKey(messages[end]);
  if (key !== null) {
    for (let i = end - 1; i >= 0; i--) {
      const row = messages[i];
      if ((isHumanMessage(row) && !commandEcho(messages, i)) || queuedHuman(row) || boundary(row)) break;
      if (assistant(row)) {
        if (responseKey(row) !== key) break;
        start = i;
      }
    }
  }
  return messages[start];
}

export async function rewindLatestReply(controller, turn, isHumanMessage, persistLeaf, filterPersisted) {
  if (controller.conversationOrigin !== "local") return "Conversation rewind is not available in this session.";
  const snapshot = controller.transcript.getSnapshot();
  const target = findLatestReplyStart(snapshot, isHumanMessage);
  if (!target) return "No assistant reply to rewind after the latest request.";
  if (typeof persistLeaf !== "function" || typeof filterPersisted !== "function") return "Conversation rewind is not available in this session.";
  const kept = snapshot.slice(0, snapshot.indexOf(target));
  const leaf = filterPersisted(kept).findLast(row => row.uuid && (row.type === "user" || row.type === "assistant"))?.uuid ?? null;
  turn.cancel();
  controller.rewindConversationTo(target, "message_selector");
  // Native insertion skips already-saved rows. Pin the retained head explicitly
  // so exiting before another prompt cannot resurrect the discarded response.
  await persistLeaf(leaf);
  return "Rewound the latest assistant response. Working files were kept.";
}
