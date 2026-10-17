// /update's chat messages (system rows of subtype "meow_update", made by
// customize/added/src/meow-update.js) are drawn by that module: the mascot beside what the update
// is doing. One line at the top of the transcript's system-message component, which is found by a
// subtype only it handles ("agents_killed"). Rows of this subtype are display-only: system rows
// never reach the model.
import { functionContaining, ensureImport, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

const NEEDLE = 'subtype === "agents_killed"';
const LINE = '\n  if (arguments[0]?.message?.subtype === "meow_update") return meowUpdateRow(arguments[0]); // meowcode: /update\'s messages\n';
const importOf = (file) => `import { meowUpdateRow } from "${specifier(file, "meow-update.js")}";`;

export default {
  id: "update-note",
  description: "/update's chat messages show the mascot and the update's progress",
  async apply(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    const text = tree.read(fn.file);
    if (text.slice(fn.bodyStart, fn.bodyStart + LINE.length) !== LINE) tree.write(fn.file, text.slice(0, fn.bodyStart) + LINE + text.slice(fn.bodyStart));
    ensureImport(tree, fn.file, importOf(fn.file));
  },
  async assert(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    const text = tree.read(fn.file);
    if (text.slice(fn.bodyStart, fn.bodyStart + LINE.length) !== LINE) throw new AnchorMissing(`${fn.file}:${fn.name}: meow_update rows not routed to meow-update.js`);
    if (!text.includes(importOf(fn.file))) throw new AnchorMissing(`${fn.file}: meow-update import missing`);
  },
};
