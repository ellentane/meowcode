# Contributing

Most changes are patches or added modules under `customize/`. The rest is the build pipeline in `tools/fork/`. [docs/patching.md](docs/patching.md) and [docs/pipeline.md](docs/pipeline.md) explain both at more length than this page.

## Setup

```
(cd tools/deminify && bun install)
bun test --parallel=3 test/
```

To work against a real tree, run `bun fork update 2.1.337` once. That leaves a customized, readable tree in `src/`, and `bun fork dev` runs it from source. Find what you want to change there, then write the change as a patch: `src/` is regenerated on every update, and only `customize/` survives.

## How a patch is shaped

A patch is a file in `customize/patches/`, named `NN-what-it-does.js`, that exports `{ id, description, apply(tree), assert(tree) }`. Either function may be async. Patches run in filename order after the rebrand, and every one runs even when another fails, so a release that moves one anchor reports exactly that patch.

- **Anchor on shape.** Upstream's identifiers come from naming and change between releases. Anchor on string literals, property keys and structure. `functionContaining(tree, needle)` and `fileWith(tree, needle, hint)` in `tools/fork/lib/patch.js` find code by content. Never anchor on a path alone, because upstream re-chunks its bundle.
- **Apply is idempotent.** Running it on an already patched tree changes nothing.
- **Assert holds after apply.** It throws `AnchorMissing` with a message that says what was expected and where. It is the only thing that tells the next person what moved.
- **Mark what you insert.** An inserted line ends with `// meowcode: <patch id> <key>`, and the assert counts those marks per file, so a second application or a stray copy fails loudly.
- **Import added files with `specifier(file, "meow-x.js")`**, never a hand-written `../../`. Added files in `customize/added/src/` import upstream modules by path, and customize finds a moved one by the names imported from it.
- **Keep every module ASCII.** Bun reads `// @bun` files as Latin-1. The patch helpers refuse to write non-ASCII into one, and nothing should run a formatter over a tree.

## Private changes: the overlay

Changes you keep to yourself go in an overlay instead of `customize/`: a directory with the same layout (`patches/NN-*.js`, `added/src/`, optionally `test/`). Customize applies it as if it were part of `customize/`, its patches in number order with the repo's. It is `MEOWCODE_OVERLAY` if set (`off` or empty for none), else `~/.local/share/meowcode/overlay` if that exists. The build id covers it, the brand gate covers what it adds, and `bun fork status` shows which one is in use. A failing overlay patch stops the build with the overlay named, and the automatic repair never touches it.

## Maintainer steps

Two steps of `bun fork update` change the repo on their own. One regenerates the subagent guide's model entries from the vendors' docs; the other hands a failing patch to a model to repair. A clone skips both and builds from what is committed. Whoever maintains the fork turns them on with `git config meowcode.maintainer true`. The repair also needs the `claude` command, and `MEOWCODE_REPAIR=off` still stops it.

## The brand check

Customize ends with a gate: no brand terms left in code or assets, every patch asserted, every patched module parses. `bun fork check` runs the brand gate on `src/`, and `bun tools/fork/stages/customize.js --check <tree>` runs it on any tree. The rules live in `customize/rebrand.js` and `customize/rebrand-exact.js`; `test/rebrand.test.js` pins their exceptions and needs no tree.

`bun fork drill` (part of `bun fork build`) moves every file a patch touches and the build must still customize, compile and start. A patch that only works while upstream keeps a file where it is fails there.

## Running tests

```
bun test --parallel=3 test/
```

`--parallel` gives every file a fresh global. Several files stand in for parts of upstream's config, and in one shared global they trip over each other. With no tree or binary, the tests that need one skip themselves. To run them all:

- `MEOWCODE_SRC=<tree>` points at a customized tree, for example `src/` or `~/.local/share/meowcode/fork/work/<id>/src`.
- `MEOWCODE_BIN=<binary>` points at a built binary, for the end-to-end tests that run it under a pty. Those need `pip install pyte`.

The binary end-to-end tests are local only. CI has no upstream release to build from, so it runs only the tests that need neither variable. `bun fork build` runs the whole suite against the tree it just made. [docs/testing.md](docs/testing.md) covers the pty driver and the fake provider the end-to-end tests use.

Every test process gets a throwaway `CLAUDE_CONFIG_DIR` from `test/support/preload.js`. No test should read your real config directory or keyring.

## What not to commit

No upstream code in any form: no extracted trees, no release binaries, no snippets beyond the few lines a patch's anchor needs. `src/` is git-ignored for that reason, and CI runs gitleaks.

## Commits

`type(scope): subject`, lowercase, imperative, no final period, for example `fix(customize): keep the cat off a closed window`. The types are feat, fix, refactor, test, docs, chore, style, ci, build and perf. A body, when the subject can't carry the reason, is one plain paragraph that says what was wrong and what the code does now. One logical change per commit. Rebase to bring a branch up to date; don't merge.

## Screenshots

The screens in `docs/assets/` come from `tools/screens/`. They run a built binary under a pty against the fake provider, so they need no account, and they draw the screen as SVG. If a change alters what a screen shows, run `TMPDIR=$(mktemp -d) bun tools/screens/capture.js <name>` and commit the new SVG. The one moving picture, `docs/assets/cat-kitty.gif`, is a real kitty window recorded on Hyprland by `bun tools/screens/kitty-gif.js`, with the same fake provider and a throwaway home; it needs `wf-recorder`, `ffmpeg` and `gifski`.
