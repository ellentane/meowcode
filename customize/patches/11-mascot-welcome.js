// The onboarding welcome scene: delegate upstream's welcome (the one function its module exports,
// the module drawing the `["Welcome to Meowcode", " "]` title) to the MeowWelcome animation in
// src/meow-mascot.js, with the release it shows. Upstream's bundler inlines the version into its
// modules (`VERSION: "2.1.312"`); it is read from there each release: from the welcome's module
// while it still draws its scenes, from any other module once the welcome delegates.
import { replaceFunction, ensureImport, fileWith, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

const HINT = "ui/components/onboarding/meow-welcome.js";
const TITLE = '["Welcome to Meowcode", " "]';
const VERSION_RE = /\bVERSION: "(\d+\.\d+\.\d+)"/;
const EXPORT_RE = /^export \{ ([\w$]+) \};$/m;
const call = (version) => `return jsx(MeowWelcome, { version: ${JSON.stringify(version)} });`;
const importOf = (file) => `import { MeowWelcome } from "${specifier(file, "meow-mascot.js")}";`;

// found by content (last release's path first): upstream's title, or the delegation once it is in
function target(tree) {
  try {
    return fileWith(tree, TITLE, HINT);
  } catch (e) {
    if (!(e instanceof AnchorMissing)) throw e;
    return fileWith(tree, "return jsx(MeowWelcome, { version: ", HINT);
  }
}

// the welcome: the function the module exports
function welcome(text, file) {
  const name = EXPORT_RE.exec(text)?.[1];
  if (!name || !text.includes(`\nfunction ${name}() {\n`)) throw new AnchorMissing(`${file}: the welcome (export { f }; of function f())`);
  return name;
}

// the release the bundler inlined, in the welcome's module or, once it delegates, in another one
function release(tree, file) {
  const own = VERSION_RE.exec(tree.read(file))?.[1];
  if (own) return own;
  const other = tree.grepFiles('VERSION: "').find((f) => f !== file && VERSION_RE.test(tree.read(f)));
  if (!other) throw new AnchorMissing(`${file}: the inlined release (VERSION: "x.y.z")`);
  return VERSION_RE.exec(tree.read(other))[1];
}

export default {
  id: "mascot-welcome",
  description: "onboarding welcome delegates to MeowWelcome",
  apply(tree) {
    const file = target(tree);
    ensureImport(tree, file, importOf(file));
    const version = release(tree, file);
    const name = welcome(tree.read(file), file);
    tree.write(file, replaceFunction(tree.read(file), name, `function ${name}()`, call(version)));
  },
  assert(tree) {
    const file = target(tree), t = tree.read(file);
    if (!t.includes(importOf(file))) throw new AnchorMissing(`${file}: MeowWelcome import missing`);
    const name = welcome(t, file), version = release(tree, file);
    if (!t.includes(`function ${name}() {\n  ${call(version)}\n}`)) throw new AnchorMissing(`${file}: the welcome ${name} does not delegate with the release (${version})`);
  },
};
