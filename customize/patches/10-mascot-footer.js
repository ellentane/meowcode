// The footer/startup mascot: delegate the inline `Mascot` component to the
// pink-cat MeowMascot module (src/meow-mascot.js, carried by added-files).
import { replaceFunction, ensureImport, fileWith, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

// found by content (last release's path first); the import of the mascot is computed from there
const target = (tree) => fileWith(tree, "function Mascot(", "ui/components/input/footer-suggestions.js");
const importOf = (file) => `import { MeowMascot } from "${specifier(file, "meow-mascot.js")}";`;

export default {
  id: "mascot-footer",
  description: "footer Mascot delegates to MeowMascot",
  apply(tree) {
    const file = target(tree);
    ensureImport(tree, file, importOf(file));
    tree.write(file, replaceFunction(tree.read(file), "Mascot", "function Mascot(props)",
      "return jsx(MeowMascot, props === undefined ? {} : props);"));
  },
  assert(tree) {
    const file = target(tree), t = tree.read(file);
    if (!t.includes(importOf(file))) throw new AnchorMissing(`${file}: MeowMascot import missing`);
    if (!/function Mascot\(props\) \{\s*return jsx\(MeowMascot,/.test(t)) throw new AnchorMissing("Mascot delegation missing");
  },
};
