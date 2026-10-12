// Custom spinner glyph set for the prompt input (the four-pointed-star run of
// the "thinking" animation), matching the mascot's look.
import { setArrayConst, AnchorMissing } from "../../tools/fork/lib/patch.js";

const GLYPHS = '["\\xB7", "\\u2726", "\\u2736", "\\u2721", "\\u2736", "\\u2721"]';
// terminals without the full glyph set: same stars, the ASCII "*" kept for the narrowest fonts
const FALLBACK = '["\\xB7", "\\u2726", "*", "\\u2736", "\\u2721", "\\u2721"]';

export default {
  id: "input-glyphs",
  description: "custom input spinner glyphs",
  apply(tree) {
    // all three sets live together in the spinner module (another FALLBACK_GLYPHS, in the
    // vendored ink renderer, is unrelated)
    const files = tree.grepFiles("GHOSTTY_GLYPHS =");
    if (files.length !== 1) throw new AnchorMissing(`expected one spinner module, found ${files.length}`);
    setArrayConst(tree, "GHOSTTY_GLYPHS", GLYPHS, files[0]);
    setArrayConst(tree, "DEFAULT_GLYPHS", GLYPHS, files[0]);
    setArrayConst(tree, "FALLBACK_GLYPHS", FALLBACK, files[0]);
  },
  assert(tree) {
    const files = tree.grepFiles("GHOSTTY_GLYPHS =");
    if (!files.length) throw new AnchorMissing("GHOSTTY_GLYPHS not found");
    // the repeated ✶,✡ tail is unique to our set (upstream's differs)
    if (!tree.read(files[0]).includes('"\\u2736", "\\u2721", "\\u2736", "\\u2721"'))
      throw new AnchorMissing("custom glyphs not applied");
    if (!tree.read(files[0]).includes(`FALLBACK_GLYPHS = ${FALLBACK}`))
      throw new AnchorMissing("fallback glyphs not applied");
  },
};
