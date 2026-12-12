# Naming the code

A release arrives as 4,235 minified modules where nearly every variable is called something like `Yz`, `qWr` or `$ge`. Meowcode's tree has names like `startAgentRun` and `buildAgentToolDescription`, and folders like `agent/subagents/` and `ui/screens/`. None of those came with the release.

The numbers for 2.1.337, the release the fork is pinned to:

| | |
|---|---|
| modules named | 4,235 (plus 251 assets and addons, placed but not renamed) |
| binding names in the committed map | 892,059 |
| exports renamed to match | 47,774 (3,411 kept, because something loads them by their old name) |
| bindings the release's carry-over couldn't name | 174,050 |
| of those, named by a model | all but 3 |
| model cost of that pass | about $42, on Claude Haiku |
| size of the names map | 13.4 MB, no code |
| time to replay the map in a fresh clone | about 3 minutes |

## Renaming without breaking anything

Everything rests on one capability: renaming a binding everywhere it occurs without changing what the program does. [`tools/deminify/model.js`](../tools/deminify/model.js) resolves every occurrence of every name once, then renames by editing the recorded nodes. Each rename passes three capture checks first: a clash in the same scope, an inner binding that would shadow it, and an outer or global name it would capture. On a conflict the new name gets a numeric suffix.

Two fingerprints guard the result. Every string literal and every property name in a file must come out exactly as it went in, because a rename that touched either would change behaviour. Before the renamer was trusted, a stress run renamed 490,000 bindings to a pool of ten names, which forces as many collisions as possible. The fingerprints held, the binary built, and a live tool-using turn worked.

## Carry-over: names travel by shape

Upstream re-minifies every release, so a function that was `Xd` last week is `Qp` this week, and its file may have moved too. Names can't be looked up by name. They are carried by the shape of the code instead, in [`tools/fork/names/`](../tools/fork/names/):

1. [`idx.js`](../tools/fork/names/idx.js) parses each module once and hashes every statement with its bound names numbered by first occurrence. Two statements that differ only in their minified names hash the same. A second hash also drops literal values, for code where a string changed.
2. [`match.js`](../tools/fork/names/match.js) pairs statements between the previous release's named tree and the new pristine one. Statements whose hash is unique in both trees pair first, and each new file learns which old files its code came from. Repeated hashes then pair inside those files. Changed statements pair by the binding they declare, by their position between already-paired neighbours, or, for large ones such as a vendored library upgrade, by their tokens.
3. Paired statements are aligned token by token: tokens unique in both as anchors, then Myers diff in the gaps. Every aligned bound token votes "this new binding is that old binding".
4. [`transfer.js`](../tools/fork/names/transfer.js) assigns bindings one to one, strongest votes first. A binding whose votes are split (under 75% for one answer) keeps its minified name rather than get a wrong one.

Files are placed the same way. A location goes to the new file that holds most of the old file's code and most of what its importers used, so when upstream splits a chunk in two, the path stays with the half that really is the old file. A file with no history is named after its most imported export in kebab case (`find-git-repository-root.js`) and goes next to the code it imports and is imported by.

A carry is deterministic and runs every babel pass on all cores, largest modules first. A release lands in about a minute and a half. The result is committed to the local `upstream` branch with no fork changes, so `git diff upstream~1 upstream` is upstream's own changelog, readable.

## The model pass

Whatever carry-over leaves unnamed is new code, and `bun fork names` asks a model about it in the background, at idle priority, after an update has installed.

[`tools/deminify/name.js`](../tools/deminify/name.js) prints each module with its unnamed bindings replaced by placeholders `_$1`, `_$2` and so on, cuts the text into windows at line boundaries, and asks for the placeholders defined in each window. Module-level names go first, in dependency order with leaves first, so a module is named after the modules it imports have their final export names. Locals follow, with every module-level name already settled.

A few rules keep the pass honest and cheap:

- Answers are cached by a hash of the model, schema and prompt, and import cycles are named in a fixed order, so the same release always produces the same prompts. A rerun costs nothing.
- A window whose answer skips some targets has those asked again in new windows of their own, up to three asks in all.
- The pass refuses to commit if a window failed or more than 2% of its targets are still unnamed. A handful the model never names usefully keep their minified names, and the commit says how many.
- A `fake:` model gives deterministic names with no network, which is how the tests check that naming is reproducible.

For 2.1.337, carrying from 2.1.330 left 174,050 bindings without a name, far more than usual (2.1.301 left 22,521). Claude Haiku named all but 3, for about $42. The commit on the `upstream` branch says so in its subject line: `3 of 174050 kept their minified names`.

## The names map

The `upstream` branch holds upstream's code, so it can never be published, and a fresh clone has nothing to carry names from. The names map is the way around that. [`tools/fork/names-maps/2.1.337.json`](../tools/fork/names-maps/2.1.337.json) records, for every file of the pristine release, where it goes in the named tree and what each of its bindings is called, and nothing else:

```
{"format":1,"version":"2.1.337","release":{...},"files":{
"<file in the pristine tree>":["<its path in the named tree>",[<names>]],
...
}}
```

The names list is run-length coded against the binding order babel's scope analysis gives: a string is the next binding's new name, and a number skips that many bindings that keep theirs. There are no literals, no code and no comments, only paths, identifiers and counts, and [`test/names-map.test.js`](../test/names-map.test.js) checks that every value has one of those shapes. One entry per line with keys in code-point order means that exporting the same tree twice writes the same bytes.

[`stages/names-map.js`](../tools/fork/stages/names-map.js) replays a map through the same apply, export-rename and move steps a carry uses. The replay is only as exact as the parse under it, so the four babel packages are pinned and the `tools/deminify` lockfile is committed: a newer babel could list bindings in a different order and every name after the first difference would land on the wrong binding.

The check is a tree hash. A clone of `main` with no `upstream` branch, given only the verified release, ran `bun fork names 2.1.337` in 183 seconds with no model call. The tree it committed has the same git tree hash as the LLM-named commit on the `upstream` branch that the map was exported from. The same check passed earlier in a clean `oven/bun:1.4.5` Debian container, where the full `bun fork update 2.1.337` took about 14 minutes and the test suite passed against the result.

## Reading the tree

[`STRUCTURE.md`](../STRUCTURE.md) maps the generated tree: where the entry point is, which file holds the REPL screen, where the tools live. Two things help when reading it:

- React components went through the React Compiler. `let $ = c(13)` is a memo cache and `if ($[0] !== x)` blocks are memoisation, with no logic of their own.
- An export like `export { renderFoo as Lge }` kept its minified export name because something reaches it through a lazy loader the index couldn't trace, such as a command's `load: () => import(...)`.

The names were proposed by models from the code, its strings and its usage. They are good guides, and some of them are wrong.
