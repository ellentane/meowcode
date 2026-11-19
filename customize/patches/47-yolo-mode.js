// Yolo mode: upstream's bypass-permissions mode, renamed, with one guard. Nothing asks; shell
// commands that would wreck the machine are refused (customize/added/src/meow-yolo.js decides,
// meow-yolo-gate.js applies it). The edits:
//   - the mode table, the mode-change consent labels and the bypass consent dialog call it yolo
//     (the dialog also says which commands the guard still refuses; upstream's advice stays);
//   - the core permission check asks the gate first wherever bypass mode would allow a call;
//   - upstream's one-time "make auto mode your default?" nudge stays away from a session in yolo
//     (found by its feature flag's name).
// The check is found by its bypass-allow statement (`behavior: "allow"` with a `type: "mode"`
// reason, the one place bypass mode allows; upstream may log a waived safety prompt in an `if`
// just before its return); the names around it are read from the code.
import { functionContaining, ensureImport, fileWith, specifier, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const TABLE_FROM = /(bypassPermissions: \{\s*)title: "Bypass Permissions",(\s*)shortTitle: "Bypass",(\s*)indicator: "bypass permissions",/;
const TABLE_TO = (m, a, b, c) => `${a}title: "Yolo",${b}shortTitle: "Yolo",${c}indicator: "yolo mode",`;
const TABLE_DONE = /bypassPermissions: \{\s*title: "Yolo",\s*shortTitle: "Yolo",\s*indicator: "yolo mode",/;
const LABEL_FROM = 'bypassPermissions: "BYPASS PERMISSIONS (no further prompts)"';
const LABEL_TO = 'bypassPermissions: "yolo (no prompts; only commands that would wreck the machine are stopped)"';

// the consent dialog shown before a session first runs in the mode: [upstream's text, ours]
const DIALOG = [
  ["In Bypass Permissions mode, Meowcode will not ask for your approval before running potentially dangerous commands.",
    "In yolo mode, Meowcode will not ask for your approval before running potentially dangerous commands. Only shell commands that would wreck the machine (deleting your home or system directories, wiping disks, fork bombs) are refused."],
  ["actions taken while running in Bypass Permissions mode.", "actions taken while running in yolo mode."],
  ['title: "WARNING: Meowcode running in Bypass Permissions mode"', 'title: "WARNING: Meowcode running in yolo mode"'],
];
const dialogFile = (tree) => fileWith(tree, DIALOG[2][0], "ui/components/permissions/bypass-permissions-dialog.js");

const ALLOW_RE = /if \((\w+)\) \{\s*(?:if \([^\n]*\) \{\n[^\n]*\n\s*\}\s*)?return \{\s*behavior: "allow",\s*updatedInput: \w+\((\w+), (\w+)\),\s*decisionReason: \{\s*type: "mode",\s*mode: (\w+)\s*\}\s*\};\s*\}/g;
const GATE = (canBypass, mode, tool, input, decision) =>
  ` if (${canBypass} && ${mode} === "bypassPermissions") { const meowYolo = yoloDecision(${tool}, ${input}, ${decision}); if (meowYolo) return meowYolo; } // meowcode: yolo mode`;
const NUDGE_NEEDLE = '"tengu_maple_pier"';
const NUDGE_LINE = '\n  if (arguments[0]?.mode === "bypassPermissions") return null; // meowcode: yolo is a choice, not a default to fix\n';

const importOf = (file) => `import { yoloDecision } from "${specifier(file, "meow-yolo-gate.js")}";`;

const tableFile = (tree) => fileWith(tree, "shortTitle: \"Bypass\"", "utils/command-search-index.js");
const labelFile = (tree) => fileWith(tree, LABEL_FROM, "ui/components/permissions/permission-consent-rows.js");
// the module with the one bypass-allow statement
function checkFile(tree) {
  const hits = tree.grepFiles('type: "mode"').filter((f) => [...tree.read(f).matchAll(ALLOW_RE)].length);
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} modules hold a bypass-allow statement${hits.length ? `: ${hits.join(", ")}` : ""}`);
  return hits[0];
}

// the bypass-allow block, and the statement before it that decides whether bypass applies:
// `let <canBypass> = <fn>(<tool>, ...);`, upstream may guard the call (`<done> && <fn>(...)`)
function gateSite(text) {
  const all = [...text.matchAll(ALLOW_RE)];
  if (all.length !== 1) throw new AnchorMissing(`${all.length} bypass-allow statements`);
  const [, canBypass, decision, input, mode] = all[0];
  const decl = [...text.slice(0, all[0].index).matchAll(new RegExp(`let ${escapeRe(canBypass)} = (?:\\w+ && )?\\w+\\((\\w+), [^;\\n]*\\);`, "g"))].at(-1);
  if (!decl) throw new AnchorMissing(`the statement that sets ${canBypass}`);
  return { at: decl.index + decl[0].length, line: GATE(canBypass, mode, decl[1], input, decision) };
}

export default {
  id: "yolo-mode",
  description: "bypass mode is yolo mode: nothing asks, commands that wreck the machine are refused",
  async apply(tree) {
    // the label files are found by upstream's text, so look them up before rewriting it
    if (!tree.grepFiles('indicator: "yolo mode"').length) {
      const file = tableFile(tree);
      const text = tree.read(file);
      if (!TABLE_FROM.test(text)) throw new AnchorMissing(`${file}: the bypassPermissions entry of the mode table`);
      tree.write(file, text.replace(TABLE_FROM, TABLE_TO));
    }
    if (!tree.grepFiles(LABEL_TO).length) {
      const file = labelFile(tree);
      tree.write(file, tree.read(file).replace(LABEL_FROM, LABEL_TO));
    }
    if (!tree.grepFiles(DIALOG[2][1]).length) {
      const file = dialogFile(tree);
      let text = tree.read(file);
      for (const [from, to] of DIALOG) {
        if (!text.includes(from)) throw new AnchorMissing(`${file}: the bypass consent dialog's text (${from.slice(0, 50)}...)`);
        text = text.replace(from, to);
      }
      tree.write(file, text);
    }
    const file = checkFile(tree);
    let text = tree.read(file);
    if (!text.includes("// meowcode: yolo mode")) {
      const site = gateSite(text);
      tree.write(file, text.slice(0, site.at) + site.line + text.slice(site.at));
    }
    ensureImport(tree, file, importOf(file));
    const fn = await functionContaining(tree, NUDGE_NEEDLE);
    const nudge = tree.read(fn.file);
    if (nudge.slice(fn.bodyStart, fn.bodyStart + NUDGE_LINE.length) !== NUDGE_LINE) tree.write(fn.file, nudge.slice(0, fn.bodyStart) + NUDGE_LINE + nudge.slice(fn.bodyStart));
  },
  async assert(tree) {
    const fn = await functionContaining(tree, NUDGE_NEEDLE);
    if (tree.read(fn.file).slice(fn.bodyStart, fn.bodyStart + NUDGE_LINE.length) !== NUDGE_LINE) throw new AnchorMissing(`${fn.file}:${fn.name}: auto-mode nudge not kept from yolo sessions`);
    if (!tree.grepFiles("indicator: \"yolo mode\"").some((f) => TABLE_DONE.test(tree.read(f)))) throw new AnchorMissing("the mode table doesn't call bypassPermissions yolo");
    if (!tree.grepFiles(LABEL_TO).length) throw new AnchorMissing("the mode consent labels don't call bypassPermissions yolo");
    const dialog = tree.grepFiles(DIALOG[2][1]);
    if (dialog.length !== 1 || DIALOG.some(([, to]) => !tree.read(dialog[0]).includes(to))) throw new AnchorMissing("the bypass consent dialog doesn't call the mode yolo");
    const file = checkFile(tree);
    const text = tree.read(file);
    const site = gateSite(text.replace(/ if \(\w+ && \w+ === "bypassPermissions"\) \{ const meowYolo = [^\n]*/, ""));
    if (!text.includes(site.line)) throw new AnchorMissing(`${file}: yolo gate not right after the bypass decision`);
    if (!text.includes(importOf(file))) throw new AnchorMissing(`${file}: meow-yolo-gate import missing`);
  },
};
