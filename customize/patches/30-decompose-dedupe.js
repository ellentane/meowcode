// Slash-command suggestion ids double as React keys; a skill and a legacy
// commands/ file of the same name share an id and leave stale rows in the menu
// (the duplicating /decompose bug). Dedupe suggestions by id, preferring the
// skill. Anchored by getCommandId (where the ids come from) and the call site.
import { insertAfterFunction, fileWith, AnchorMissing } from "../../tools/fork/lib/patch.js";

// found by content, last release's path first
const target = (tree) => fileWith(tree, "function getCommandId(", "ui/screens/main-session.js");
const CALL_FROM = "commands = dedupeBundledSkills(commands);";
const CALL_TO = "commands = dedupeCommandsById(dedupeBundledSkills(commands));";
const DEDUPE_FN = `var commandIdDedupeCache = new WeakMap();
// Suggestion ids double as React keys, so two commands with the same id (a
// skill and a legacy commands/ file of the same name and source) leave stale
// rows behind in the menu. Keep one per id, preferring the skill; memoized on
// the input array so the command search index is not rebuilt per keystroke.
function dedupeCommandsById(commands) {
  let cached = commandIdDedupeCache.get(commands);
  if (cached) {
    return cached;
  }
  let commandsById = new Map();
  let hasDuplicates = false;
  for (let command of commands) {
    let commandId = getCommandId(command);
    let existing = commandsById.get(commandId);
    if (!existing) {
      commandsById.set(commandId, command);
      continue;
    }
    hasDuplicates = true;
    if (existing.loadedFrom === "commands_DEPRECATED" && command.loadedFrom !== "commands_DEPRECATED") {
      commandsById.set(commandId, command);
    }
  }
  let dedupedCommands = hasDuplicates ? [...commandsById.values()] : commands;
  commandIdDedupeCache.set(commands, dedupedCommands);
  return dedupedCommands;
}
`;

export default {
  id: "decompose-dedupe",
  description: "dedupe slash suggestions by id (fixes duplicating /decompose)",
  apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(CALL_TO)) {                       // idempotent: skip if already wrapped
      if (!text.includes(CALL_FROM)) throw new AnchorMissing(`${file}: call site ${JSON.stringify(CALL_FROM)} not found`);
      text = text.replace(CALL_FROM, CALL_TO);
      tree.write(file, text);
    }
    if (!tree.read(file).includes("function dedupeCommandsById("))
      insertAfterFunction(tree, file, "getCommandId", DEDUPE_FN);
  },
  assert(tree) {
    const t = tree.read(target(tree));
    if (!t.includes("function dedupeCommandsById(")) throw new AnchorMissing("dedupe function missing");
    if (!t.includes(CALL_TO)) throw new AnchorMissing("dedupe call site missing");
  },
};
