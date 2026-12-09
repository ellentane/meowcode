# Meowcode after upstream's switch to Bun `--aot`: options and a plan

Date: 2026-12-09. Status: research; the recommendation is not adopted yet (see `2026-12-09-native-sandwich.md`). Upstream releases examined: 2.1.337 (last with JS) and 2.1.340 (AOT, Bun v1.4.6).

## Summary

The source-patching pipeline cannot follow upstream past 2.1.337.

- No channel ships JS after 2.1.337.
- No runtime route reaches the compiled program's internals.
- The fork's current approach has no future: extract, un-minify and name, 61 shape-anchored patches, rebuild.

Upstream now ships a large, typed extension API: "mods", or function hooks. My sandbox probes show it is strong enough to carry most of the fork's value on the stock binary. The most important test is the providers one. A small mod rerouted only GPT-model requests to a local gateway, and they streamed live, while Claude requests went to Anthropic untouched.

Recommendation:

1. **Now:** freeze on the last JS release as a bridge, for weeks rather than months.
2. **Next:** rebuild Meowcode as three pieces that run on the stock upstream binary: a launcher, a mod pack, and a local provider gateway.
3. **Later:** turn `bun fork` from a source rebuilder into a release gate: contract diff, offline mod tests, then pin.

What is lost: most of the rebrand, the frame-level visuals, a few subagent-schema extras and some provider fine points. The table in section 3 lists them group by group.

The probe scripts and fixtures named below are kept in `docs/experiments/aot-probes/` (written `S/` below). Probe outputs, extracted assets and downloaded channel packages were not kept.

---

## 1. What AOT keeps and removes

### 1.1 The binary

`S/records.py` and `S/aot_proof.py` parse it.

| | 2.1.337 | 2.1.340 |
|---|---|---|
| `.bun` records | 4486, of which 4233 JS with source and 4231 with bytecode | 155, of which 5 JS: `cli`, `src/plugins/functionHooks/hooks-worker/hooks-worker.js`, `leak-scan-canary.js`, `audio-capture.js`, `clipboard-napi.js`. All 5 have 0 bytes of contents and bytecode. |
| Program | JS chunks plus JSC bytecode | A `BUNAOT01` image of 206.5 MB: 55.1 MB data (R) plus 150.0 MB machine code (R-X) |
| Symbols for compiled JS | n/a | None. `.symtab` has 2,522 runtime symbols and none in the AOT code range. |
| What survives as data | everything | About 150 assets (3.7 MB): embedded skills and docs, `hljs` and `chart.js` bundles, two `.node` addons, the string literal pool, and `claude-code.d.ts`, the 25k-line mod API contract (`S/assets-340/`). |

### 1.2 Sandbox probes

Every probe ran under `S/sbx/run.sh`:

- bwrap with `--unshare-net` (verified: connect fails with "Network is unreachable");
- tmpfs over `/home`, `/run/user` (which hides the keyring bus) and `/tmp`;
- `--clearenv`, so no `CLAUDECODE` or `CLAUDE_CODE_*` from outside;
- temp `HOME`, `CLAUDE_CONFIG_DIR` and `XDG_*`;
- a dummy API key where a session was needed.

Outputs and debug logs are in `S/probes/<name>/`, and the fixtures in `S/fixtures/`.

| Probe | 2.1.337 (JS) | 2.1.340 (AOT) |
|---|---|---|
| `--version`, `--help` | work | work: "2.1.340 (Claude Code)", 315-line help |
| `BUN_OPTIONS=--preload=marker.js` (CommonJS and ESM) | **runs**. Marker sees Bun 1.4.6, `require.cache` holds only the marker, `eval` and `Function` work | **ignored**, no marker |
| `BUN_OPTIONS=--print 1+1` | runs (prints) | ignored |
| `NODE_OPTIONS=--require=marker.cjs` | ignored | ignored |
| `bunfig.toml` with `preload` (cwd and HOME) | ignored | ignored |
| `BUN_BE_BUN=1` (act as the bun CLI) | ignored: args go to the CLI | ignored: args go to the CLI |
| `BUN_OPTIONS=--inspect-wait` | does not wait | does not wait |
| `--preload` as a CLI argument | not a runtime flag | not a runtime flag |
| Mod via `--plugin-dir`: `claude plugin validate` | n/a | passes: "hooks: session.start, turn.step; calls: $.fs.write, $.session.messages, $.ui.status" |
| Mod loads in a session (`-p`) | n/a | "hooks module probe-mod@inline loaded (worker, environment 1, tier user)", admitted by `plugin.register` |
| Mod `turn.step` answers without `next()` | n/a | **works offline**: result `MOD-ANSWER model=claude-sonnet-5-5 effort=high`, log "answered turn.step without next(); nothing beneath it ran" |
| Mod `http.fetch` answers the engine's `/v1/messages` with a synthetic Anthropic SSE body | n/a | **works offline** for `--model sonnet` and `--model gpt-5.5`; usage flows into `modelUsage` and cost |
| Mod `http.fetch` reroutes only `gpt*`/`gemini*` engine requests to a loopback gateway (`S/fixtures/route-mod`, stub `S/fixtures/gw-scripts/stub_gateway.py`) | n/a | **works, streaming**: 3 live `text_delta` events, `isStreaming: true`. The gateway received the full body: 12 tools with schemas, 7.5k-character system prompt, `effort: high`, adaptive thinking, gzip-encoded. It received **no** `x-api-key` or `authorization`. The `sonnet` request was left alone and went to Anthropic. |
| `modelPicker` row `{model:"gpt-5.5", behavesAs:"claude-opus-5-5"}` via `--settings` | n/a | foreign id handled as Opus: `canonicalModel claude-opus-5-5`, 128k max output, no unrecognized-model warning (cost then priced as Opus) |
| What a mod's code can reach (`S/fixtures/env-mod`) | n/a | no `process`, `Bun`, `require`, `fetch`, `Worker` or `WebAssembly`. `eval` and `new Function` fail: "Code generation from strings disallowed for this context". `Object.prototype` is not extensible and `Array.prototype.push` is read-only. Globals are plain ES built-ins plus URL, TextEncoder, crypto, timers, `h` and `Fragment`. |

### 1.3 What Bun 1.4.6 `--aot` says about itself

Evidence comes from the help and error strings inside the 2.1.340 binary, and from Bun's docs and source. The docs and source were gathered by a research subagent into `S/channels/bun-docs/` and `S/channels/bun-src/`. There is no `bun-v1.4.6` tag yet; the docs were read from `main` and tag 1.4.5.

- **Interpreter.** "The executable runs without a JIT." Code the program generates or loads from disk is interpreted. Upstream's 2.1.339 changelog says the same of mods: "Changed a mod's own code to run without a JIT".
- **Loading code from disk.** It is refused by default: "--aot refused to load code that wasn't compiled, or add --aot-allow-code-from-disk". Code loaded that way "can't import your compiled files", and `require.cache` "doesn't list compiled modules".
- **Built-ins** are locked read-only: "--aot refused a write to a read-only built-in". `--aot-harden` makes `eval` and `new Function` throw.
- **`--preload`, `--import` and the inspector** are not supported from `BUN_OPTIONS`. The inspector needs `--compile-inspector` at build time. `BUN_BE_BUN` is not supported under AOT. Upstream's 2.1.340 exec-argv ends in `--no-env-options`.
- **Upstream's own words** (CHANGELOG 2.1.339): "Changed the binaries for every platform to be compiled ahead of time; they ignore `BUN_INSPECT` and most `BUN_OPTIONS` flags".

### 1.4 What this means

There are three ways JS still runs in a 2.1.340 process, and none of them reaches the compiled program's modules, closures or React tree.

- **Mods:** user JS runs in a separate, frozen, no-eval, no-Node environment inside the hooks worker. It talks to the engine only through the `$` interface and the hook chain.
- **Eval-tool prelude:** upstream's own Eval tool runs a JS prelude (`kernel.prelude.js`, `shell.prelude.js`) in its own sandbox environment.
- **Out-of-process extension points:** command hooks, the statusline command, MCP servers and the Agent SDK.

The only lever on behaviour is upstream's public contract. That contract is far richer than the old settings hooks:

- 61 hookable events, including `turn.step`, `http.fetch`, `agent.spawn`, `tool.check`, `tool.judge`, `prompt.compose`, `skill.prompt` and `ui.render` with about 30 render components;
- about 90 `$` calls.

---

## 2. Options

### Ranking

The ranking weighs how much of the fork's value an option keeps against its ongoing cost.

| Rank | Option | Value kept | Ongoing cost | Risk |
|---|---|---|---|---|
| 1 | **B. Rebuild on public extension points**: launcher plus mod pack plus provider gateway | High: providers, subagent control, router, yolo guard and commands. Low for rebrand and frame visuals. | Low: one typed contract to track, tests run offline | Medium: young API that still changes; policy can restrict it |
| 2 | **C. Freeze on 2.1.337** | Everything, today | Rising fast: ~5 releases/week upstream, ~50 fixes each | High: remote min-version switch, server-side changes |
| 3 | F (mine). Own front end over the Agent SDK or stream-json | Total rebrand and the cat UI; providers via B's gateway | High: you maintain a TUI | Medium |
| 4 | D. Another JS channel | Nothing lasting | n/a | n/a |
| 5 | A. Runtime injection into the AOT binary | Nothing beyond B | n/a | n/a |
| 6 | E (mine). Binary patching of the AOT image | Strings at best | Prohibitive | Very high |

### A. Runtime injection into the AOT binary: not feasible

- **Feasibility.** Every injection route that worked on 2.1.337 is dead on 2.1.340 (section 1.2): `BUN_OPTIONS` preload, the inspector and `BUN_BE_BUN`. `NODE_OPTIONS` and bunfig `preload` did nothing even on 2.1.337. The JS that can still run, inside mods, is sandboxed by design: no eval, frozen built-ins, no Node, no `require`. Even Bun's own escape hatch, code from disk, "can't import your compiled files", and the compiled modules are absent from `require.cache`.
- **What it keeps.** Only what the public mod API already gives (option B).
- **Risk.** Any future gap found here would be an unintended hole, and upstream would close it.

### B. Move the features onto public extension points: recommended

The shape is three parts.

1. **`meowcode` launcher.** A small script, or a Bun-compiled binary of your own, that execs the stock upstream binary. It passes `--plugin-dir` (or `CLAUDE_CODE_PLUGIN_DIRS`) pointing at the mod pack, user settings (`modelPicker` rows, theme, `autoUpdatesChannel` or `DISABLE_AUTOUPDATER`, the custom theme file), env (`CLAUDE_CODE_FORK_SUBAGENT=1`, `CLAUDE_CODE_AUTO_MODE_MODEL=<claude id>`) and, if wanted, `--allow-dangerously-skip-permissions`. All of these strings are present in 2.1.340.
2. **Mod pack.** A few function-hook plugins: providers, subagents, router, yolo guard, cat, commands. They are written against `claude-code.d.ts` and tested with `claude plugin test`. Upstream builds its own features this way: `agents-md`, `plugin-authoring`, `verbs` and `privacy` load as built-in mods in the same chain.
3. **Provider gateway.** A local daemon on loopback that serves the Anthropic Messages API for GPT and Gemini. It reuses the existing translators, auth, fetch, models registry and cache monitor nearly unchanged.

#### The providers design, proven

A mod's `http.fetch` hook sees every engine model request with its decoded JSON body and can rewrite its URL. The route-mod probe rewrites only foreign-model requests to `http://127.0.0.1:<port>`, with streaming preserved. This beats the alternatives:

- **vs. `ANTHROPIC_BASE_URL`.** That sends *all* traffic to the gateway: Claude requests including Haiku helpers, OAuth passthrough, and the 126 `hasFirstPartyBaseUrl()` call sites that change behaviour. A gateway outage would also stop Claude.
- **vs. a `turn.step` hook that calls OpenAI itself.**
  - `turn.step` does not carry tool schemas or the system prompt.
  - Thinking the hook streams is not recorded.
  - Compaction and forks bypass it.
  - Auth needs a loopback listener that a sandboxed mod cannot open.
- **vs. answering `http.fetch` in the mod with a whole SSE body.** It works (probed), but the answer arrives in one piece, so there is no live streaming. Mod code is also interpreted, which makes heavy translation slow.

| Provider module | Move to gateway |
|---|---|
| `meow-openai-wire.js`, `meow-gemini-wire.js`, `meow-provider-seam.js`, `meow-provider-fetch.js`, `meow-provider-errors.js` | unchanged; import only each other and node built-ins |
| `meow-openai-auth.js`, `meow-gemini-auth.js`, `meow-openai-models.js`, `meow-gemini-models.js`, `meow-gemini-api.js` | unchanged (loopback sign-in, keyring via `secret-tool`) |
| `meow-models.js`, `meow-models-facts.js`, `meow-models-hand.js`, `meow-provider-cache-key.js`, `meow-cache-monitor.js`, `meow-fake-wire.js` | unchanged |
| `meow-provider-client.js` | small rewrite: drop upstream's file lock, exit cleanup, debug log and axios proxy options |
| `meow-cache-key-id.js` | rewrite: derive from `x-claude-code-session-id` / `x-claude-code-agent-id` headers |

Provider behaviour without in-process patches:

| Behaviour (patch) | Outcome | How |
|---|---|---|
| Routing (75) | **Full** (proven) | route-mod plus gateway |
| Thinking-block keeping (87) | **Full** | the route-mod strips `meow1:`-signed thinking from Claude-bound request bodies; 4 MiB body cap |
| `/openai` and `/gemini` login, status, models (81) | **Full** | `command.register` and `command.run` calling gateway admin endpoints via `$.http.fetch`. The Ink waiting panel becomes a pane or plain text. |
| Startup refresh (82) | **Full** | gateway timer, or a `session.start` hook |
| Model choice and picker (80) | **Partial** | `modelPicker` rows with labels, generated by the gateway when the account list changes. `--model gpt-5.5` and `/model` accept them, so no validation probe is needed. Lost: dynamic rows by sign-in state, the `gpt` and `gemini` aliases, and the Agent tool's model enum. `$.session.model` is read-only, and no hook adds `/model` rows. |
| Capability flags (76) | **Partial** | `behavesAs` gives a known model's window, output limit and effort levels (verified). `CLAUDE_CODE_MODEL_CAPABILITIES` can turn features off per model. Lost: registry-exact windows and max output. |
| Subagent clamps and pins (52, 84) | **Partial** | `agent.spawn` can rewrite `model` or `{deny}`, and sees `resume`. Effort caps go through `turn.step` by `agentId`. Lost: repointing a resumed agent's model (deny only). |
| Run check (85) | **Partial** | `agent.spawn` denies before launch for tool launches, teammates, workflow agents, resumes and tool-less forks. It does not cover forked skills or a teammate's later turns. |
| Auto-mode yolo for foreign models (83) | **Full** | `tool.judge` allows when the acting loop's model (tracked from `turn.step`'s `model` and `agentId`) is foreign. The guard stays in `tool.check`. |
| Helper-model guards (77) | **Partial** | `CLAUDE_CODE_AUTO_MODE_MODEL` keeps the classifier on Claude. The route-mod can send any helper request on a foreign id back to a Claude id, or deny it. Per-helper switches are lost. |
| Effort router (74) | **Partial** | see below; it stands down for foreign ids as today |
| Result readers (88) | **None** as a patch | Fix it by design instead: the gateway keeps Gemini thought signatures in its own side table keyed by tool-use id, so no empty carrier block reaches upstream. This is new code. |
| Error mapping (78) | **Partial** | the gateway answers 400 or 422 `invalid_request_error`, which upstream prints verbatim and does not retry. Leave `fallbackModel` unset, because cross-provider fallback can't be blocked. |
| Guards 79 (resumption, cache-break diagnosis, telemetry) | **Partial** | `telemetry.log` can drop events naming foreign ids; the rest is not reachable |
| Cache keys | **Partial** | the HMAC key and the monitor move unchanged. Forks sharing the parent's key cannot be told apart from headers. |
| Cost accounting | **Partial** | usage is exact. Price is wrong: unknown ids are priced at the default model, and a `behavesAs` id at that model's price. `modelPricing.overrides` works from policy settings only. A statusline can show the gateway's own ledger. |

#### The rest of the fork on mods

Per-patch ratings are in section 3.

- **Subagent control.** Mostly Full:
  - `agent.spawn` handles clamps, lint and briefing;
  - `tool.describe` adds the guide;
  - `AgentRow` draws the footer row;
  - `skill.prompt` carries the workflow guide;
  - `userConfig` adds `/config` rows;
  - `turn.step` sets effort by `agentId`.

  The gap is that the Agent tool's schema can't gain fields (`inherit_context`, effort enum, `gpt` alias). The workaround is an own tool registered with `$.tool.register`, with `tool.offer` hiding the native one.
- **Router.** The logic ports. `turn.step` rewrites effort per request, and `$.model.complete` runs the side query with a schema and effort. The footer effort label is not hookable; use the spinner, `SessionMode`, or a statusline.
- **Yolo.** The guard ports as `tool.check` (or a `PreToolUse` command hook), and shift+tab availability via `--allow-dangerously-skip-permissions`. The name "yolo", the dialog text and the consent labels stay upstream's.
- **Cat.** Senses and `/cat` are Full. Drawing works only in `AbovePrompt` and `BesidePrompt` with `Raster` or `Image` and `$.ui.blit`. The keeper process starts via `$.process.spawn`. Lost: roaming the whole frame, ledge scanning, pointer pickup anywhere, and the onboarding scene.
- **Rebrand.** Low. A theme file covers the palette. Of the visible text, only `Welcome`, `Spinner`, `StatusLine`, `prompt.compose` and the launcher name can change. Every other string stays upstream's.

#### Ongoing cost

Upkeep becomes one typed contract instead of 61 shape anchors plus LLM name-carrying.

1. Diff `claude-code.d.ts` between releases. It is extracted from the binary, and `claude plugin validate` reports what the engine would refuse.
2. Read `bun fork notes`.
3. Run each mod's `claude plugin test`, plus the offline probes above, against the new binary in the sandbox.
4. Pin the release.

Most releases should need no change.

#### Risks

- **The API is young and still changing.** For example, 2.1.339 changed `$.model.complete`, and mods lost their JIT.
- **Policy can restrict it.** "Where the organization's guard loads, only its own mods see engine requests." `plugin.register` judges can refuse modules, and org policy can turn mods off.
- **Request body cap.** Engine request bodies seen by a hook are capped at 4 MiB.
- **Interpreted mod code.** Keep heavy work in the gateway.
- **Upstream could later restrict user-tier mods from rerouting engine requests.** Mitigation: fall back to `ANTHROPIC_BASE_URL` with a pass-through gateway (observed on 2.1.331, see the note under section 3).
- **Gemini terms.** The terms-of-service risk the fork already accepted is unchanged.

### C. Freeze on 2.1.337 and maintain it by hand: bridge only

- **Feasibility.** Yes, short-term. 2.1.337 binaries for all 8 platforms are still served, and npm `latest` is 2.1.337. The fork's own 2.1.337 update has not landed yet. It failed in customize: five added files import `Box2`, `Ansi`, `useIsScreenReaderEnabled` and `useAnimationFrame` from `vendor/ink/screen-renderer.js`, which no longer exports them under those names. That is ordinary name drift, not an AOT problem.
- **What it keeps.** Every patch, as today.
- **Ongoing cost.** Upstream's CHANGELOG averages per release, over the last 45 releases:
  - 107 lines, 52 of them fixes;
  - about 11 lines touching permissions, sandbox, credentials or security.

  The pace is about 5 releases a week (2.1.296 on Oct 12 to 2.1.340 on Dec 8). After 2.1.337 none of these can be ported, because only the string pool and assets are diffable, never code. Hand backports would mean re-implementing fixes blind from release notes.
- **How security fixes would reach the fork.** Only by re-implementing them from the notes, untested against upstream's code.
- **How API and protocol changes would reach it.** Not at all.
  - Server-side protocol moves: 2.1.339 announces that auto mode's built-in safety check "is ending" for a server-side one, plus new login and organization prompts and new model ids.
  - These leave a frozen client behind or broken.
  - New models need catalog entries the frozen client lacks, though `modelPicker` with `behavesAs` helps.
- **Remote kill switch.** `assertMinimumVersion()` reads the GrowthBook flag `tengu_version_config.minVersion` at startup and refuses to run older versions (`src/app/update/auto-update.js:323`). No fork patch neutralises it today. The bridge needs one, and the API can still refuse old clients independently.
- **Risk.** High, and it grows weekly. Use it for the weeks it takes to build B, not as the strategy.

### D. Another upstream channel: none

Research subagent results (range reads and package listings; no downloaded code was run). Evidence and tools are in `S/channels/` and `S/tools/probe_all.py`.

- **downloads.claude.ai.**
  - 2.1.338 was never published.
  - 2.1.339 and 2.1.340 are AOT on all 8 platforms, with `BUNAOT01` at payload+16384, or +65536 on linux-arm64.
  - 2.1.337 and 2.1.332 are JS on all 8.
  - `/latest` points to 2.1.340 and `/stable` to 2.1.332.
- **npm.** `@anthropic-ai/claude-code` has `latest` = 2.1.337, `stable` = 2.1.332 and `next` = 2.1.340. The package is a wrapper whose platform packages carry the same binary; there has been no `cli.js` for a long time.
- **Agent SDK.** `@anthropic-ai/claude-agent-sdk` 0.3.340 is a wrapper that spawns the AOT binary from its platform packages.
- **PyPI.** `claude-agent-sdk` 0.2.190 bundles the 2.1.337 JS binary, byte-for-byte the same size.
- **VS Code extension.** 2.1.340 on Marketplace and Open VSX bundles the AOT binary. `extension.js` is a 3.2 MB UI host, not the engine.
- **Homebrew and winget.** Homebrew `claude-code` and winget are at 2.1.332 (JS). Homebrew `claude-code@latest` is at 2.1.339 (AOT).
- **No opt-out exists.** `--no-aot` is a Bun build flag. Docs and env vars document nothing user-side. Install scripts select only by version.
- **Not checked:** the desktop app and any Docker image.
- **Takeaway.** Every JS channel is a pin that will roll forward within days or weeks. Mirror 2.1.337 and 2.1.332 now: binaries, `manifest.json` and signatures for the platforms you use. The fork already keeps 2.1.337 and 2.1.340 for linux-x64 in `~/.local/share/meowcode/fork/releases/`.

### E (mine). Binary patching of the AOT image: not viable

- The 150 MB code segment has no symbols for compiled JS functions.
- `--aot-symbols` was not used, and the build adds type and escape checks ("internal AOT error: type check failed").
- Same-length string edits in the data part might rebrand a few literals, but every release would need fresh reverse engineering, with crash risk.

### F (mine). Own front end over the Agent SDK or `--output-format stream-json`

- **What it is.** Upstream is driven headless as the engine, and the fork owns the terminal UI. That gives a total rebrand and the full living cat back.
- **Providers.** They still come from B's mod and gateway, because the engine is the same binary.
- **Cost.** You maintain a TUI: permission prompts, diff views, `/` commands, resume and the rest, which upstream keeps changing.
- **When to consider it.** Only if the rebrand and the frame-level cat outweigh that cost. Treat it as a later, optional layer on top of B, not instead of it.

---

## 3. Feature inventory

Legend:

- **Full:** reproducible without patching.
- **Partial:** core behaviour reproducible, parts lost.
- **None:** not reproducible.
- **Moot:** exists only because the fork rebuilds upstream.

Patch counts:

| Rating | Patches |
|---|---|
| Full | 21 |
| Partial | 22 |
| None | 7 |
| Moot | 8 |
| Not assessed | 3 |

Plus the rebrand rules (Partial, low). The 56 added modules are 54 files plus `commands/` (7) and `meow-pet/` (22).

| Group | Patches | Added modules | Without patching | How, and what is lost |
|---|---|---|---|---|
| Build and pipeline only | 12 cell-segmenter, 34 stock-runtime, 35 embedded-addons, 42 build-id, 43 no-upstream-updater, 44 restart-on-current | `cell-segmenter.js`, `meow-current.js` | **Moot** | Gone with the rebuild. Updater: `DISABLE_AUTOUPDATER` or `autoUpdatesChannel` plus a version pin in the launcher. |
| Self-update UI | 40 update-command, 46 update-note | `commands/update-command.js`, `meow-update.js` | **Moot / Partial** | `/update` becomes a mod command that runs the new release gate via `$.process.run`; text instead of the animated Ink rows |
| Rebrand | rebrand rules, 13 theme-palette, 41 strip-docs-links, 73 resume-hint-launcher | none | **Partial (low)** | 13 is Full as a custom theme file. Name and text only in `Welcome`, `Spinner`, `StatusLine`, `prompt.compose` intro and the launcher. 41 and 73 are None. A launcher named `claude` only fixes the resume hint. |
| Mascot and visuals | 10 mascot-footer, 11 mascot-welcome, 14 syntax-palette, 15 cooking-cat, 16 cooking-svg, 31 input-glyphs, 32 done-glyph, 33 auto-mode-color, 45 dialog-scrim | `meow-mascot.js`, `meow-scrim.js` | **Partial** | `Welcome`, `Spinner` and `TurnDuration` render hooks (10, 31, 32 Partial; 33 via theme key, which recolours real warnings too). 11, 14, 15, 16 and 45 are None: no onboarding hook, syntax colours are constants, the frame is not reachable. |
| Living cat | 68 cat-senses, 69 cat-mount, 70 cat-command, 71 cat-screen | `meow-pet/` (22 files), `commands/cat-command.js` | **Partial** | Senses Full from `tool.call`, `turn.*` and `prompt.change`. `/cat` Full. Drawing only in `AbovePrompt`/`BesidePrompt` with `Raster`/`Image`; brain, gait and keeper port, the keeper via `$.process.spawn`. Lost: whole-screen roaming, ledge scan, pointer pickup anywhere. |
| Yolo and permissions | 47 yolo-mode, 48 yolo-always-available, 83 foreign-auto-yolo | `meow-yolo.js`, `meow-yolo-gate.js`, `meow-auto-yolo.js`, `meow-acting-model.js` | **Partial** | Guard Full (`tool.check` or `PreToolUse`); 48 Full (`--allow-dangerously-skip-permissions`); 83 Full (`tool.judge`). Lost: the "yolo" name, dialog and consent text. |
| Subagent control | 49 agent-schema, 50 agent-guide, 51 fork-always, 52 subagent-clamp, 53 subagent-context, 54 fork-effort, 55 subagent-paragraphs, 56 subagent-lint, 57 subagent-config, 58 agent-footer-row, 59 workflow-agent-effort, 60 workflow-guide, 61 sendmessage-effort, 67 subagent-log | `meow-subagent-guide.js`, `-lint`, `-briefing`, `-footer`, `-settings`, `-log`, `-models`, `-measured`, `meow-turn-effort.js`, `meow-send-effort.js`, `commands/subagents-command.js` | **Mostly Full** (50, 51, 52, 56, 57, 58, 60, 67 Full; 49, 53, 54, 55, 59, 61 Partial) | `agent.spawn`, `turn.step` by `agentId`, `tool.describe`, `AgentRow`, `skill.prompt`, `userConfig`. Lost: new Agent/SendMessage schema fields (needs an own tool plus `tool.offer`), effort-specific prompt paragraphs, exact credited USD. |
| Effort router | 74 effort-router | `meow-router.js`, `-client`, `-digest`, `-log`, `-quality`, `-query`, `-rows`, `-session`, `-stats`, `-ui`, `commands/route-command.js` | **Partial** | Decisions via `turn.step` effort rewrite plus `$.model.complete`. Rows via `session.append`. Lost: footer label, in-loop "level actually sent" feedback; no append primitive for logs (use `$.store` or `$.process.run`). |
| Providers (GPT, Gemini) | 01 cache-scope, 75–82, 84–88 | 16 provider modules (table in 2B), `meow-result-text.js`, `meow-background-tools.js`, `meow-cache-key-id.js`, `commands/openai-command.js`, `commands/gemini-command.js` | **Partial (high)** | Routing, login commands, thinking-strip, foreign auto-yolo and 86 (via `tool.offer`) are Full. Picker, capabilities, clamps, run check, errors, helper guards and cost are Partial. Result readers (88) need a gateway redesign. Fork cache-key sharing is lost. 01 is Full via `http.fetch` body rewrite if 2.1.340 still needs it (unchecked). |
| Misc UI | 30 decompose-dedupe, 72 rewind-reply | `meow-rewind-reply.js` | **Full** | 30: upstream now dedupes. 72: a new command (`/undo-reply`) via `$.session.messages()` and `$.session.load`; native `/rewind` can't gain an argument. |

Note on evidence for the gateway facts: the `ANTHROPIC_BASE_URL` pass-through facts (bearer and betas forwarded, `modelPicker` and `behavesAs` present in 2.1.330, default pricing for unknown ids, 400s printed verbatim) come from a probe against 2.1.331 that was not network-isolated; re-check them in the sandbox before relying on them.

---

## 4. Recommendation and staged plan

**Decision.** Adopt B as the target, and C as a short bridge. Treat F as optional later. Drop A and E.

### Now (this week)

1. **Mirror the JS-bearing artifacts while they are served.** That means 2.1.337 and 2.1.332: binaries, `manifest.json` and `manifest.sig.json` for the platforms you use. Every JS channel is a pin that will roll forward.
2. **Land the bridge.** Fix the 2.1.337 customize failure (the Ink exports `Box2`, `Ansi`, `useIsScreenReaderEnabled` and `useAnimationFrame` renamed in `vendor/ink/screen-renderer.js`). Add a patch that neutralises `assertMinimumVersion()`. Pin 2.1.337 and turn the updater off.
3. **Keep `bun fork update` failing fast on AOT releases.** Commit 30caa889c does this. Point it at the new gate (below) once that exists.
4. **Write down the cut line.** The bridge has a deadline, for example 6–8 weeks, or sooner if upstream raises `minVersion` or the API refuses 2.1.337.

### Next (2–6 weeks): Meowcode on stock upstream

1. **Gateway first.** This is the highest value, and the design is proven.
   - Lift the provider modules into a standalone Bun daemon on loopback.
   - Endpoints: `/v1/messages`, `count_tokens` and the 1-token probe answer, plus admin endpoints for login, status, logout and model lists.
   - It generates `modelPicker` rows with `behavesAs` into user settings when the account list changes.
   - It keeps a signature side table so Gemini needs no carrier blocks, which retires patch 88.
2. **`meow-providers` mod.**
   - The `http.fetch` route-mod, matching `S/fixtures/route-mod`, by model id. It also strips foreign thinking from Claude-bound bodies.
   - `agent.spawn` clamps and run check, and `tool.judge` for foreign auto-yolo.
   - `/openai` and `/gemini` commands that call the gateway.
   - A `session.start` check that the gateway is up, starting it with `$.process.spawn` if not.
3. **`meow-subagents` mod.**
   - Clamps, lint and briefing via `agent.spawn`.
   - Effort by `agentId` via `turn.step`, the guide via `tool.describe`, and the workflow guide via `skill.prompt`.
   - `AgentRow` for the footer, `userConfig` for the `/config` rows, and the launch log.
   - An own "Agent+" tool only if `inherit_context` or per-launch effort proves essential.
4. **`meow-router`, `meow-yolo` and `meow-cat` mods** as described in 2B, plus a theme file.
5. **`meowcode` launcher** that wires the binary, the plugin dirs, the settings and the env.
6. **Tests.** Every mod gets `claude plugin test` cases. A sandbox harness like `S/sbx/run.sh` with the offline `turn.step` and `http.fetch` answer fixtures exercises the real binary with no network or login.
7. **Parity check.** Use the section 3 table as the checklist, then switch daily use over and retire the 2.1.337 bridge.

### Later (ongoing)

1. **Replace the rebuild pipeline with a release gate.**
   - Fetch the new release, and extract its assets (`claude-code.d.ts`, skills).
   - Diff the mod contract.
   - Summarise the notes (`bun fork notes`).
   - Run the mod tests and offline probes in the sandbox.
   - Pin the version on success.

   `names.js`, `llm-names.js`, customize, build and repair retire with the rebuild.
2. **Accept the losses listed in section 3**, or reconsider F if the rebrand and the full-screen cat matter more than a maintained TUI.
3. **Watch for these signals, and keep the `ANTHROPIC_BASE_URL` pass-through gateway as plan B:**
   - mod API changes in each d.ts diff;
   - org or policy restrictions on user-tier mods seeing engine requests;
   - Bun or upstream tightening code-from-disk;
   - upstream adding first-class "custom provider" support, which would shrink the gateway.