# Source map

How the generated `src/` is laid out (`bun fork update` writes it; see README.md).
Identifier, file and folder names were recovered by LLMs from the code, its strings
and its usage, and are carried from release to release: good guides, not ground
truth. `src/.chunks.json` maps each file back to the upstream chunk it came from.

## Where to start

| You want | Look at |
|---|---|
| Process entry | `src/cli`, which imports `cell-segmenter.js` first, then `app/cli/cli-arguments.js`, `app/state/working-directory.js`, ... |
| CLI flags and subcommands (commander setup) | `app/startup/cli-startup.js` |
| Startup sequence | `app/startup/` (`startup-initialization.js`, `startup-context.js`) |
| Main program module (huge) | `app/meowcode.js` |
| Core engine: plugins, hooks, skills registry, shared runtime (9 MB) | `meowcode-engine.js` |
| Interactive session UI (the REPL screen) | `ui/screens/main-session.js` |
| Message rendering | `ui/components/messages/message-renderer.js` |
| Tool framework (definitions, names, schemas) | `tools/framework/` |
| A specific tool | `tools/bash/`, `tools/file-read/`, `tools/edit/`, `tools/web-fetch/`, `tools/powershell/`, ... |
| Model API client | `services/api/gateway/gateway.js`, model list in `services/api/model-catalog/` |
| MCP | `services/mcp/` (`connection/client-connection.js`, `server/`, `protocol/`, ...) |
| Terminal renderer (Ink fork) | `ink/renderer/` (`terminal-renderer.js`, `renderer.js`); upstream parts in `vendor/ink/` |
| Settings | `settings/store/settings-manager.js`, managed/remote policy in `settings/policy/` |
| Hooks | `hooks/hook-runner.js`, `hooks/hooks-worker.js` |
| Theme colours | `ui/theme/terminal-colors.js` |
| Your mods | `customize/` in the repo: patches, rebrand rules, and the added files (`meow-mascot.js`, `cell-segmenter.js`, `meow-current.js`, `meow-scrim.js`, `meow-update.js`, `meow-yolo.js`, `meow-yolo-gate.js`, `meow-subagent-guide.js` with its generated `meow-subagent-models.js` and hand-kept `meow-subagent-measured.js`, `meow-subagent-lint.js`, `meow-subagent-briefing.js`, `meow-subagent-settings.js`, `meow-turn-effort.js`, `meow-send-effort.js`, `meow-subagent-footer.js`, `meow-route.js`, `meow-subagent-log.js`, `commands/update-command.js`, `commands/route-command.js`, `commands/subagents-command.js`, copied to the src/ root) |

## Directories

Each top-level directory is split into feature subfolders (at most ~20 files
each); general files sit at the top of their directory.

| Dir | Files | Subfolders |
|---|---:|---|
| `agent/` | 267 | conversation, context, memory, subagents, teams, workflows, tasks, background-jobs, permissions, models, coordinator, messaging, mailbox, remote, scheduling, suggestions, artifacts (access, comments, publish, prompts), ... |
| `app/` | 104 | startup, initialization, cli, state, runtime, build, update, relaunch, shutdown, exit, remote, background |
| `commands/` | 112 | one folder per command family: session, settings, model, plugins, mcp, remote-control, github, install-update, usage, ultrareview, ... |
| `config/` | 61 | feature-flags (incl. the codenamed violin/wood flags), permissions, policy, environment, security, cli, artifacts |
| `git/` | 37 | repository, worktree, forge, pull-request, trust, config |
| `hooks/` | 41 | tool-use, session, permissions, device, elicitation, config, git, plugins |
| `ink/` | 49 | renderer, terminal, components, input, stdin, ansi, buffer, content |
| `platform/` | 131 | terminal, windows, environment, process, filesystem, chrome, device, desktop, native-install, sandbox, remote-control, self-hosted-runner, ... |
| `plugins/` | 72 | registry, loader, marketplace, install, installed, discovery, policy, builtin, eval, sync, ... |
| `services/` | ~400 | `api/` (gateway, transport, providers, model-catalog, model-fallback, artifact, ...), `mcp/`, `auth/` (oauth, tokens, login, storage, ...), `telemetry/`, `artifacts/`, `bridge/`, `daemon/`, `remote-control/`, `sync/`, and small single-purpose services (lsp, teleport, voice, promo, changelog, ...) |
| `sessions/` | 128 | state, transcript, lifecycle, resume, storage, remote, bridge, inbox, identity, peer-messaging, retention, ... |
| `settings/` | 49 | store, sources, policy, remote, consent, editors, validation, auto-mode |
| `skills/` | 63 | invocation, authoring, bundled (embedded skill assets), claude-api, sync, scheduling, doctor, workflow, ... |
| `tools/` | 142 | framework plus one folder per tool or tool family |
| `ui/` | 255 | `screens/`, `components/` (~25 feature folders), `hooks/`, `theme/` |
| `utils/` | 117 | text, filesystem, concurrency, markup, ids, network, security, process, formatting, ... |
| `vendor/` | ~115 | bundled npm packages, one dir per package (react, zod, ajv, aws-sdk, opentelemetry, mcp-sdk, highlight-js, mermaid, chart-js, ...) |
| `assets/` | 221 | embedded data files (skill/README markdown, templates, fonts), mostly zstd-compressed; loaded by absolute path |

## Things at the src/ root, on purpose

- Modules that resolve files relative to their own location, so moving them
  would change what those paths resolve to: `meowcode-engine.js`, `query.js`,
  `ripgrep-search.js`, `browser-opener.js`, `hook-module-loader.js`, and the
  built-in plugin sources that pass `import.meta.dir` as their plugin folder
  (`about-card.js`, `agents-md-plugin.js`, `mermaid-renderer.js`,
  `meow-cooking-animation.js`, `responsive-mode.js`, `spinner-tips.js`,
  `claude-test-plugin.js`).
- Native addons with their loaders (`audio-capture.*`, `clipboard-napi.*`),
  and the two `*.mjs` eval-report scripts that
  `skills/claude-api/skill-prompt.js` bundles as skill files.

## Reading the code

- React components are compiled by the React Compiler: `let $ = c(13)` is the
  memo cache and `if ($[0] !== x)` blocks are memoisation, not logic.
- `export { foo as Lge }` means the export kept its original minified name
  because some caller reaches it through a lazy loader we could not trace
  (e.g. `load: () => import(...)` command thunks).
- About 0.4% of bindings are still minified (1-3 letters).
- Some files are very large (`meowcode-engine.js` 9 MB,
  `ui/screens/main-session.js` 3.8 MB): use Go to Symbol (Ctrl+Shift+O)
  rather than scrolling.
- Don't format files: output must stay pure ASCII. `bun fork check` runs the
  brand and patch gate on src/, `bun fork dev` runs it from source.
- src/ is generated: edits there don't survive an update (`bun fork diff`
  shows them). Lasting changes go in `customize/`; file layout comes from the
  `upstream` branch.
