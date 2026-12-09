// The dialog scrim (customize/added/src/meow-scrim.js): two calls in the Ink renderer's frame loop.
//   - before rendering: a frame drawn with the scrim is marked contaminated, so the next frame is
//     rendered whole instead of copying cells (faded ones) from it;
//   - after rendering, right before the renderer widens the frame's damage for its own overlays:
//     fade the frame around the dialog, with the renderer's own cell accessors.
// Everything is found by what upstream can't rename: the `prevFrameContaminated`, `layoutShifted`
// and `withUnderline` properties. Binding names (the frame variable, the cell helpers) are read
// from the code each time.
import { ensureImport, fileWith, specifier, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const NEEDLE = "this.prevFrameContaminated || ";
// `let contaminated = this.floats.begin() || this.prevFrameContaminated || ...` (the float layer's
// begin() came in front of it in 2.1.337)
const START_RE = /^([ \t]*)let \w+ = (?:[\w.]+\(\) \|\| )?this\.prevFrameContaminated \|\| /gm;
const DAMAGE_RE = /^([ \t]*)if \((\w+)\.layoutShifted \|\| /gm;
// in the hovered link's underliner: `let cell = getCell(screen, row * screen.width + col);
// setStyle(screen, col, span.row, pool.withUnderline(cell.styleId))` (the selection highlighter,
// the anchor until 2.1.330, now styles a whole row span through one helper)
const CELLS_RE = /let \w+ = (\w+)\(\w+, [^;\n]+\);\s*(\w+)\(\w+, \w+, [\w.]+, \w+\.withUnderline\(/g;

const START = "if (scrimFrameStart()) this.prevFrameContaminated = true; // meowcode: dialog scrim\n";
const APPLY = (frame, cellAt, setStyle) => `scrimFrame(${frame}.screen, this.stylePool, ${cellAt}, ${setStyle}); // meowcode: dialog scrim\n`;
const importOf = (file) => `import { scrimFrameStart, scrimFrame } from "${specifier(file, "meow-scrim.js")}";`;

const target = (tree) => fileWith(tree, NEEDLE, "vendor/ink/screen-renderer.js");

function one(text, re, what) {
  const all = [...text.matchAll(re)];
  if (all.length !== 1) throw new AnchorMissing(`${all.length} matches for ${what}`);
  return all[0];
}

function anchors(text) {
  const start = one(text, START_RE, "the frame's contamination check");
  const damage = one(text, DAMAGE_RE, "the frame's damage widening");
  const cells = one(text, CELLS_RE, "the link underliner's cell accessors");
  return { start, damage, frame: damage[2], cellAt: cells[1], setStyle: cells[2] };
}

export default {
  id: "dialog-scrim",
  description: "dialogs that ask for it fade the rest of the screen",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(START)) {
      const a = anchors(text);
      const apply = APPLY(a.frame, a.cellAt, a.setStyle);
      // later offset first
      text = text.slice(0, a.damage.index) + a.damage[1] + apply + text.slice(a.damage.index);
      text = text.slice(0, a.start.index) + a.start[1] + START + text.slice(a.start.index);
      tree.write(file, text);
    }
    ensureImport(tree, file, importOf(file));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    const a = anchors(text);
    if (!new RegExp(`${escapeRe(START)}${escapeRe(a.start[0].trimStart())}`).test(text.replace(/^[ \t]+/gm, ""))) throw new AnchorMissing(`${file}: scrim not checked before the frame's contamination test`);
    if (!text.replace(/^[ \t]+/gm, "").includes(APPLY(a.frame, a.cellAt, a.setStyle) + a.damage[0].trimStart())) throw new AnchorMissing(`${file}: scrim not applied before the damage widening`);
    if (!text.includes(importOf(file))) throw new AnchorMissing(`${file}: meow-scrim import missing`);
  },
};
