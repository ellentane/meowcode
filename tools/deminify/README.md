# tools/deminify

The naming toolchain. It once turned the minified 2.1.288 tree into the readable one (the
one-time phases that chose file names and folders are in git history, before `tools/fork`).
`tools/fork` now reuses these modules on every release, against any tree in place
(`DEMINIFY_SRC=<tree> DEMINIFY_WORK=<scratch>`):

| module | does |
|---|---|
| `unminify.js` | phase 1: deterministic, semantics-preserving reformat (`!0` -> `true`, braced bodies, split sequences), verified by a string fingerprint |
| `index.js` | the cross-module symbol index (exports, imports, runtime loads, opaque namespaces) |
| `name.js` + `llm.js` | ask an LLM for names of the bindings that have none (placeholders `_$N` in windows of code); answers cached by prompt hash |
| `plan.js` | deterministic name resolution shared by naming and applying (collision suffixes, carried names first) |
| `apply.js` | write chosen names as pure renames; string and property fingerprints must not change |
| `exports.js` | rename exports to their local names and respell every import and namespace read |
| `move.js` | move files and fix every reference (relative specifiers, `/$bunfs/root/` literals) |
| `model.js`, `nsuse.js`, `fingerprint.js`, `lib.js` | binding model with capture-safe renames, namespace-use analysis, fingerprints, parsing |

Every emitted file must stay pure ASCII: Bun reads `// @bun` modules as Latin-1, so a raw
non-ASCII character becomes mojibake (`lib.js` `emit` escapes identifiers). Never run a
general-purpose formatter over a tree.

`bun install` here provides the babel toolchain (`node_modules/`) that `tools/fork` imports.
