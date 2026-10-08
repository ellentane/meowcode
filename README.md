# meowcode-src — meowcode 2.1.288 as an editable source project

Checkout layout:

- `src/` — 2,396 modules, entry `src/cli`. `/$bunfs/` references are
  rewritten to this checkout's absolute path (Bun mis-resolves
  `$`-containing paths on disk). Deminified (2026-10-08): the former
  `chunk-xxxxxxxx.js` files live under descriptive paths (`agent/`, `ui/`,
  `tools/`, `services/`, `ink/`, `vendor/<package>/`, ...) with recovered
  identifier names; `tools/deminify/chunk-map.json` maps old chunk names to
  new files. Chunks that resolve files relative to themselves
  (`import.meta.dirname`) stay directly in `src/`.
- `tools/deminify/` — the pipeline that did it, with its own README and
  verification gates (`verify.sh`). Re-run after changing `src/`:
  `bun tools/deminify/index.js && tools/deminify/verify.sh <name>`.
- `scripts/setup.py` — run after checkout or after moving the directory.
  Rewrites all `/$bunfs/` references to this checkout's path (160,217 in
  2,000 files). Relocation-safe, idempotent.
- `scripts/build.py` — `--compile` mints a standalone binary via
  `bun build` (rewrites `import.meta.require(` to `require(` on a build
  copy so the bundler follows them statically; see diagnosis below).
- `package.json` — `bun install` provides ajv/ajv-formats. Run with
  `bun src/cli` or `bun run src/$bunfs/root/cli`.

## Status (2026-10-06)

- Edit + run from source: WORKS. `--version`, live `-p`, full startup.
- `bun build --compile`: WORKS via `scripts/build.py`. Root cause of the
  old stall was `import.meta.require()` (see below). Build with:
      python3 scripts/build.py --compile     # -> build/meowcode
  Verified at parity with the source run: `--version`, `--help` (byte
  identical), `-p` with no credentials, unknown-flag path, and 39 bundled
  + 1 builtin plugin skill. Deterministic across runs; the binary is
  self-contained (runs with `src/` renamed away). Also verified live with
  real credentials: a plain `-p` turn and a tool-using `-p` turn both
  match the source run.
- Mascot: a pink-purple cat, in `src/meow-mascot.js` (readable, not
  minified). `Mascot` in `src/ui/components/footer-suggestions.js` and the onboarding scene
  `MeowWelcome2` in `src/ui/components/meow-welcome.js` delegate to it. Default `clawd_body` is
  `rgb(226,112,214)` (`ansi:magentaBright` on the ANSI themes); the
  gradient, shimmer and blink derive from that colour, so custom themes
  still apply, and reduced motion turns the animation off.
  On terminals that draw sextants themselves (kitty, ghostty, foot,
  WezTerm, Windows Terminal) the cat is pixel art on an 18x9 sextant grid
  with triangular ears and a tail; elsewhere it falls back to the original
  quadrant art. `MEOW_MASCOT_STYLE=sextant|quadrant` overrides the check.
  Idle fidgets: blink, tail swish, look around. The cooking scene
  for the mods guide (`src/meow-cooking-animation.js`) has the cat redrawn as both pixel
  grid and SVG. Tests: `bun test test/meow-mascot.test.js` (every pose and
  turn frame is exactly 9x3). The harness needs pyte:
  `uv run --with pyte python3 scripts/pty-harness.py ... -- bun src/cli`.
- Interactive TUI: WORKS. The renderer needs a native `Bun.ant.CellSegmenter`
  that stock Bun lacks; `src/cell-segmenter.js` supplies a JS implementation
  (imported first in `src/cli`, bundled into the binary). See HANDOFF.md for
  the contract, `bun test test/cell-segmenter.test.js` for unit tests, and
  `scripts/pty-harness.py` to run the TUI under a pty (it answers the startup
  capability queries and dumps the painted screen via pyte).
- Minting new binaries: `scripts/build.py --compile` is the route.
  Deterministic across runs; the binary is self-contained (runs with
  `src/` renamed away).
- Never run prettier across the tree: it corrupts escape sequences
  (found `±` injected into what is now `src/utils/async-signal.js`). Root cause
  (found during deminify): Bun reads `// @bun` files as Latin-1, and the
  formatter decoded the identifier escape `espa\u{f1}ol` to UTF-8 `ñ`.
  Any reformatter must keep output pure ASCII; see `tools/deminify`.
- Hygiene: DEBUG=* logs contain a live OAuth token. Never leave debug logs
  lying around; shred them immediately, and if any persisted, re-run /login
  to rotate.

## Recompile diagnosis (2026-10-06, RESOLVED)

Root cause: the tree loads 235 of its modules with

    import.meta.require("<abs path>/src/chunk-xxxx.js")

472 call sites, all literal paths, in 98 files. `bun build` does not
statically follow `import.meta.require()`, so those modules were omitted
from the bundle and required from DISK at runtime. The program then ran
across two module graphs — the bundled one and a disk-loaded one — so
singletons existed twice: 23 modules were both bundled and runtime-required,
and 212 more were runtime-required only, each dragging in its own copy of
shared chunks.

Consequences: skills registered into one registry instance while
`getSkills()` read the other (31 bundled skills instead of 39, 0 builtin
plugin skills instead of 1), and startup promises awaited on the wrong
instance never settled — the silent exit / hang right after
`[STARTUP] Loading commands and agents...`.

The original binary was unaffected because those paths were
`/$bunfs/root/...`, resolved inside Bun's own embedded module registry,
i.e. the same graph as everything else. Extraction rewrote them to disk
paths, which only diverge once you bundle.

Fix (`scripts/build.py`): on a COPY of `src/`, rewrite
`import.meta.require(` -> `require(`. The bundler follows literal
`require()` statically, and CommonJS preserves the original semantics —
synchronous, lazy, and one shared instance. The copy also has its absolute
path references repointed at itself. `src/` is left untouched so
`bun src/cli` keeps working (bare `require` is unavailable in ESM).

Effect: 1,830 -> 2,159 bundled modules; stall gone.
