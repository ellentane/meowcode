// The footer/startup mascot: delegate the inline `Mascot` component to the
// pink-cat MeowMascot module (src/meow-mascot.js, carried by added-files).
import { replaceFunction, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const FILE = "ui/components/input/footer-suggestions.js";

export default {
  id: "mascot-footer",
  description: "footer Mascot delegates to MeowMascot",
  files: [FILE],
  apply(tree) {
    ensureImport(tree, FILE, 'import { MeowMascot } from "../../../meow-mascot.js";');
    tree.write(FILE, replaceFunction(tree.read(FILE), "Mascot", "function Mascot(props)",
      "return jsx(MeowMascot, props === undefined ? {} : props);"));
  },
  assert(tree) {
    const t = tree.read(FILE);
    if (!t.includes("import { MeowMascot }")) throw new AnchorMissing("MeowMascot import missing");
    if (!/function Mascot\(props\) \{\s*return jsx\(MeowMascot,/.test(t)) throw new AnchorMissing("Mascot delegation missing");
  },
};
