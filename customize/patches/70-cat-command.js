// /cat (customize/added/src/commands/cat-command.js): pet, play with, name and call the living cat.
// Registered the way patch 67 registers /subagents, in the built-in command list and the
// interactive-commands set, right after /subagents. Hidden from the menu while the cat is off in
// /config; it still answers when typed.
import { functionContaining, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const NEEDLE = 'getCommandsForGroup("fleetFork")';
// patches 40, 74 and 67: /update, /route (once patch 74, applied later, has added it),
// /subagents
const AFTER_RE = /^updateCommand, (?:routeCommand, )?subagentsCommand, /;
const DEF = (file) => `var catCommand = {
  type: "local",
  name: "cat",
  description: "The cat: how it is, or pet, play, treat, name, nap, wake, come, off, on",
  argumentHint: "[pet|play|treat|name <name>|nap|wake|come|off|on]",
  get isHidden() {
    return readCatSetting() === "off";
  },
  load: () => import("${specifier(file, "commands/cat-command.js")}")
};
`;
const importOf = (file) => `import { readCatSetting } from "${specifier(file, "meow-pet/settings.js")}";`;

function locate(text, fn) {
  const list = text.indexOf("return [", fn.bodyStart);
  if (list < 0 || list > fn.bodyEnd) throw new AnchorMissing("command list (return [...]) not found");
  const set = text.indexOf("new Set([", fn.end);
  if (set < 0 || set - fn.end > 400) throw new AnchorMissing("interactive commands set not found after the command list");
  const l = list + "return [".length;
  const s = set + "new Set([".length;
  return { l, s, inList: AFTER_RE.exec(text.slice(l, l + 200)), inSet: AFTER_RE.exec(text.slice(s, s + 200)) };
}

export default {
  id: "cat-command",
  description: "/cat: the living cat's status, petting, play, treats, naming and calling it over",
  async apply(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    let text = tree.read(fn.file);
    if (!text.includes("var catCommand = {")) {
      const { l, s, inList, inSet } = locate(text, fn);
      if (!inList || !inSet) throw new AnchorMissing("/update and /subagents (patches 40, 67) do not open the command list and the interactive set");
      const set = s + inSet[0].length, list = l + inList[0].length;
      text = text.slice(0, set) + "catCommand, " + text.slice(set);
      text = text.slice(0, list) + "catCommand, " + text.slice(list);
      const fnStart = text.lastIndexOf("\n", fn.start) + 1;
      tree.write(fn.file, text.slice(0, fnStart) + DEF(fn.file) + text.slice(fnStart));
    }
    ensureImport(tree, fn.file, importOf(fn.file));
  },
  async assert(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    const text = tree.read(fn.file);
    if (!text.includes(DEF(fn.file))) throw new AnchorMissing("catCommand definition missing (or importing the command from the wrong path)");
    if (!text.includes(importOf(fn.file))) throw new AnchorMissing(`${fn.file}: missing ${importOf(fn.file)}`);
    const { l, s, inList, inSet } = locate(text, fn);
    if (!inList || !text.startsWith("catCommand, ", l + inList[0].length)) throw new AnchorMissing("catCommand not in the command list after /subagents");
    if (!inSet || !text.startsWith("catCommand, ", s + inSet[0].length)) throw new AnchorMissing("catCommand not in the interactive commands set after /subagents");
  },
};
