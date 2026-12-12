<p align="center">
  <img src="docs/assets/cat-strip.svg" alt="Eight frames of Meowcode's pink pixel cat: asleep, grooming, sitting with a heart, alert, walking, and sitting in sunglasses" width="820">
</p>

<h1 align="center">Meowcode</h1>

<p align="center">
  <b>Anthropic's Claude Code, rebuilt on your own machine with a pink cat in it.</b>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-e270d6" alt="Licence: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Linux%20x64-9a7ae0" alt="Platform: Linux x64">
  <img src="https://img.shields.io/badge/upstream-2.1.337-5c5068" alt="Upstream release: 2.1.337">
</p>

Meowcode is a fork of Claude Code, Anthropic's terminal coding agent. It has a new name, a pastel theme, a pixel cat that lives in the terminal and reacts to what the model does, and its own rules for subagents, effort and permissions, plus GPT and Gemini models from your own plans. It is an independent project, not affiliated with or endorsed by Anthropic.

<p align="center">
  <img src="docs/assets/welcome.svg" alt="Meowcode's welcome screen: the pink mascot, the version 2.1.337, and the pixel cat asleep above the prompt" width="760">
</p>

## There is no Claude Code in this repo

This repository holds a recipe. It contains no upstream code and no binary. You make your own copy:

```
bun fork update 2.1.337
```

That one command downloads the official 2.1.337 release from Anthropic to your machine and checks its signature. It pulls the JavaScript out of the binary, un-minifies it, gives 892,059 variables and functions readable names, and files 4,235 modules into folders. Then it applies the rebrand and 61 patches, builds a binary, tests it under a real terminal, and installs it. When it is done, `src/` holds the readable, renamed source on your disk, and you can read it, change it and run it.

Why not commit that tree and save everyone the trouble? Renaming every variable doesn't change who wrote the code. It is still Anthropic's, and it doesn't belong in a public repo. The names are this project's own work, and they ship as a [names map](docs/naming.md#the-names-map): paths and identifiers, no code. Everyone who runs the recipe gets the same tree, byte for byte, without asking a model for anything.

## Some numbers

| | |
|---|---|
| **4,235** | minified modules in the release, each one renamed and filed into a folder |
| **892,059** | names in the names map, which is 13.4 MB and holds no code |
| **61** | patches, each one finding its code by shape, since names and paths change every release |
| **~90 s** | to carry the names onto a new release by matching code shape |
| **$42** | what Claude Haiku charged to name the 174,050 bindings the carry couldn't (it gave up on 3) |
| **900 → 50 ms** | startup time, once the build learned to compile to bytecode |
| **~2,350** | test cases, some of which drive the real binary in a pseudo-terminal and read its colours |
| **~5,000** | lines of cat |

## Quick start

You need:

- Linux on x64. Nothing else has been tried.
- [Bun](https://bun.sh) 1.4. It was built on 1.4.5.
- git, with `user.name` and `user.email` set, because the pipeline commits the named release to a local branch.
- Python 3 with `venv` and `pip`, `objcopy` from binutils, curl and ripgrep.
- About 2 GB of disk. The release alone is a 428 MB download.

Then:

```
git clone https://github.com/ellentane/meowcode.git && cd meowcode
(cd tools/deminify && bun install --frozen-lockfile)
bun fork update 2.1.337
install -m 755 scripts/meowcode-launcher.sh ~/.local/bin/meowcode
meowcode
```

The `bun install` runs in `tools/deminify` because that is where the Babel dependencies live; the repo root has none. On a fresh clone in a clean container, the update took about 14 minutes. The launcher runs the installed build with its own config directory, `~/.local/share/meowcode/config`, so Meowcode's settings and sessions stay apart from a stock install's `~/.claude`. `bun fork doctor` checks that everything is in place.

Keep the version in the update command. With no version it goes for the newest release, which [can't be built](#limits).

## A tour

### A cat that knows what's going on

<p align="center"><img src="docs/assets/cat-kitty.gif" alt="The cat pacing in a kitty window while the model searches, reads and answers" width="760"></p>

The cat is the 1990 neko sprite (Masayuki Koba's xneko, as carried on in Tatsuya Kato's public-domain oneko), painted in your theme's colours. In kitty, Ghostty and WezTerm it is a real image that walks over the text, and in sixel terminals (foot, xterm, Windows Terminal, iTerm2) the same picture sits on the blank space. Terminals with neither get a smaller cat drawn in block characters. It paces while the model works, pounces when a shell command starts, reads along during a file read, and sits by the prompt with a `?` when the session needs you. There is one cat per machine, shared by every window, and on Hyprland it walks from one window to the next.

<p align="center">
  <img src="docs/assets/cat-command.svg" alt="The /cat command: naming the cat Miso, petting it, rolling it a yarn ball, and asking how it is" width="680">
</p>

More in [docs/cat.md](docs/cat.md).

### Subagents that pick their own model and effort

<p align="center">
  <img src="docs/assets/subagents.svg" alt="Two background agents: Explore on Haiku 5.5 at low effort and general-purpose on Sonnet 5.5 at medium, listed in the footer with their purposes" width="760">
</p>

The Agent tool lets the model decide, for each subagent, whether it starts with the conversation, which model it runs and how hard it thinks. The tool description carries a guide to each model's price, scores and failure modes, built from Anthropic's docs. `/config` can cap the model and the effort, and a prompt check bounces subagent prompts that are too thin or shout in capitals before anything is spent. An optional effort router sets the main session's effort step by step. More in [docs/subagents.md](docs/subagents.md).

### Yolo mode, with a guard

<p align="center">
  <img src="docs/assets/yolo-guard.svg" alt="In yolo mode the guard refuses rm -rf ./build ~ because it would delete the home directory, and the model removes only the build folder instead" width="760">
</p>

Upstream's bypass-permissions mode, renamed, with a guard that reads shell commands the way the shell would. It refuses only what would wreck the machine, such as recursive deletes of your home or system directories, disk writes, mkfs and fork bombs, and lets everything else run without asking. More in [docs/using.md](docs/using.md#yolo-mode).

### GPT and Gemini, from your own plans

<p align="center">
  <img src="docs/assets/model-picker.svg" alt="The /model picker with tabs for Claude, a ChatGPT plan and an Antigravity plan, the ChatGPT tab open" width="700">
</p>

Meowcode can run GPT models from a ChatGPT plan and Gemini models from an Antigravity plan as the main model, with the same tools, permissions and subagents. A seam makes them look like Anthropic's API to the rest of the program, and the translators keep every earlier message byte-identical so the providers' prompt caches keep working. Nothing is on until you sign in. (The picker above is a test session with made-up models.)

- `/openai login` signs in with ChatGPT in the browser. `/openai status` shows the account, the plan and this session's prompt-cache rate, `/openai models` lists the models on the plan, and `/openai logout` signs out.
- `/gemini login` links the Google login that `agy`, the Antigravity CLI, already holds. It needs `agy` installed and signed in, and `secret-tool` to read the login from the Secret Service keyring, so it is Linux only. `/gemini status`, `/gemini models` and `/gemini logout` do what they say.
- After the first sign-in, restart Meowcode. `/model` then lists the plan's models in a tab of their own, and `gpt` and `gemini` name the default of each.
- A model you haven't signed in for stops with "GPT models need `/openai login`" or the Gemini equivalent. Meowcode never falls back to another model by itself.
- Subagents can use these models only after `openai` or `google` is added to "Subagent providers" in `/config`.

**The risk.** The GPT sign-in uses OpenAI's own "Sign in with ChatGPT" route for open-source apps: your install registers itself as a client called Meowcode, and your plan pays for the requests. The Gemini sign-in is riskier. It borrows agy's login, sends agy's User-Agent and puts the system prompt in the first user message, because Google refuses requests that don't look like agy. Google's terms forbid that, and Google has suspended accounts for it. Use accounts you can afford to have restricted, Google's above all. Signing in is the opt-in, and the two `logout` commands undo it.

`bun fork smoke providers` runs a live check by hand against both providers and compares Meowcode's prompt-cache rate with Codex's and agy's on the same task. It needs you to be signed in. More in [docs/providers/](docs/providers/README.md).

### And smaller things

- `/update` shows upstream's release notes with a short summary, then rebuilds in the background. `/restart` reopens the session on the new build and keeps the conversation.
- `/rewind last` removes just the latest reply.
- Pastel themes and syntax colours, and a build gate that fails if any of upstream's branding is left in the code or on screen.

## How it works

```mermaid
flowchart LR
  R["signed release<br/>(428 MB binary)"] --> X["extract and<br/>un-minify"]
  X --> N["name<br/>(names map or carry-over)"]
  N --> C["customize<br/>(rebrand, 61 patches)"]
  C --> B["build<br/>(bytecode)"]
  B --> V["verify<br/>(pty, colours, tests)"]
  V --> I["install<br/>(atomic symlink)"]
```

A release is a Bun executable with its JavaScript in an ELF section. The pipeline reads that out, un-minifies it without changing what it does, and names it. A brand-new clone names it from the names map. An existing install carries names over from the previous release by matching statements whose shape is the same once the names are taken out. Then customize applies the fork, build compiles one self-contained binary, verify runs it under a pseudo-terminal and checks the screen down to the mascot's colours, and install flips a symlink. The last three builds are kept, so `bun fork rollback` is instant.

Patches can't be diffs, because upstream re-minifies and reshuffles its files every release. Each one finds its code by a string or a structure that survives, changes it, and asserts that the change is there. [The drill](docs/patching.md#the-drill) moves every file the patches touch on every build, to make sure none of them secretly depends on a path.

The details are in [the pipeline](docs/pipeline.md), [naming](docs/naming.md) and [patching](docs/patching.md).

## Limits

- **Only Linux x64 has been tested.** macOS, arm64 and Windows have never been tried.
- **It is pinned to 2.1.337.** From 2.1.339 on, Anthropic builds Claude Code with Bun's `--aot` flag, which compiles the program to machine code. There is no JavaScript left to name or patch, so the pipeline stops with an error on those releases. The statusline will still mention a newer release; `bun fork skip <version>` hides it. [The investigation](docs/experiments/2026-12-09-aot-upstream-options.md) covers what could come next.
- **The names are educated guesses.** Models proposed them from the code, its strings and its usage. They are good guides, and some of them are wrong.
- **It runs on stock Bun.** Upstream's binary uses its own Bun build, with native helpers. Meowcode replaces the terminal's cell segmenter with 631 lines of JavaScript and uses ripgrep from your `PATH`.
- **The yolo guard reads shell commands only.** It doesn't see what a Python script does, and it isn't a sandbox.

## Documentation

| | |
|---|---|
| [Using Meowcode](docs/using.md) | commands, yolo mode, `/config` rows, environment variables |
| [The pipeline](docs/pipeline.md) | from a signed release to your binary, stage by stage |
| [Naming the code](docs/naming.md) | carry-over by shape, the model pass and the names map |
| [Patching by shape](docs/patching.md) | how patches survive re-minification, the brand gate and the drill |
| [Subagents and effort](docs/subagents.md) | context, model and effort per subagent, caps, the prompt check and the effort router |
| [GPT and Gemini](docs/providers/README.md) | the provider seam, prompt-cache parity and the risks |
| [The cat](docs/cat.md) | the sprite, the keeper process and walking between windows |
| [Testing](docs/testing.md) | the pty driver, the fake provider and how the screenshots are made |
| [How it got here](docs/story.md) | two months of devlog |

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to write a patch, and [CHANGELOG.md](CHANGELOG.md) lists what is in this version.

## Legal

Claude Code is Anthropic's product, and "Claude" and "Claude Code" are Anthropic's trademarks. Meowcode is not affiliated with, endorsed by or sponsored by Anthropic.

This repo contains no Anthropic code and no Anthropic binary. You download the release from Anthropic yourself and use it under Anthropic's terms. The MIT licence in [LICENSE](LICENSE) covers this repo's own code only. The cat's sprite comes from oneko, which is public domain.
