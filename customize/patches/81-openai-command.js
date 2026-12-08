// /openai (customize/added/src/commands/openai-command.js): sign in with ChatGPT for GPT models,
// see where that stands, sign out, list the plan's models. Registered the way patch 70 registers
// /cat, in the built-in command list and the interactive-commands set, right after /cat. Its
// sign-in panel is a local-jsx screen like /update's; the text subcommands answer through onDone.
// /gemini (commands/gemini-command.js) goes in right after /openai, the same way: link agy's Google
// login, its status, unlink, the account's models, behind a one-line waiting panel.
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

const GEMINI_DEF = (file) => `var geminiCommand = {
  type: "local-jsx",
  name: "gemini",
  description: "Gemini on your Antigravity plan: link agy's login, status, unlink, models",
  argumentHint: "[login|status|logout|models]",
  requires: { ink: true },
  load: () => import("${specifier(file, "commands/gemini-command.js")}")
};
`;
// the names this patch puts after /cat, in order
const NAMES = ["openaiCommand, ", "geminiCommand, "];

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
    const hasOpenai = text.includes("var openaiCommand = {"), hasGemini = text.includes("var geminiCommand = {");
    if (!hasOpenai || !hasGemini) {
      const { l, s, inList, inSet } = locate(text, fn);
      if (!inList || !inSet) throw new AnchorMissing("/update, /subagents and /cat (patches 40, 67, 70) do not open the command list and the interactive set");
      // The names go in after /cat, openai then gemini; one already there stays where it is. The set
      // (later in the file) is edited before the list, so the list's offset still holds.
      const place = (at, prefix) => {
        let p = at + prefix.length, out = "";
        for (const name of NAMES) {
          if (text.startsWith(name, p)) p += name.length;
          else { out += name; }
        }
        return { p, out };
      };
      const inSetAt = place(s, inSet[0]), inListAt = place(l, inList[0]);
      text = text.slice(0, inSetAt.p) + inSetAt.out + text.slice(inSetAt.p);
      text = text.slice(0, inListAt.p) + inListAt.out + text.slice(inListAt.p);
      // The definitions go in front of /cat's, not in front of the function: patches applied
      // after this one (74 adds /route there) then land behind them, as they do when this patch is
      // not in the tree yet, so a patch's round trip rebuilds the same text.
      const catAt = text.indexOf("\nvar catCommand = {");
      if (catAt < 0) throw new AnchorMissing("catCommand's definition (patch 70) not found");
      text = text.slice(0, catAt + 1) + (hasOpenai ? "" : DEF(fn.file)) + (hasGemini ? "" : GEMINI_DEF(fn.file)) + text.slice(catAt + 1);
      tree.write(fn.file, text);
    }
  },
  async assert(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    const text = tree.read(fn.file);
    if (!text.includes(DEF(fn.file))) throw new AnchorMissing("openaiCommand definition missing (or importing the command from the wrong path)");
    if (!text.includes(GEMINI_DEF(fn.file))) throw new AnchorMissing("geminiCommand definition missing (or importing the command from the wrong path)");
    for (const name of ["openaiCommand", "geminiCommand"]) {
      const defs = text.split(`var ${name} = {`).length - 1;
      if (defs !== 1) throw new AnchorMissing(`${name} is defined ${defs} times, not once`);
    }
    const { l, s, inList, inSet } = locate(text, fn);
    if (!inList || !text.startsWith(NAMES.join(""), l + inList[0].length)) throw new AnchorMissing("openaiCommand, geminiCommand not in the command list after /cat");
    if (!inSet || !text.startsWith(NAMES.join(""), s + inSet[0].length)) throw new AnchorMissing("openaiCommand, geminiCommand not in the interactive commands set after /cat");
  },
};
