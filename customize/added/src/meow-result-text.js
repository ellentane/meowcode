// A provider's signature carrier is not a reply (controller ruling 124). Spec section 7 keeps a
// Google thought signature in an empty thinking block whose `signature` starts `meow1:`; a text
// turn's `on: "end"` carrier comes after its text, and upstream stores one transcript entry per
// block, so the carrier is the turn's last assistant entry. Upstream's readers of "the reply's
// text" take the last assistant entry (the -p and stream-json `result`, the Stop and SubagentStop
// hooks' last message, a forked skill's or command's result, a workflow agent's text, the turn and
// agent-turn `answer`) and read nothing from it. Patch 88 has each of them pass over an entry
// that holds only carriers, as if it were not there.
// A native entry never carries a `meow1:` signature, so for a native session nothing changes.
// ASCII only.

export const CARRIER_PREFIX = "meow1:";

// A thinking block with no thinking whose signature is one of ours.
export const isCarrierBlock = (block) =>
  block?.type === "thinking" && block.thinking === "" && typeof block.signature === "string" && block.signature.startsWith(CARRIER_PREFIX);

// An assistant entry whose content is only carriers (at least one).
export function isProviderCarrierEntry(entry) {
  const content = entry?.message?.content;
  return entry?.type === "assistant" && Array.isArray(content) && content.length > 0 && content.every(isCarrierBlock);
}

// The last entry of `entries` that `test` takes, passing over carrier entries; `test` defaults to
// upstream's getLastAssistantMessage rule (any assistant entry).
export function lastBesideCarriers(entries, test = (entry) => entry.type === "assistant") {
  return entries.findLast((entry) => test(entry) && !isProviderCarrierEntry(entry));
}
