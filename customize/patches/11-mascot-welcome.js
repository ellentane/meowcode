// The onboarding welcome scene: delegate MeowWelcome2 to the MeowWelcome
// animation in src/meow-mascot.js, with the release it shows. Upstream's bundler inlines the
// version into the module (`VERSION: "2.1.312"`, in the scenes MeowWelcome2 no longer draws); it
// is read from there each release.
import { replaceFunction, ensureImport, fileWith, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

// found by content (last release's path first); the import of the mascot is computed from there
const target = (tree) => fileWith(tree, "function MeowWelcome2(", "ui/components/onboarding/meow-welcome.js");
const VERSION_RE = /\bVERSION: "(\d+\.\d+\.\d+)"/;
const call = (version) => `return jsx(MeowWelcome, { version: ${JSON.stringify(version)} });`;
const importOf = (file) => `import { MeowWelcome } from "${specifier(file, "meow-mascot.js")}";`;

export default {
  id: "mascot-welcome",
  description: "onboarding MeowWelcome2 delegates to MeowWelcome",
  apply(tree) {
    const file = target(tree);
    ensureImport(tree, file, importOf(file));
    const version = VERSION_RE.exec(tree.read(file))?.[1];
    if (!version) throw new AnchorMissing(`${file}: the inlined release (VERSION: "x.y.z")`);
    tree.write(file, replaceFunction(tree.read(file), "MeowWelcome2", "function MeowWelcome2()", call(version)));
  },
  assert(tree) {
    const file = target(tree), t = tree.read(file);
    if (!t.includes(importOf(file))) throw new AnchorMissing(`${file}: MeowWelcome import missing`);
    const version = VERSION_RE.exec(t)?.[1];
    if (!version || !t.includes(`function MeowWelcome2() {\n  ${call(version)}`)) throw new AnchorMissing(`${file}: MeowWelcome2 does not delegate with the release (${version ?? "none found"})`);
  },
};
