// The onboarding welcome scene: delegate MeowWelcome2 to the MeowWelcome
// animation in src/meow-mascot.js.
import { replaceFunction, ensureImport, fileWith, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

// found by content (last release's path first); the import of the mascot is computed from there
const target = (tree) => fileWith(tree, "function MeowWelcome2(", "ui/components/onboarding/meow-welcome.js");
const importOf = (file) => `import { MeowWelcome } from "${specifier(file, "meow-mascot.js")}";`;

export default {
  id: "mascot-welcome",
  description: "onboarding MeowWelcome2 delegates to MeowWelcome",
  apply(tree) {
    const file = target(tree);
    ensureImport(tree, file, importOf(file));
    tree.write(file, replaceFunction(tree.read(file), "MeowWelcome2", "function MeowWelcome2()",
      "return jsx(MeowWelcome, {});"));
  },
  assert(tree) {
    const file = target(tree), t = tree.read(file);
    if (!t.includes(importOf(file))) throw new AnchorMissing(`${file}: MeowWelcome import missing`);
    if (!/function MeowWelcome2\(\) \{\s*return jsx\(MeowWelcome,/.test(t)) throw new AnchorMissing("MeowWelcome2 delegation missing");
  },
};
