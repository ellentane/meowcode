# Source map

How `src/` is laid out after deminifying (see `tools/deminify/README.md` for
how it was produced). Identifier and file names were recovered by LLMs from
the code, its strings and its usage: they are good guides, not ground truth.
`tools/deminify/chunk-map.json` maps every original `chunk-xxxxxxxx.js` name
to its file.

## Where to start

| You want | Look at |
|---|---|
| Process entry | `src/cli`, which imports `cell-segmenter.js` first, then `app/cli-arguments.js`, `app/working-directory.js`, ... |
| CLI flags and subcommands (commander setup) | `app/cli-startup.js` |
| Startup sequence | `app/startup-initialization.js`, `app/startup-context.js` |
| Main program module (huge) | `app/meowcode.js` |
| Core engine: plugins, hooks, skills registry, much shared runtime (9 MB) | `meowcode-engine.js` |
| Interactive session UI (the REPL screen) | `ui/screens/main-session.js` |
| Message rendering | `ui/components/message-renderer.js` |
| Tools the agent calls | `tools/` (`bash-tool.js`, `read-file.js`, `edit/`, `tool-definition.js`, `tool-names.js`, ...) |
| Model API client | `services/api/` (`gateway.js`, `served-model-catalog.js`) |
| MCP | `services/mcp/` (`client-connection.js`, ...) |
| Terminal renderer (Ink fork) | `ink/` (`terminal-renderer.js`, `renderer.js`), upstream parts in `vendor/ink/` |
| Theme colours | `ui/theme/` (`terminal-colors.js`) |
| Your mods | `meow-mascot.js`, `cell-segmenter.js` (hand-written, at the src/ root) |

## Directories

| Dir | Files | What lives there |
|---|---:|---|
| `agent/` | 266 | Conversation loop, prompts (`prompts/`), context (`context/`), memory, subagents and agent jobs |
| `app/` | 104 | Startup, CLI wiring, update checks, the main program module |
| `commands/` | 112 | Slash commands and CLI subcommands |
| `config/` | 61 | Keybindings, permission modes, env-var handling, schemas |
| `git/` | 37 | Repository checkout/vetting, worktrees, git env |
| `hooks/` | 39 | Hook runner, permission-prompt hooks, device hooks |
| `ink/` | 49 | Meowcode's terminal renderer, text input, layout |
| `platform/` | 130 | OS integration, native installer, self-hosted runner, secure storage |
| `plugins/` | 71 | Plugin system: marketplace, VM engine, eval, sync |
| `services/` | 413 | Subsystems, one subdir each: `api/`, `mcp/`, `auth/`, `telemetry/`, `artifacts/`, `remote-control/`, `teleport/`, `lsp/`, `voice/`, ... |
| `sessions/` | 128 | Session manager, resume/adopt, retention, transcript import |
| `settings/` | 48 | Settings manager, managed/remote policy, settings packs |
| `skills/` | 63 | Skill loading, import, search index, skill tools |
| `tools/` | 142 | Agent tool implementations, schemas, descriptions, permissions |
| `ui/` | 255 | `screens/`, `components/`, `hooks/`, `theme/` |
| `utils/` | 116 | Shared helpers (safe path IO, sanitisation, atomic writes, ...) |
| `vendor/` | 113 | Bundled npm packages, one dir per package (react, zod, ajv, aws-sdk, opentelemetry, mcp-sdk, lodash, ...) |
| `assets/` | 221 | Embedded data files (skill/README markdown, templates, fonts), mostly zstd-compressed; loaded by absolute path |

## Things at the src/ root, on purpose

- Modules that resolve files relative to their own location (plugin sources
  rooted at `import.meta.dir`, workers, `__dirname`, ripgrep via
  `import.meta.url`): `meowcode-engine.js`, `query.js`, `ripgrep-search.js`,
  `browser-opener.js`, `hook-module-loader.js`, `mcp-server-config.js`, the
  built-in plugin sources (`about-card.js`, `agents-md-plugin.js`,
  `mermaid-renderer.js`, `meow-cooking-animation.js`, `responsive-mode.js`,
  `spinner-tips.js`, `claude-test-plugin.js`). Moving them would change what
  those paths resolve to.
- Native addons and their loaders (`audio-capture.*`, `clipboard-napi.*`),
  third-party bundles shipped as files (`*.min.js`), the two `*.mjs`
  eval-report scripts that `skills/skill-prompt.js` bundles as skill files,
  and `src/src/plugins/functionHooks/hooks-worker/` (a worker loaded by
  absolute path).

## Reading the code

- React components are compiled by the React Compiler: `let $ = c(13)` is the
  memo cache and `if ($[0] !== x)` blocks are memoisation, not logic.
- `export { foo as Lge }` means the export kept its original minified name
  because some caller reaches it through a lazy loader we could not trace
  (e.g. `load: () => import(...)` command thunks).
- About 0.4% of bindings are still minified (1-3 letters).
- Some files are very large (`meowcode-engine.js` 9 MB, `ui/screens/main-session.js`
  3.8 MB): use Go to Symbol (Ctrl+Shift+O) rather than scrolling.
- Don't format files: output must stay pure ASCII. Check edits with
  `bun tools/deminify/check.js`, behaviour with `tools/deminify/verify.sh <name>`.
