// /restart is upstream's "restart and keep this session": a new process resumes the conversation.
// Upstream shows it only on its own native install (behind a feature flag) and relaunches the
// running binary's path, which for a fork build is that build itself, so a restart after an update
// would come back on the old build. Two edits, both anchored on literals upstream keeps:
//   - the launcher resolver (the function that reads `pinToCurrentBinary`) returns meowcode-current
//     unless the caller pins the running binary (teammates, workers and daemons do);
//   - the restart command is shown whenever a fork build is installed, and gives up its "update"
//     alias: /update is the fork's (customize/added/src/commands/update-command.js).
import { functionContaining, ensureImport, fileWith, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

const SPEC_NEEDLE = "pinToCurrentBinary && ";
const SPEC_LINE = `
  { const current = meowCurrentBuild(); if (current && !arguments[0]?.pinToCurrentBinary) return { cmd: current, prefixArgs: [], target: current }; } // meowcode: restart on the installed build
`;
const SPEC_IMPORT = (file) => `import { meowcodeCurrent as meowCurrentBuild } from "${specifier(file, "meow-current.js")}";`;

const CMD_NEEDLE = 'name: "restart",';
// the command object: from its `{` to the `load:` line that ends it
const CMD_RE = /(\{\s*type: "local",\s*name: "restart",\s*)(aliases: \["update"\],\s*)?([\s\S]*?)isEnabled: (\w+),(\s*get isHidden\(\) \{\s*return )!\4\(\);/;
const CMD_IMPORT = (file) => `import { canRestartOnCurrent } from "${specifier(file, "meow-current.js")}";`;

const commandFile = (tree) => fileWith(tree, CMD_NEEDLE, "meowcode-engine.js");

export default {
  id: "restart-on-current",
  description: "/restart is on and restarts this conversation on the installed build",
  async apply(tree) {
    const fn = await functionContaining(tree, SPEC_NEEDLE);
    let text = tree.read(fn.file);
    if (!text.includes(SPEC_LINE)) tree.write(fn.file, text.slice(0, fn.bodyStart) + SPEC_LINE + text.slice(fn.bodyStart));
    ensureImport(tree, fn.file, SPEC_IMPORT(fn.file));
    const file = commandFile(tree);
    text = tree.read(file);
    if (!text.includes("isEnabled: canRestartOnCurrent,")) {
      const m = CMD_RE.exec(text);
      if (!m) throw new AnchorMissing(`${file}: the restart command's isEnabled/isHidden pair not found`);
      const swapped = `${m[1]}${m[3]}isEnabled: canRestartOnCurrent,${m[5]}!canRestartOnCurrent();`;
      tree.write(file, text.slice(0, m.index) + swapped + text.slice(m.index + m[0].length));
    }
    ensureImport(tree, file, CMD_IMPORT(file));
  },
  async assert(tree) {
    const fn = await functionContaining(tree, SPEC_NEEDLE);
    const spec = tree.read(fn.file);
    if (spec.slice(fn.bodyStart, fn.bodyStart + SPEC_LINE.length) !== SPEC_LINE) throw new AnchorMissing(`${fn.file}:${fn.name}: launcher not pointed at meowcode-current`);
    if (!spec.includes(SPEC_IMPORT(fn.file))) throw new AnchorMissing(`${fn.file}: meow-current import missing`);
    const file = commandFile(tree);
    const text = tree.read(file);
    const at = text.indexOf(CMD_NEEDLE);
    const obj = text.slice(at, text.indexOf("load:", at));
    if (!obj.includes("isEnabled: canRestartOnCurrent,") || !obj.includes("return !canRestartOnCurrent();")) throw new AnchorMissing(`${file}: restart command not gated on an installed build`);
    if (obj.includes('aliases: ["update"]')) throw new AnchorMissing(`${file}: restart still claims /update`);
    if (!text.includes(CMD_IMPORT(file))) throw new AnchorMissing(`${file}: meow-current import missing`);
  },
};
