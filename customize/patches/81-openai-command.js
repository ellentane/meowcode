// /openai (customize/added/src/commands/openai-command.js): sign in with ChatGPT for GPT models,
// see where that stands, sign out, list the plan's models. Registered the way patch 70 registers
// /cat, in the built-in command list and the interactive-commands set, right after /cat. Its
// sign-in panel is a local-jsx screen like /update's; the text subcommands answer through onDone.
import { functionContaining, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

const NEEDLE = 'getCommandsForGroup("fleetFork")';
// patches 40, 74, 67 and 70: /update, /route (once patch 74, applied earlier, has added it),
// /subagents, /cat
const AFTER_RE = /^updateCommand, (?:routeCommand, )?subagentsCommand, catCommand, /;
const DEF = (file) => `var openaiCommand = {
  type: "local-jsx",
  name: "openai",
  description: "Sign in with ChatGPT for GPT models: login, status, logout, models",
  argumentHint: "[login [--new]|status|logout|models]",
  requires: { ink: true },
  load: () => import("${specifier(file, "commands/openai-command.js")}")
};
`;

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
  id: "openai-command",
  description: "/openai: sign in with ChatGPT, its status, sign out and the plan's model list",
  async apply(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    let text = tree.read(fn.file);
    if (!text.includes("var openaiCommand = {")) {
      const { l, s, inList, inSet } = locate(text, fn);
      if (!inList || !inSet) throw new AnchorMissing("/update, /subagents and /cat (patches 40, 67, 70) do not open the command list and the interactive set");
      const set = s + inSet[0].length, list = l + inList[0].length;
      text = text.slice(0, set) + "openaiCommand, " + text.slice(set);
      text = text.slice(0, list) + "openaiCommand, " + text.slice(list);
      // The definition goes in front of /cat's, not in front of the function: patches applied
      // after this one (74 adds /route there) then land behind it, as they do when this patch is
      // not in the tree yet, so a patch's round trip rebuilds the same text.
      const catAt = text.indexOf("\nvar catCommand = {");
      if (catAt < 0) throw new AnchorMissing("catCommand's definition (patch 70) not found");
      tree.write(fn.file, text.slice(0, catAt + 1) + DEF(fn.file) + text.slice(catAt + 1));
    }
  },
  async assert(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    const text = tree.read(fn.file);
    if (!text.includes(DEF(fn.file))) throw new AnchorMissing("openaiCommand definition missing (or importing the command from the wrong path)");
    const defs = text.split("var openaiCommand = {").length - 1;
    if (defs !== 1) throw new AnchorMissing(`openaiCommand is defined ${defs} times, not once`);
    const { l, s, inList, inSet } = locate(text, fn);
    if (!inList || !text.startsWith("openaiCommand, ", l + inList[0].length)) throw new AnchorMissing("openaiCommand not in the command list after /cat");
    if (!inSet || !text.startsWith("openaiCommand, ", s + inSet[0].length)) throw new AnchorMissing("openaiCommand not in the interactive commands set after /cat");
  },
};
