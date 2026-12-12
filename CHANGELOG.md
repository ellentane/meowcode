# Changelog

## v1.0.0 (2026-12-12)

The first public version. Linux x64 only. Built on upstream 2.1.337, the last release that still ships JavaScript; [docs/pipeline.md](docs/pipeline.md#why-21337) says why it stops there.

### Pipeline

- `bun fork update <version>` fetches a release, checks its signature, extracts and names the code, applies the rebrand and every patch, builds a bytecode binary, verifies it and installs it behind an atomic symlink.
- `tools/fork/names-maps/2.1.337.json` holds the names for 2.1.337: where each file goes and what each binding is called, with no code. A fresh clone gets the same readable tree as the maintainer's, down to the git tree hash, without calling a model.
- Names carry over from the previous release by matching code shape, so a new release is named in about a minute and a half instead of needing a model for every identifier.
- Verify drives the built binary under a pty and checks the screen, the mascot's colours and the whole test suite before anything is installed.
- `bun fork rollback` flips back to the previous build. The last three builds are kept.
- `bun fork drill` moves every file the patches touch and checks that the fork still customizes, builds and starts. `bun fork build` runs it every time.
- A release built with `bun --aot` is refused up front, with the reason.
- For maintainers only (`git config meowcode.maintainer true`): when a patch stops applying during an update, a headless agent proposes a fix to `customize/`, a second one reviews it, and the pipeline commits it only if build, verify and drill pass. `MEOWCODE_REPAIR=off` turns it off.
- Private patches can live in an overlay directory outside the repo, applied as if they were part of `customize/`.

### Look and feel

- The rebrand, pastel themes and syntax colours, a gradient mascot that wears sunglasses in yolo mode, and a gate that fails the build if upstream's brand is left in code or assets.
- A pixel cat from the 1990 neko sprite, coloured from the theme. One cat per machine, shared by every window over a Unix socket. Real kitty images where the terminal supports them, block characters elsewhere. It reacts to what the session does, and its mood carries over between sessions. `/cat` pets, feeds, names and calls it.
- On Hyprland the cat walks between windows, climbs, drops through floors and follows your focus.
- A dimmed backdrop behind `/update`'s popup.

### Commands and modes

- `/update` shows upstream's release notes with a model-written summary, rebuilds in the background and reports each stage. `/restart` relaunches on the new build and keeps the conversation.
- Yolo mode: bypass permissions with a shell-command guard in place of prompts, reachable from any session.
- `/rewind last` removes just the latest assistant reply.

### Subagents and effort

- The Agent tool takes `inherit_context`, `model` and `effort`. A fork keeps the parent's prompt cache; other types get a condensed briefing.
- The tool description carries a guide to each model's price, scores by effort and failure modes. Entries are generated from Anthropic's docs with `bun fork guide`, and measured numbers are kept by hand.
- `/config` rows cap the subagent model and effort, and switch a prompt check that sends back thin or shouting prompts.
- Workflow agents and `SendMessage` accept an effort. The footer shows each running subagent's model, effort and purpose.
- Every launch is logged, and `/subagents stats` reads the log.
- An effort router for the main session, off by default, with a shadow mode, `/route stats`, audits against a stronger model and a monthly budget. `tools/router-eval/` replays recorded steps through it.

### GPT and Gemini

- GPT models from a ChatGPT plan, through `/openai login` and OpenAI's "Sign in with ChatGPT" for open-source apps.
- Gemini models from an Antigravity plan, through the login agy already holds and `/gemini login`.
- A provider seam that translates requests and streams, keeps every earlier message byte-identical for the prompt cache, retries, and marks provider errors. A model you haven't signed in for stops; nothing falls back silently.
- The `/model` picker gets a tab per provider, and `/usage` shows the plans' limits.
- WebSearch runs on the acting model's own provider, and Gemini models can Read audio and video.
- `bun fork smoke providers` runs the live checks by hand, including cache parity with Codex and agy.

### Docs

- A README and docs on the pipeline, naming, patching, subagents, the providers, the cat, testing and the project's history.
- Screenshots drawn from real sessions under a pty, against a fake provider, by `tools/screens/`.
