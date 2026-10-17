// The cooking scene in the mods guide: the cat itself (pointed ears and a nose on every
// pose of the 23x14 pixel grid) and its pink body colour (C) with the nose colour (N).
import { setVarLine, fileWith, AnchorMissing } from "../../tools/fork/lib/patch.js";

// found by content, last release's path first
const target = (tree) => fileWith(tree, "MEOW_POSES =", "meow-cooking-animation.js");
const POSES = "[[\".......................\", \".....................CC\", \"...C...........C....CCC\", \"...CC.........CC...CCC.\", \"...CCCCCCCCCCCCC..CCC..\", \"...CCCCCCCCCCCCC.CCC...\", \"...CCCECCCCCCCECCCC....\", \"...CCCECCCCCCCECCC.....\", \".CCCCCCCCCNCCCCC.......\", \".CCCCCCCCCCCCCCC.......\", \"...CCCCCCCCCCCCC.......\", \"...CCCCCCCCCCCCC.......\", \"...C.C.......C.C.......\", \"...C.C.......C.C.......\"], [\".....................CC\", \"....................CCC\", \"...C...........C...CCC.\", \"...CC.........CC..CCC..\", \"...CCCCCCCCCCCCC..CC...\", \"...CCCCCCCCCCCCC.CC....\", \"...CCCECCCCCCCECCCC....\", \"...CCCECCCCCCCECCC.....\", \".CCCCCCCCCNCCCCC.......\", \".CCCCCCCCCCCCCCC.......\", \"...CCCCCCCCCCCCC.......\", \"...CCCCCCCCCCCCC.......\", \"...C.C.......C.C.......\", \"...C.C.......C.C.......\"]]";
const BODY = 14840022; // rgb(226,112,214), the mascot's meow_body
const NOSE = 1315860;

export default {
  id: "cooking-cat",
  description: "cooking-scene cat: ears, nose and pink body",
  apply(tree) {
    const file = target(tree);
    setVarLine(tree, file, "MEOW_POSES", POSES);
    let t = tree.read(file);
    const palette = /(var PALETTE = \{\n)([\s\S]*?)(\n\};)/.exec(t);
    if (!palette) throw new AnchorMissing("cooking PALETTE not found");
    let body = palette[2].replace(/^(\s*C: )\d+,/m, `$1${BODY},`);
    if (!/^\s*N: /m.test(body)) body = body.replace(/^(\s*E: \d+,)$/m, `$1\n  N: ${NOSE},`);
    t = t.slice(0, palette.index) + palette[1] + body + palette[3] + t.slice(palette.index + palette[0].length);
    tree.write(file, t);
  },
  assert(tree) {
    const t = tree.read(target(tree));
    if (!t.includes(`var MEOW_POSES = ${POSES};`)) throw new AnchorMissing("cooking cat poses not applied");
    if (!t.includes(`  C: ${BODY},`) || !t.includes(`  N: ${NOSE},`)) throw new AnchorMissing("cooking cat colours not applied");
  },
};
