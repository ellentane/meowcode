# tools/deminify — recover readable source from the minified tree

Turns Bun's minified chunks into readable, descriptively named code without
changing behaviour. An LLM only *proposes* names; every edit is made by
scope-aware tooling and checked by fingerprints and behavioural parity.

## Pipeline

| Phase | Script | What it does | LLM |
|---|---|---|---|
| 1 | `unminify.js` | Deterministic syntax cleanup: split sequences and multi-declarations, brace bodies, `&&`/`?:` statements -> `if`, `!0` -> `true`, `void 0` -> `undefined` | no |
| 2 | `index.js` | Cross-module symbol index: exports, imports, every `import.meta.require` / `import()` and which export names it reads (`nsuse.js`) | no |
| 4-5 | `name.js` | Names every binding (module level and local), modules in dependency order, leaves first, so imports already carry their final names | yes |
| 4-5 | `apply.js` | Writes the names as pure local renames (`export { renderFoo as Lge }`) | no |
| 4 | `exports.js` | Renames exports to their local names and respells them at every import and namespace read | no |
| 6 | `files.js` | `propose`/`refine`: a path per chunk; `apply`: move files, rewrite import paths, write `chunk-map.json` | yes |
| 6b | `layout.js` | Assets to `src/assets/`; root modules that only used the asset-reader fallback base move into the tree | no |
| 6c | `group.js` | Splits directories with more than 25 files into feature subfolders (`work/groups.json`) | yes |
| 6d | `consolidate.js` | Folds tiny or near-duplicate folders into existing ones (`work/consolidate.json`) | yes |
| any | `move.js` | Applies a `{old: new}` move list: rewrites absolute and relative references, updates `chunk-map.json`, prunes empty dirs | no |

Helpers: `model.js` (binding model + capture-safe rename), `plan.js` (the
deterministic order shared by `name.js` and `apply.js`), `llm.js` (agy and
Codex drivers with cache, retries, adaptive concurrency), `coverage.js`
(naming coverage, re-queue gaps), `run.sh` (supervisor that reruns `name.js`
until everything is named, surviving quota resets).

## Safety net

- **Renamer** (`model.js`): Babel scope analysis runs once on the unmodified
  AST; every rename is checked for the three capture cases (same-scope clash,
  inner shadowing, outer/global capture) and takes a numeric suffix if needed.
  Direct-`eval` scopes are frozen. Stress test (`stress.js`): 490k bindings
  renamed into a pool of 10 names, all gates pass.
- **Fingerprints** per file, before vs after: every string/template/regex
  constant, and every property name (member, object/class key, label).
- **ASCII**: Bun reads `// @bun` files as Latin-1, so output is escaped back to
  pure ASCII (`espa\u{f1}ol`). This is what broke the earlier prettier run
  (`±` = UTF-8 `ñ` read as Latin-1), not prettier's escapes.
- **Gates** (`verify.sh <name>`): `check.js` (parse, ASCII, every import and
  namespace read resolves), source parity and compiled-binary parity against
  `baseline/` (`parity.sh`: `--version`, `--help`, `-p` without login,
  unknown flag, startup registry counts, unit tests, TUI first screen).

## Running it

    bun index.js                       # after any change to src/
    ./run.sh                           # name everything (resumable, cached)
    bun coverage.js --requeue && ./run.sh --win 40000 --max-targets 100
    bun index.js && ls work/names | sed 's/\.json$//; s/__/\//g' \
      | INDEX_CHECKED=1 xargs -P 16 -n 40 bun apply.js
    ./verify.sh names
    bun index.js && bun exports.js && ./verify.sh exports
    bun files.js propose && bun files.js apply && bun index.js && ./verify.sh files

`verify.sh` builds its test binary from `build/tsrc-verify`, never
`build/tsrc`: a compiled binary reads text assets from its transformed tree
at runtime, so rebuilding `build/tsrc` from a changed `src/` breaks the
installed `build/meowcode` (this happened once during the deminify and was
repaired by regenerating `build/tsrc` from `main`).

`work/` (index, decisions, LLM cache and logs) is git-ignored; `work/names/`
holds every naming decision and is enough to replay the apply steps.

## LLM backends

- `claude:<model>` (used for grouping: `claude:claude-haiku-5-5`): Claude Code
  `claude -p --tools "" --effort low --json-schema`, prompt on stdin.
- `opencode:<provider/model>` (e.g. Zen's free `opencode/muse-spark-1.3-contributor-free`):
  stock `opencode run --agent plan`; Zen's free tier only answers OpenCode's
  own agents, so no custom agent and no `--pure`. JSON is parsed from text.

- `codex:<model>` (default `codex:gpt-6-luna`, low reasoning effort): prompt on
  stdin, `--output-schema`, `--ephemeral`, `--ignore-user-config`, read-only
  sandbox, empty jail dir as root. Luna answers reliably up to ~200 targets
  per call.
- agy (`gemini-3.8-flash-low` etc.): runs with a private `HOME`
  (`work/agyhome`) whose settings disable auto-approved tools and access
  outside the jail; the OAuth token is a symlink. Without that, agy explores
  the disk and the web on every call. The private settings also turn off
  `useG1Credits`.
