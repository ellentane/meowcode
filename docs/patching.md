# Patching by shape

Meowcode's changes to upstream live in [`customize/`](../customize/): a set of rebrand rules, 61 patches and the modules the fork adds. None of it is a diff. A diff against minified code stops applying the moment upstream re-minifies, and upstream re-minifies every release. Each patch instead finds its code by what the code looks like, changes it, and then proves the change is there.

## What a patch looks like

A patch is a file in [`customize/patches/`](../customize/patches/) named `NN-what-it-does.js`. It exports four things:

```js
export default {
  id: "no-upstream-updater",
  description: "upstream's self-updater is disabled in code",
  async apply(tree) { ... },
  async assert(tree) { ... },
};
```

[`43-no-upstream-updater.js`](../customize/patches/43-no-upstream-updater.js) is a good small example. Upstream's self-updater downloads stock builds and points the `claude` command at them. At first only an environment variable in the launcher held it off, so starting the binary any other way left it armed, and on the first day it ran. The patch finds the function holding the string `envVar: "DISABLE_AUTOUPDATER"` with `functionContaining`, inserts one line at the top of its body that always answers "disabled", and marks the line with `// meowcode:`. Its assert looks for that line in that function and throws if it isn't there.

The rules every patch follows:

- **Anchor on what upstream keeps.** String literals, property keys and the structure around them survive re-minification. Binding names come from [naming](naming.md) and may change, and file paths change whenever upstream re-chunks its bundle. [`tools/fork/lib/patch.js`](../tools/fork/lib/patch.js) finds code by content: `functionContaining(tree, needle)` returns the function around a string, and `fileWith(tree, needle, hint)` the file that holds it.
- **`apply` is idempotent.** Running it on a patched tree changes nothing.
- **`assert` is the documentation.** It throws `AnchorMissing` with a message that says what it expected and where. When a release moves something, that message is the whole bug report.
- **Inserted lines are marked.** They end with `// meowcode: <patch id> <key>`, and asserts count the marks per file, so a double application or a stray copy fails loudly.
- **Added modules are imported with `specifier(file, "meow-x.js")`,** never with a hand-written `../../`, because the importing file may not be where it was last release.
- **Every module stays ASCII.** Bun reads `// @bun` files as Latin-1. The helpers refuse to write a non-ASCII character into one, and nothing ever runs a formatter over a tree.

Customize runs the patches in filename order after the rebrand, and every patch runs even when one before it failed. A release that moved two anchors produces two precise failures.

## What the patches change

| Numbers | Area |
|---|---|
| 01 | a prompt-cache fix: upstream marked a system block for global caching after the tool definitions, and the API answered 400 |
| 10, 11, 13 to 16 | the mascot, the welcome scene, the pastel theme and syntax colours, the cooking cat in the mods guide |
| 12, 34, 35 | running on stock Bun: a pure-JS `CellSegmenter`, ripgrep from `PATH`, embedded native addons |
| 30 to 33 | small fixes and looks: duplicate slash-command rows, the spinner glyphs, auto mode in pink |
| 40 to 48 | `/update`, upstream's docs links out of the UI, the build id in `--version`, no upstream updater, `/restart`, the dialog scrim, yolo mode |
| 49 to 61, 67 | subagents: the Agent tool's schema and guide, caps, context, effort, prompt check, footer, workflows, `SendMessage`, the launch log |
| 68 to 71 | the living cat: senses, mount, `/cat`, drawing in the renderer |
| 72 to 74 | `/rewind last`, the resume hint that names `meowcode`, the effort router |
| 75 to 91 | GPT and Gemini: routing, capabilities, errors, guards, model choice, `/openai`, startup, subagent pinning, thinking, the picker's tabs, `/usage`, media |

Three of these exist because the fork compiles with stock Bun and upstream doesn't. Upstream's binary runs on its own Bun build:

- That build provides `Bun.ant.CellSegmenter`, a native helper the terminal renderer needs. Stock Bun has no such thing, so [`cell-segmenter.js`](../customize/added/src/cell-segmenter.js) is a 631-line pure-JS replacement written against the contract its caller expects: method names, bit layouts and return encodings recovered from the renderer.
- It also doubles as ripgrep, bfs, ugrep and the sandbox's seccomp helper: upstream re-runs its own executable under those names. Patch 34 takes upstream's non-native paths instead, which use the system's tools and `rg` from `PATH`.
- Patch 35 loads the native clipboard and audio addons from the copies the build embeds.

## The rebrand and the brand gate

The rebrand runs before the patches, in tiers set out in [`customize/rebrand.js`](../customize/rebrand.js):

| Tier | Touches | Example |
|---|---|---|
| HEADER | each module's leading comment | upstream's per-file copyright line is removed |
| PHRASES | literal substrings that contain a space, dot or apostrophe, so they can only be inside text | "Claude Code" to "Meowcode" |
| WORDS | single words, only inside string, template and JSX-text tokens and comments, found by the parser | the bare product name in a hint |
| RENAMES | whole-tree identifier renames, internal names only | the mascot's component names |

[`customize/rebrand-exact.js`](../customize/rebrand-exact.js) adds whole-literal swaps for docs links and odd spellings. Some things are left alone on purpose: real model product names, environment variables, header tokens, hostnames, policy registry keys, package ids and folder names. They look like branding and are functional.

The gate at the end of customize fails the build if any brand term is left in code or zstd-compressed assets. It exists because 2.1.296 came out of an earlier version of this pipeline with 801 "Claude Code" strings still in it. `bun fork check` runs the gate on `src/`, and [`test/rebrand.test.js`](../test/rebrand.test.js) pins its exceptions without needing a tree. Verify then checks the rendered screen for the same words.

## The drill

Anchoring on content protects against renames. It does not protect against a patch that quietly assumes a path: a `fileWith` with the wrong hint that happened to work, or an added module that imports upstream by a path that held last release. 2.1.301 broke the build exactly that way: it split a chunk, and the mascot's import of React landed on the half that now held clipboard code.

`bun fork drill` ([`stages/drill.js`](../tools/fork/stages/drill.js)) simulates that release on purpose. On a copy of the current upstream tree it moves every file a patch edits or an added module imports into a different directory, rewriting every reference to it the way a real re-chunk would. The copy then has to customize, compile and start. When the drill was added it moved 44 files, and the patches as they stood the day before failed it seven times. By 2.1.330 it moved 65, and a full drill took a little over a minute.

The drill's binary skips the bytecode step (3.6 seconds instead of 55) because it only has to prove the moved tree compiles and starts; the real build already proves the bytecode compile of the same code. A build id that has passed the drill is recorded, and any change to the fork, the overlay, the tools or Bun gives a new id and a full drill. `bun fork build` runs it every time.

## When a release breaks a patch

The failure says which patch and what it expected. The fix is almost always a new anchor in the same patch. In a maintainer's clone, an update tries that fix itself first: an agent edits `customize/`, the pipeline's own gates and a second reviewing agent decide, and only a fix that passes everything gets committed. [pipeline.md](pipeline.md#repair-for-maintainers) has the steps.

Porting the fork from 2.1.330 to 2.1.337 took one day of re-anchoring. The UI, subagent and provider patches each needed new shapes, and 2.1.337 added ten provider lookups that the provider patches had to learn to classify.

## Private patches: the overlay

Changes you want to keep out of this repo go in an overlay: a directory laid out like `customize/`, with `patches/NN-*.js`, `added/src/` and optionally `test/`. Customize applies it as if it were part of `customize/`, its patches in number order among the repo's own.

It is `MEOWCODE_OVERLAY` if set (`off` or empty means none), else `~/.local/share/meowcode/overlay` if that exists. The build id covers its files, the brand gate covers what it adds, and `bun fork status` says which overlay is in use. A failing overlay patch stops customize with the overlay named, and repair never touches it.

## Writing one

1. Run `bun fork update 2.1.337` once, so `src/` holds a readable tree.
2. Find the code in `src/`, and pick an anchor that is a string or a structure rather than a name.
3. Write the patch with `apply` and `assert`; import helpers from `../../tools/fork/lib/patch.js`.
4. `bun fork build` customizes, builds, verifies and drills without installing.
5. `bun fork update 2.1.337 --force` installs the result.

Experiments directly in `src/` are fine. `bun fork dev` runs it from source and `bun fork diff` shows what you changed, but only `customize/` survives the next update. [CONTRIBUTING.md](../CONTRIBUTING.md) has the rest.
