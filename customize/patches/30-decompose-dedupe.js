// Slash-command suggestion ids double as React keys; a skill and a legacy
// commands/ file of the same name share an id and leave stale rows in the menu
// (the duplicating /decompose bug). Upstream now keeps the first command per
// type and name in the suggestions (`let <commands> = <list>.filter(<c> => {...
// return <seen>.add(<c>.name).size > <before>; });`) and the first per id in the
// search index it builds from the same list; before that, the list is deduped by
// id preferring the skill, so both keep it. Anchored by getCommandId (where the
// ids come from) and upstream's dedupe in the suggestions.
import { insertAfterFunction, fileWith, AnchorMissing } from "../../tools/fork/lib/patch.js";

// found by content, last release's path first
const target = (tree) => fileWith(tree, "function getCommandId(", "ui/screens/main-session.js");
// upstream's own dedupe of the suggestions' command list, by type and name
const UNIQ_RE = /^( *)let [\w$]+ = ([\w$]+)\.filter\(([\w$]+) => \{\n(?:\1  .*\n)*?\1  return [\w$]+\.add\(\3\.name\)\.size > [\w$]+;\n\1\}\);\n/m;
const call = (indent, list) => `${indent}${list} = dedupeCommandsById(${list});\n`;

function site(text, file) {
  const all = [...text.matchAll(new RegExp(UNIQ_RE.source, "gm"))];
  if (all.length !== 1) throw new AnchorMissing(`${file}: ${all.length} dedupes of the suggestions by type and name (let commands = list.filter(c => { ... return seen.add(c.name).size > before; });), not one`);
  const [line, indent, list] = all[0];
  return { at: all[0].index, line, text: call(indent, list) };
}

const DEDUPE_FN = `var commandIdDedupeCache = new WeakMap();
// Suggestion ids double as React keys, so two commands with the same id (a
// skill and a legacy commands/ file of the same name) leave stale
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
    if (!text.includes("= dedupeCommandsById(")) {      // idempotent: skip if already deduped
      const s = site(text, file);
      text = text.slice(0, s.at) + s.text + text.slice(s.at);
      tree.write(file, text);
    }
    if (!tree.read(file).includes("function dedupeCommandsById("))
      insertAfterFunction(tree, file, "getCommandId", DEDUPE_FN);
  },
  assert(tree) {
    const file = target(tree), t = tree.read(file);
    if (!t.includes("function dedupeCommandsById(")) throw new AnchorMissing("dedupe function missing");
    const bare = t.replace(/^ *[\w$]+ = dedupeCommandsById\([\w$]+\);\n/m, "");
    const s = site(bare, file);
    if (!t.includes(s.text + s.line)) throw new AnchorMissing("dedupe call site missing");
  },
};
