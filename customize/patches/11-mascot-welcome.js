// The onboarding welcome scene: delegate MeowWelcome2 to the MeowWelcome
// animation in src/meow-mascot.js.
import { replaceFunction, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const FILE = "ui/components/onboarding/meow-welcome.js";

export default {
  id: "mascot-welcome",
  description: "onboarding MeowWelcome2 delegates to MeowWelcome",
  files: [FILE],
  apply(tree) {
    ensureImport(tree, FILE, 'import { MeowWelcome } from "../../../meow-mascot.js";');
    tree.write(FILE, replaceFunction(tree.read(FILE), "MeowWelcome2", "function MeowWelcome2()",
      "return jsx(MeowWelcome, {});"));
  },
  assert(tree) {
    const t = tree.read(FILE);
    if (!t.includes("import { MeowWelcome }")) throw new AnchorMissing("MeowWelcome import missing");
    if (!/function MeowWelcome2\(\) \{\s*return jsx\(MeowWelcome,/.test(t)) throw new AnchorMissing("MeowWelcome2 delegation missing");
  },
};
