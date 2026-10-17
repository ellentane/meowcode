// Register /update (customize/added/src/commands/update-command.js) in the built-in command
// list and the interactive-commands set right after it. Anchored structurally: the list is the
// first `return [` of the function that pulls in the "fleetFork" command group (a literal
// upstream keeps), and the set is the first `new Set([` after that function. Binding names
// around it come from naming and do change between releases (addDirJsxCommandAlias did).
import { functionContaining, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

const NEEDLE = 'getCommandsForGroup("fleetFork")';
// the lazy import is relative to wherever upstream keeps the command registry
// local-jsx: plain /update opens the release review dialog; its subcommands answer in text
const DEF = (file) => `var updateCommand = {
  type: "local-jsx",
  name: "update",
  description: "See what's new in Meowcode and update",
  argumentHint: "[now|status|check|rollback|log]",
  requires: { ink: true },
  load: () => import("${specifier(file, "commands/update-command.js")}")
};
`;

function locate(text, fn) {
  const list = text.indexOf("return [", fn.bodyStart);
  if (list < 0 || list > fn.bodyEnd) throw new AnchorMissing("command list (return [...]) not found");
  const set = text.indexOf("new Set([", fn.end);
  if (set < 0 || set - fn.end > 400) throw new AnchorMissing("interactive commands set not found after the command list");
  return { list: list + "return [".length, set: set + "new Set([".length };
}

export default {
  id: "update-command",
  description: "/update is registered in the built-in command set",
  async apply(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    let text = tree.read(fn.file);
    if (text.includes("var updateCommand = {")) return;
    const at = locate(text, fn);
    // later offsets first, then the definition before the function (shifts everything after it)
    text = text.slice(0, at.set) + "updateCommand, " + text.slice(at.set);
    text = text.slice(0, at.list) + "updateCommand, " + text.slice(at.list);
    const fnStart = text.lastIndexOf("\n", fn.start) + 1; // the line the function starts on
    tree.write(fn.file, text.slice(0, fnStart) + DEF(fn.file) + text.slice(fnStart));
  },
  async assert(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    const text = tree.read(fn.file);
    if (!text.includes(DEF(fn.file))) throw new AnchorMissing("updateCommand definition missing (or importing the command from the wrong path)");
    const at = locate(text, fn);
    if (!text.startsWith("updateCommand, ", at.list)) throw new AnchorMissing("updateCommand not in the command list");
    if (!text.startsWith("updateCommand, ", at.set)) throw new AnchorMissing("updateCommand not in the interactive commands set");
  },
};
