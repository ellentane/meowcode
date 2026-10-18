# meowcode-src

Meowcode is upstream's CLI with the fork's changes replayed on every release: a rebrand, the pink
cat and pastel themes, a few fixes, and `/update`. This repo holds only those changes and the
tooling that applies them. The program's source (`src/`) is generated.

```
customize/            the fork itself
  rebrand.js            brand rules: phrases, words (string/comment text only), renames
  rebrand-exact.js      whole-literal swaps (docs links, brand spellings in prose)
  patches/NN-*.js       anchored patches: apply + assert, run in order after the rebrand
  added/src/            files the fork adds (mascot, cell segmenter, /update and its dialog, yolo mode)
tools/fork/           the pipeline (`bun fork ...`)
tools/deminify/       the naming toolchain it reuses (index, plan, apply, exports, move, name)
test/                 tests, run against the generated tree
scripts/pty-harness.py  runs the TUI under a pty and dumps the screen (text or coloured cells)
src/                  GENERATED, not tracked: the readable tree the installed build came from
```

## Everyday use

```
bun fork status          what is installed, what is latest, what is running
bun fork notes           what changed upstream since the installed release, with a summary
bun fork update          newest release: fetch, name, customize, build, verify, install
bun fork rollback        back to the previous build (instant)
bun fork doctor          launcher, current binary, store
```

Inside Meowcode, `/update` first shows what is new: upstream's release notes from the installed
release up to the newest one, in a popup over the faded session. A summary written by a model
comes first (cached per range of notes; written as soon as the statusline sees a new release, so
the popup usually opens at once), then what is worth knowing, then every note by kind, and last
the ones about other surfaces (VS Code, Windows, the web). Update builds and installs that
release in the background; a chat message with the cat follows it stage by stage and a second one
says how it ended. Skip leaves that release out of the statusline until a newer one comes. When
an update is installed, `/restart` restarts the session on it and keeps the conversation.

`/update now` updates without the review; `/update status`, `/update rollback` and `/update log`
do what they say. The statusline starts with `⬆ <version> /update` when a newer release exists (it
checks hourly, in the background, a few bytes), `⟳ 3/6 customize` while one is building and
`⟳ 1/2 names` during the naming pass. An update stops a naming pass that is still running (its
answers are cached). Open sessions keep their binary until `/restart`; new sessions get the new one.

## Yolo mode

Upstream's bypass-permissions mode, renamed (the footer shows `⏵⏵ yolo mode on`; set it as the
default with `"permissions": {"defaultMode": "bypassPermissions"}` in settings). Nothing asks and
no model judges anything. Shell commands (Bash, Monitor) go through a guard,
`customize/added/src/meow-yolo.js`. It reads the command the way the shell would: through sudo, env,
`bash -c`, eval, heredocs fed to a shell and scripts run with bash, sh, source or `./`, including
one written earlier in the same command, and it follows cd. It refuses only what would wreck the
machine:
- recursive deletes, chmod/chown or moves of `/`, system directories, your home or anything
  directly in it, the session's directory or anything above it, or a git repository outside
  the temp directories;
- writes to disk devices, mkfs, wipefs and repartitioning;
- fork bombs and `kill -9 -1`.

A refused command comes back to the model with the reason. Upstream's own dangerous-removal
question, which bypass mode would still stop to ask, is answered by the guard instead. Other
upstream hard stops (sandbox and peer-isolation restrictions, deny and ask rules) stay. The guard
does not see what Python or Node code does, nor the Write and Edit tools.

## How a release becomes a build

1. **fetch**: the release binary, verified against upstream's signed manifest (pinned key). If
   stock `claude` already downloaded that version (`~/.local/share/claude/versions/<v>`), its
   copy is used when it matches the signed checksum; otherwise curl resumes until done.
2. **names**: extract the modules, unminify, make every module specifier relative. Then name the
   code by matching it against the previous release's named tree (the head of the `upstream`
   branch) and carrying names across. Statements pair when their name-free shape is the same,
   when they sit between paired neighbours, or, for large ones (a vendored library upgrade),
   when their tokens are clearly most alike. Files go where the code they carry used to live:
   a location goes to the new file holding most of the old file's code and of what its
   importers used, so when upstream splits a chunk the path stays with the half that is really
   it. A file with no old location is named after its most imported export
   (`find-git-repository-root.js`), next to the code it belongs with. The result is committed
   to `upstream`: one commit per release, pristine (no fork changes), so
   `git diff upstream~1 upstream` is the readable upstream changelog. Bindings nothing matched
   keep their minified names; `bun fork names` fills them in with an LLM in the background
   (2.1.301: 22,521 bindings, about $5 of Haiku). Its answers are cached and import cycles are
   named in a fixed order, so the same release always gets the same prompts: a rerun (after a
   placement fix, say) replays the cache for free, and the `fake:` model checks that without
   any model.
   Every babel pass runs on all cores, largest modules first; a release carries in about a
   minute and a half.
3. **customize**: rebrand (code, then text and zstd assets), copy `added/`, run every patch and
   its assert. Gates: no brand terms left anywhere, every patch asserted, patched modules parse.
4. **build**: one self-contained binary. Every file the code reads at runtime is embedded at the
   `/$bunfs/root/...` path upstream's binary uses, so nothing is read from the checkout and the
   binary runs from anywhere. `--version` names the build: `2.1.296 (Meowcode 3319a807)`.
5. **verify** that exact binary: version, help, boots without login, no checkout or store path
   inside, TUI renders, the mascot is drawn in the pink/purple gradient and no upstream brand is
   on screen, tests pass against the tree it was built from. The TUI runs against a throwaway
   config (onboarding done, its folder trusted, logged out), never yours.
6. **install**: `~/.local/share/meowcode/meowcode-current` (what the `meowcode` launcher runs)
   is pointed at it with an atomic symlink flip. The last three builds stay for rollback.
   `src/` is regenerated; anything you had edited there that generation does not reproduce is
   saved under `~/.local/share/meowcode/fork/drift/` first.

A build id hashes the upstream tree, everything under `customize/` and `tools/`, and the Bun
version, so an unchanged fork is never rebuilt and every edit or Bun upgrade gets a new id.

## Changing the fork

Edit `customize/`, then `bun fork build` (customize + build + verify, then the drill; no
install), then `bun fork update <version> --force` to install it. Experiments in `src/` are fine
(`bun fork dev` runs it from source, `bun fork diff` shows your edits), but only `customize/`
survives the next update.

Writing a patch: export `{ id, description, apply(tree), assert(tree) }` (either may be async).
Anchor on what upstream keeps (string literals, property keys, structure: see
`functionContaining` in `tools/fork/lib/patch.js`) rather than on binding names, which come
from naming and can change between releases. Never on a path alone: the carry decides where
files live and upstream re-chunks its bundle, so find the file with `fileWith(tree, needle,
lastPath)`, and import an added file with `specifier(file, "meow-mascot.js")`, never a
hand-written `../../`. Added files import upstream modules by path too; customize finds a moved
one by the names imported from it. `apply` must be idempotent and `assert` must hold after it.
A release that moves an anchor fails that one patch with a precise message; the others still
run.

`bun fork drill` (part of `bun fork build`) proves it: on a copy of the current tree it moves
every file a patch edits or an added file imports to another directory, rewriting every
reference, and the copy must still customize, compile and start. The patches before this rule
failed it seven times over.

Not carried over from the old fork, on purpose: the patch that rewrote the safety-classifier
messages the model sees, the change that hid classifier stops from the model, and the learned
map's edits to the auto-mode classifier's instructions. The status-page URL is kept (blanking it
broke an error message), and functional strings that only look like branding (policy registry
keys, package ids, folder names) are left alone.

## The store

`~/.local/share/meowcode/fork/` is a cache; deleting it only costs time.
`releases/` verified upstream binaries, `trees/` extracted and named trees with their indexes,
`work/` customized trees, `builds/` installed builds, `llm-cache/` naming answers, `notes/`
upstream's changelog and the release summaries, `drift/` saved `src/` edits, `state.json` (read
by `/update` and the statusline), `update.log`.
`bun fork gc` lists what is no longer needed; `bun fork gc --apply` deletes it.

## Notes

- Never run prettier (or any reformatter) across a tree: Bun reads `// @bun` files as Latin-1,
  so every module must stay pure ASCII. The patch helpers refuse to write non-ASCII into them.
- `DEBUG=*` logs contain a live OAuth token. Never leave them lying around; shred them, and if
  one persisted, `/login` again to rotate.
- Upstream's own self-updater is disabled in code (patch 43); updates only come from here.
  Upstream's `/restart` is switched on and relaunches `meowcode-current` (patch 44), so it lands
  on the newest installed build, as upstream's lands on its newest installed version.
- The faded screen behind `/update`'s popup is a pass over each finished frame in the renderer
  (patch 45, `meow-scrim.js`): only rows still in the terminal are touched, and a frame drawn
  with it is never reused as the base of the next one.
- The build rewrites `import.meta.require(` to `require(` on its staging copy: the bundler only
  follows the latter, and without it ~235 modules load from disk as a second module graph with
  duplicate singletons (missing skills, startup hangs).
- Text assets (`.md`, `.txt`, `.mjs`) are static text imports. Upstream's bundle returned their
  text; a runtime require from disk returns rendered HTML or a module object instead.
- The TUI needs `Bun.ant.CellSegmenter`, which stock Bun lacks; `customize/added/src/cell-segmenter.js`
  supplies it.
- Upstream's own Bun doubles as ripgrep, bfs, ugrep and apply-seccomp, and its code re-runs the
  binary under those names. Stock Bun can't, so patch 34 takes upstream's non-native paths:
  Glob and Grep tools, the system's `find`/`grep`, and ripgrep from PATH (`bun fork doctor`
  checks that `rg` is installed).
