// The "thinking"/"done" star: upstream draws ✻ (U+273B) in the spinner, the turn-complete
// line ("✻ Worked for 3s") and the status screens. Ours is ✡ (U+2721), matching the
// input spinner run in 31-input-glyphs.
import { AnchorMissing } from "../../tools/fork/lib/patch.js";

// written as the escape, never the raw character: Bun reads `// @bun` modules as Latin-1
const GLYPH = '"\\u2721"';
const STAR_RE = /((?:var|let|const)\s+STAR_OF_LIFE\s*=\s*)"[^"]*"/;
// the "Thinking…" line inlines its own copy of the glyph; matched by the label it precedes, in
// whatever file holds it (the plugin manager draws an unrelated ✻ the same way)
const THINKING = /(children: )"\\u273B "(\s*\}\),\s*"Thinking\\u2026")/g;
const THINKING_DONE = /children: "\\u2721 "\s*\}\),\s*"Thinking\\u2026"/;

export default {
  id: "done-glyph",
  description: "thinking/done star ✻ -> ✡",
  apply(tree) {
    const files = tree.grepFiles("STAR_OF_LIFE =").filter((f) => STAR_RE.test(tree.read(f)));
    if (!files.length) throw new AnchorMissing("STAR_OF_LIFE not found");
    for (const f of files) tree.write(f, tree.read(f).replace(STAR_RE, `$1${GLYPH}`));
    for (const f of tree.grepFiles('"Thinking\\u2026"')) {
      const t = tree.read(f), next = t.replace(THINKING, '$1"\\u2721 "$2');
      if (next !== t) tree.write(f, next);
    }
    if (!tree.grepFiles('"Thinking\\u2026"').some((f) => THINKING_DONE.test(tree.read(f)))) throw new AnchorMissing("the Thinking\u2026 line's glyph not found");
  },
  assert(tree) {
    const files = tree.grepFiles("STAR_OF_LIFE =");
    if (!files.some((f) => tree.read(f).includes(`STAR_OF_LIFE = ${GLYPH};`))) throw new AnchorMissing("STAR_OF_LIFE is not ✡");
    const labels = tree.grepFiles('"Thinking\\u2026"');
    const left = labels.filter((f) => new RegExp(THINKING.source).test(tree.read(f)));
    if (left.length || !labels.some((f) => THINKING_DONE.test(tree.read(f)))) throw new AnchorMissing(`the Thinking\u2026 line still draws ✻${left.length ? ` (${left.join(", ")})` : ""}`);
  },
};
