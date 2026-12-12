# Meowcode docs

| Page | What it covers |
|---|---|
| [Using Meowcode](using.md) | commands, yolo mode, `/config` rows, environment variables, where things live |
| [The pipeline](pipeline.md) | how `bun fork update` turns a signed release into your binary, stage by stage |
| [Naming the code](naming.md) | how 4,235 minified modules get readable names, and how the names map replays them |
| [Patching by shape](patching.md) | how the 61 patches find code that moves every release, the brand gate and the drill |
| [Subagents and effort](subagents.md) | the Agent tool's choice of context, model and effort, the caps, the prompt check and the effort router |
| [GPT and Gemini](providers/README.md) | the provider seam, cache parity and the risks of signing in |
| [The cat](cat.md) | the sprite, the keeper, and how it walks between windows |
| [Testing](testing.md) | the suite, the pty driver, the fake provider and how the screenshots are made |
| [How it got here](story.md) | the devlog, from a pink mascot to a pinned release |

Deeper material:

- [STRUCTURE.md](../STRUCTURE.md) maps the generated tree in `src/`.
- [experiments/](experiments/2026-12-09-aot-upstream-options.md) holds the investigation of upstream's AOT builds.
- [router/](router/2026-11-23-replay.md) holds the effort router's replay report.
- [providers/2026-11-26-backends.md](providers/2026-11-26-backends.md) is the fact sheet behind the provider work, with sources.
