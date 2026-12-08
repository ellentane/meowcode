// A provider's signature carrier is not a reply (controller ruling 124). Spec section 7 keeps a
// Google thought signature in an empty thinking block whose `signature` starts `meow1:`; a text
// turn's `on: "end"` carrier comes after its text, and upstream stores one transcript entry per
// block, so the carrier is the turn's last assistant entry. Upstream's readers of "the reply's
// text" take the last assistant entry (the -p and stream-json `result`, the Stop and SubagentStop
// hooks' last message, a forked skill's or command's result, a workflow agent's text, the turn and
// agent-turn `answer`) and read nothing from it. Patch 88 has each of them pass over an entry
// that holds only carriers to the entry of the same response it follows, the one that has the
// text. A response that is only carriers (GPT's empty reasoning item, when GPT stops at
// max_output_tokens while reasoning, meow-openai-wire.js) has no such entry: the reader keeps
// upstream's answer and never reaches back into an earlier response or turn (ruling 127, I1).
// A Gemini response of text then a thought is out of scope: the thought entry has thinking, so it
// is not a carrier, and upstream reads it as it reads a native one (ruling 127, m3).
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

// What a reader that took `found` as the last entry `test` takes reads instead: for a carrier
// entry, the last entry before it of its own response (the same `message.id`) that `test` takes
// and that is not a carrier; for anything else, or a carrier with no such entry, `found` itself.
// `test` defaults to upstream's getLastAssistantMessage rule (any assistant entry).
export function lastBesideCarriers(entries, found, test = (entry) => entry.type === "assistant") {
  if (!isProviderCarrierEntry(found)) return found;
  const id = found.message.id;
  if (id === undefined) return found;
  const at = entries.lastIndexOf(found);
  for (let i = (at < 0 ? entries.length : at) - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.message?.id === id && test(entry) && !isProviderCarrierEntry(entry)) return entry;
  }
  return found;
}
