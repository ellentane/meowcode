# From a signed release to your own binary

`bun fork update 2.1.337` is the whole install. It takes the release Anthropic publishes for its stock installer and ends with a Meowcode binary on your disk and a readable copy of its source in `src/`. On a fresh clone in a clean Debian container, the whole run took about 14 minutes.

The code is in [`tools/fork/`](../tools/fork/), starting at [`cli.js`](../tools/fork/cli.js).

```mermaid
flowchart TD
    A["fetch<br/>signed manifest, sha256"] --> B["extract<br/>modules out of the binary"]
    B --> C["un-minify<br/>babel, ASCII out"]
    C --> D["name<br/>names map or carry-over"]
    D --> E["customize<br/>rebrand, 61 patches, brand gate"]
    E --> F["build<br/>one bytecode binary"]
    F --> G["verify<br/>screen, colours, tests"]
    G --> H["install<br/>atomic symlink flip"]
    E -. "maintainer clones only:<br/>a patch stopped applying" .-> R["repair<br/>agent fix, review, gates"]
    R -.-> E
```

The status line counts six steps (fetch, names, customize, build, verify, install); extract and un-minify run inside names. `bun fork build`, the command you run after changing `customize/`, does customize, build and verify and then the drill, which is described in [patching.md](patching.md#the-drill).

## fetch

[`stages/fetch.js`](../tools/fork/stages/fetch.js) downloads the release the way the official installer does. The manifest for the version is checked against its RSA-SHA512 signature and a public key pinned from upstream's own installer, and the binary has to match the sha256 the signed manifest gives. Nothing unverified is kept.

The 2.1.337 linux-x64 binary is 428 MB. If stock Claude Code has already downloaded the same version, its copy is used once its hash checks out. Otherwise curl resumes until the file is complete: the download bucket stalls mid-file often enough that the loop only gives up after eight attempts in a row that add no bytes.

## extract

A Bun standalone executable keeps its program in an ELF section called `.bun`: a payload, an offsets struct and a trailer that reads `---- Bun! ----`. [`stages/extract.py`](../tools/fork/stages/extract.py) reads the section with `objcopy`, walks the 52-byte module records and writes each module's name and source. For 2.1.337 that is 4,486 files: 4,235 JavaScript modules plus the assets, skills and native addons the binary embeds.

This is also where the pipeline stops for a release it can't use. A release compiled with `bun --aot` has empty JavaScript records and a `BUNAOT01` image ahead of them, and extract exits with that reason before anything else runs. See [Why 2.1.337](#why-21337).

## un-minify and normalize

[`tools/deminify/unminify.js`](../tools/deminify/unminify.js) is a babel pass that changes layout and nothing else: sequence expressions split into statements, bodies get braces, `!0` becomes `true`, `void 0` becomes `undefined`, and `a && b()` as a statement becomes an `if`. A string and property fingerprint of every file must come out unchanged.

The pass writes each module back as pure ASCII. Bun reads files that start with `// @bun` as Latin-1, so a decoded `ñ` in an identifier like `español` would turn into mojibake and the module would stop parsing. The first time it happened, the blame went to a code formatter.

[`stages/normalize.js`](../tools/fork/stages/normalize.js) then makes the tree location-independent. Upstream addresses everything as `/$bunfs/root/<path>`; normalize rewrites module specifiers to relative paths (596,009 of them in 2.1.337), turns text assets into static text imports and keeps the remaining runtime paths canonical, so the same tree builds from anywhere.

## name

The pristine tree gets its names here, either from the committed names map or by carrying them over from the previous release. That is the subject of [naming.md](naming.md). The named tree is committed to a local `upstream` branch, one commit per release with no fork changes in it, so `git diff upstream~1 upstream` reads as upstream's changelog in code.

## customize

[`stages/customize.js`](../tools/fork/stages/customize.js) copies the named tree and applies the fork:

1. the rebrand, in tiers, from [`customize/rebrand.js`](../customize/rebrand.js) and [`customize/rebrand-exact.js`](../customize/rebrand-exact.js);
2. the added modules from [`customize/added/src/`](../customize/added/src/);
3. the 61 patches in [`customize/patches/`](../customize/patches/), each applied and then asserted.

Every patch runs even when an earlier one failed, so a release that moved three anchors reports exactly three patches. Then the gate: no brand terms left in code or assets, every patch asserted, every patched module parses. [patching.md](patching.md) has the details.

## build

[`stages/build.js`](../tools/fork/stages/build.js) compiles the customized tree into one self-contained binary with `bun build --compile --bytecode`. Every file the code reads at runtime is embedded at the same `/$bunfs/root/...` path upstream's binary uses, so the binary reads nothing from the checkout and runs from any directory.

Two details took a while to find:

- **Bytecode.** The first builds parsed the whole program from source at every start, about 900 ms before `--version` answered. Upstream's binary ships bytecode and answers in about 10 ms. The fork's build now compiles ESM to bytecode and starts in about 50 ms, and verify fails any build that takes 300 ms or more.
- **`import.meta.require`.** Bun's bundler follows `require(` but not `import.meta.require(`. Left alone, about 235 modules loaded from disk as a second module graph with its own copies of every singleton, which showed up as missing skills and hangs at startup. The build rewrites the call on its staging copy.

The build id is a hash of the upstream tree, everything under `customize/` and `tools/`, the overlay if there is one, and the Bun version. An unchanged fork never rebuilds, and any edit or Bun upgrade gets a new id. `--version` prints it: `2.1.337 (Meowcode a2ba8ae4)`.

## verify

[`stages/verify.js`](../tools/fork/stages/verify.js) checks the exact binary that will be installed:

| Check | What it proves |
|---|---|
| version | `--version` names the release and this build |
| startup | median of three `--version` runs under 300 ms, so the bytecode is there |
| help | `--help` works |
| no-login | a print-mode run with an empty config asks for `/login`, so the app boots |
| contained | no checkout or store path appears inside the binary |
| tui | the interface renders under a pty: banner and prompt |
| visual | the mascot is drawn in the pink-to-purple gradient (upstream's is orange) and neither "Claude Code" nor "Clawd" is anywhere on screen |
| cat | the living cat is on the first screen, in the gradient |
| tests | the whole suite, against the tree this binary was built from |

The screen checks run the binary in a throwaway config with onboarding done and nobody logged in, so what it shows can't depend on your settings. The test run gets a clean environment and an 8 GB memory cap in a systemd scope, so a runaway test fails verify instead of waking the system's OOM killer. More in [testing.md](testing.md).

## install

[`stages/install.js`](../tools/fork/stages/install.js) points `~/.local/share/meowcode/meowcode-current` at the verified build with an atomic symlink flip. Open sessions keep the binary they started with; new ones get the new build. The current build and the two before it are kept, so `bun fork rollback` is the same flip in the other direction.

Then `src/` is replaced with the customized tree. Anything you had edited there that generation would not reproduce is saved as a diff under the store's `drift/` folder first. `bun fork diff` shows those edits at any time, and `bun fork dev` runs `src/` from source.

## repair, for maintainers

When customize fails during an update in a clone with `git config meowcode.maintainer true`, [`stages/repair.js`](../tools/fork/stages/repair.js) does what a person would. A headless agent running on the installed build gets the failure, the new tree and the upstream diff, and edits only `customize/` until customize passes. Then customize, build, verify and the drill run on the fix, and a second agent that didn't write it reviews it against each patch's stated intent. Only then does the pipeline commit it, in the repo's commit style. Anything short of that restores `customize/` and saves the attempt as a diff. A plain clone never runs this step, and `MEOWCODE_REPAIR=off` turns it off everywhere.

## The store

`~/.local/share/meowcode/fork/` is a cache; deleting it costs time and nothing else. `MEOWCODE_FORK_STORE` moves it.

| Folder | Holds |
|---|---|
| `releases/` | verified upstream binaries |
| `trees/` | extracted, un-minified and named trees, with their indexes |
| `work/` | customized trees, one per build id |
| `builds/` | installed builds; `meowcode-current` points at one |
| `llm-cache/` | naming answers, keyed by the prompt's hash |
| `notes/` | upstream's changelog and the release summaries `/update` shows |
| `drift/` | saved edits from `src/` |

`bun fork gc` lists what nothing needs any more, and `bun fork gc --apply` deletes it.

## Why 2.1.337

From 2.1.339 on, upstream's binaries are built with Bun's `--aot` flag: the program is native machine code and the `.bun` section's JavaScript records are empty. (2.1.338 was never published.) There is nothing left to extract, name or patch, so the pipeline is pinned to 2.1.337, the last release with JavaScript, and `bun fork update` with no version stops at the AOT check.

[`experiments/2026-12-09-aot-upstream-options.md`](experiments/2026-12-09-aot-upstream-options.md) is the investigation: what the AOT binary still exposes, sandbox probes of every injection route, and a ranked list of options. [`experiments/2026-12-09-native-sandwich.md`](experiments/2026-12-09-native-sandwich.md) sketches a different direction, where Meowcode becomes the terminal, network and system layer around a sealed upstream. Neither is built yet.
