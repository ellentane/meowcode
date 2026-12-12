# Using Meowcode

Once `bun fork update 2.1.337` has finished and the launcher is on your `PATH`, `meowcode` starts it. Everything upstream does still works, and the commands below are what Meowcode adds.

## Where things live

| Path | What |
|---|---|
| `~/.local/share/meowcode/meowcode-current` | a symlink to the installed build |
| `~/.local/share/meowcode/config` | settings, sessions, the cat's `pet.json`, logs (the launcher sets `CLAUDE_CONFIG_DIR` to it) |
| `~/.local/share/meowcode/fork/` | the pipeline's store, a cache ([pipeline.md](pipeline.md#the-store)) |
| `~/.local/share/meowcode/overlay` | private patches, if you have any ([patching.md](patching.md#private-patches-the-overlay)) |
| `src/` in the clone | the readable tree the installed build came from |

The separate config directory keeps Meowcode's settings and sessions out of a stock install's `~/.claude`. Set `CLAUDE_CONFIG_DIR` yourself to use another one.

## Yolo mode

<p align="center"><img src="assets/yolo-guard.svg" alt="In yolo mode, the model runs rm -rf ./build ~ ; the guard refuses it because it would delete the home directory, and the model then removes only the build folder" width="760"></p>

Yolo mode is upstream's bypass-permissions mode under a new name: nothing asks, and no model judges anything. Shift+Tab cycles to it, and `"permissions": {"defaultMode": "bypassPermissions"}` in settings makes it the default.

Shell commands go through one guard, [`meow-yolo.js`](../customize/added/src/meow-yolo.js). It reads a command the way the shell would: split at `;`, `&&`, `||`, pipes and subshells, through `sudo`, `env`, `bash -c` and `eval`, into scripts the command runs with `bash`, `sh`, `source` or `./`, including one it wrote a moment earlier, and following `cd`. It refuses only what would wreck the machine or the work on it:

- a recursive delete, chmod, chown or move of `/`, a system directory, your home or anything directly in it, the session's directory or anything above it, or a git repository outside the temp directories;
- writing to a disk device, making a filesystem, wiping or repartitioning a disk;
- overwriting `/boot`, `/efi`, or the account and mount tables in `/etc`;
- a fork bomb, or `kill -9 -1`.

Anything else runs. A refused command goes back to the model with the reason, and as the screenshot shows, the model usually just does the job properly. Upstream's own hard stops, such as deny rules and the sandbox, still apply. The guard does not see what Python or Node code does, and it doesn't watch the Write and Edit tools. It catches a slip, and it is no sandbox.

## Commands inside Meowcode

| Command | What it does |
|---|---|
| `/update` | shows upstream's release notes since your build, with a short model-written summary first, then rebuilds and installs in the background while a chat message follows each stage |
| `/update now`, `status`, `rollback`, `log` | update without the review, or do what they say |
| `/restart` | restarts the session on the newest installed build and keeps the conversation |
| `/rewind last` | removes only the latest assistant reply, keeping your request and your files |
| `/cat ...` | the cat: `pet`, `play`, `treat`, `name`, `nap`, `wake`, `come`, `off`, `on` ([cat.md](cat.md)) |
| `/subagents stats` | what the subagents ran on, how long it took and what it cost ([subagents.md](subagents.md#the-log)) |
| `/route stats`, `/route audit` | the effort router's log and audits ([subagents.md](subagents.md#the-effort-router)) |
| `/openai ...`, `/gemini ...` | sign in to GPT and Gemini models ([providers](providers/README.md)) |

The statusline starts with `⬆ <version> /update` when a newer release exists, `⟳ 3/6 customize` while one is building and `⟳ 1/2 names` during a naming pass. Open sessions keep their binary until `/restart`, and new sessions get the new one.

Because the fork is pinned to 2.1.337, the statusline will still point at newer releases, and `/update` on one of them stops at the AOT check. `bun fork skip <version>` stops the statusline from showing that release.

## Rows in `/config`

| Row | Values | Default |
|---|---|---|
| Cat | off, calm, adaptive, lively | adaptive |
| Subagent max model | off, haiku, sonnet, opus, fable | off |
| Subagent max effort | off, low, medium, high, xhigh | off |
| Subagent prompt check | on, warn only, off | on |
| Effort router | off, shadow, on | off |
| Router model | haiku-low, haiku-medium, haiku-high, sonnet-low, sonnet-medium | haiku-high |
| Router timing | step, points | points |
| Router transcript rows | on, off | on |
| Subagent providers | default, none, openai, google, openai + google | default |
| Foreign classifier model | haiku, sonnet, opus, fable | haiku |
| Foreign models in auto mode | yolo, classifier | yolo |

The last three only matter once GPT or Gemini is signed in. The router's monthly budgets (`routerBudget`, default $20, and `routerAuditBudget`, default $5) have no row; set them by hand in `.claude.json` in the config directory.

## `bun fork`

Run these from the clone.

| Command | What it does |
|---|---|
| `bun fork status` | the installed build, the latest release, what is running |
| `bun fork update <version>` | fetch, name, customize, build, verify, install |
| `bun fork rollback` | back to the previous build, instantly |
| `bun fork build` | customize, build, verify and drill the current tree without installing |
| `bun fork drill` | move every file the fork touches and check it still builds and starts |
| `bun fork dev [args]` | run `src/` from source |
| `bun fork diff` | edits in `src/` the pipeline would not reproduce |
| `bun fork check` | the brand gate, on `src/` |
| `bun fork notes [<from> <to>]` | upstream's changelog between two releases |
| `bun fork skip <version>` | stop offering a release |
| `bun fork names <version>` | only the naming stage |
| `bun fork gc [--apply]` | list, or delete, what the store no longer needs |
| `bun fork doctor` | checks the launcher, the current build, ripgrep and the store |

## Environment variables

| Variable | Effect |
|---|---|
| `CLAUDE_CONFIG_DIR` | the config directory; the launcher defaults it to `~/.local/share/meowcode/config` |
| `MEOWCODE_CAT=off` | no cat for this run |
| `MEOWCODE_OVERLAY` | the overlay directory; `off` or empty for none |
| `MEOWCODE_FORK_STORE` | where the store lives |
| `MEOWCODE_NAMES=off` | no background naming pass after an update |
| `MEOWCODE_REPAIR=off` | no automatic repair, in a maintainer's clone |
| `MEOWCODE_SRC`, `MEOWCODE_BIN` | the tree and the binary the tests run against ([testing.md](testing.md)) |

## Worth knowing

- Never run a formatter over a tree. Bun reads `// @bun` files as Latin-1, so every module has to stay pure ASCII.
- Upstream's `DEBUG=*` logs contain a live OAuth token. Don't leave them lying around, and if one was kept, run `/login` again to rotate it.
- Upstream's self-updater is disabled in code. A Meowcode build only ever changes through `bun fork update` or `/update`.
