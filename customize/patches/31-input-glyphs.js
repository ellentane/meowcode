// Custom spinner glyph set for the prompt input (the four-pointed-star run of
// the "thinking" animation), matching the mascot's look.
import { setArrayConst, AnchorMissing } from "../../tools/fork/lib/patch.js";

const GLYPHS = '["\\xB7", "\\u2726", "\\u2736", "\\u2721", "\\u2736", "\\u2721"]';

export default {
  id: "input-glyphs",
  description: "custom input spinner glyphs",
  apply(tree) {
    setArrayConst(tree, "GHOSTTY_GLYPHS", GLYPHS);
    setArrayConst(tree, "DEFAULT_GLYPHS", GLYPHS);
  },
  assert(tree) {
    const files = tree.grepFiles("GHOSTTY_GLYPHS =");
    if (!files.length) throw new AnchorMissing("GHOSTTY_GLYPHS not found");
    // the repeated ✶,✡ tail is unique to our set (upstream's differs)
    if (!tree.read(files[0]).includes('"\\u2736", "\\u2721", "\\u2736", "\\u2721"'))
      throw new AnchorMissing("custom glyphs not applied");
  },
};
