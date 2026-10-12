// The "thinking"/"done" star: upstream draws ✻ (U+273B) in the spinner, the turn-complete
// line ("✻ Worked for 3s") and the status screens. Ours is ✡ (U+2721), matching the
// input spinner run in 31-input-glyphs.
import { swapSnippets, AnchorMissing } from "../../tools/fork/lib/patch.js";

// written as the escape, never the raw character: Bun reads `// @bun` modules as Latin-1
const GLYPH = '"\\u2721"';
const STAR_RE = /((?:var|let|const)\s+STAR_OF_LIFE\s*=\s*)"[^"]*"/;
const RENDERER = "ui/components/messages/message-renderer.js";

export default {
  id: "done-glyph",
  description: "thinking/done star ✻ -> ✡",
  apply(tree) {
    const files = tree.grepFiles("STAR_OF_LIFE =").filter((f) => STAR_RE.test(tree.read(f)));
    if (!files.length) throw new AnchorMissing("STAR_OF_LIFE not found");
    for (const f of files) tree.write(f, tree.read(f).replace(STAR_RE, `$1${GLYPH}`));
    // the message renderer inlines its own copy of the glyph for the turn-complete line
    const missing = swapSnippets(tree, [['children: "\\u273B "', 'children: "\\u2721 "']], RENDERER);
    if (missing.length) throw new AnchorMissing(`${RENDERER}: turn-complete glyph not found`);
  },
  assert(tree) {
    const files = tree.grepFiles("STAR_OF_LIFE =");
    if (!files.some((f) => tree.read(f).includes(`STAR_OF_LIFE = ${GLYPH};`))) throw new AnchorMissing("STAR_OF_LIFE is not ✡");
    if (tree.read(RENDERER).includes('children: "\\u273B "')) throw new AnchorMissing(`${RENDERER} still draws ✻`);
  },
};
