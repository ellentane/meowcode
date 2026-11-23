# Effort router replay

A dev tool, not shipped. It replays steps recorded in your own transcripts through the effort
router's candidate models and scores them against a reference judge, as spec §6
(`docs/superpowers/specs/2026-11-23-effort-router-design.md`) describes.

```sh
bun tools/router-eval/replay.js sample   # draw ~400 steps as whole turns
bun tools/router-eval/replay.js label    # the reference judge labels each step
bun tools/router-eval/replay.js run      # every candidate runs every turn, both timings
bun tools/router-eval/replay.js report   # held-out figures and the recommendation
```

Everything it writes goes to `$OUT`, by default `~/.local/share/meowcode/router-eval/<date>/`:
`samples.jsonl`, `sample-meta.json`, `labels.jsonl`, `runs.jsonl`, `spend.jsonl`, `report.md`
and `report.json`. Samples and labels hold conversation text, so they stay outside the repo and
are never committed. Only the report's aggregate figures go into `docs/router/`.

## Phases

**sample** reads the interactive transcripts (`entrypoint: "cli"`, main chain only) under
`$CLAUDE_CONFIG_DIR/projects/*/*.jsonl` (default `~/.local/share/meowcode/config`). It skips any
written in the last `--live-minutes` (default 30), since a running session changes under it. It
draws whole turns, never single steps, round-robin across strata of turn length (1, 2–5, 6–20,
over 20 steps) × first-step tool category, in a seeded shuffle, until about `--target` steps
(default 400). Turns over `--max-turn-steps` (default 40) are left out so no single long turn
dominates. The picks split into a tuning half and a held-out half by session, so no session sits
in both, balancing the steps at each baseline as far as the sessions allow. For each step it
keeps the digest inputs, the judge's excerpt (`excerptAround`), the recorded `toolMs` and the time
to the next step. A step whose only errors are calls that were denied or cancelled
(`toolDenialKind`, or upstream's rejection text in older transcripts) is not a failed step, as in
the app, and failing test counts and exit codes make a failed step only for shell tools, also as
in the app.

**label** asks Opus 5.5 at high for the right level of each step under the router's own policy
and worked examples, word for word.
The judge reads the excerpt, an outline of the turn's earlier steps and an outline of the next two
steps, so it can see how the step turned out. `--pass 2` labels again into `labels-pass2.jsonl`,
and the report then shows the judge's consistency. `--half held` limits a pass to one half.

**run** walks every sampled turn for each candidate (`--candidates`, default all five of
`ROUTER_MODELS`) and timing (`--timings step,points`). It asks where the session runtime would,
builds the digest the runtime would build, with the candidate's own last three decisions as
`recent`, and feeds the answers through `reduce` at the shipped `THRESHOLDS`. Calls are cached in
`runs.jsonl`, so a stopped run resumes where it left off.

**report** replays the recorded decisions offline. It tunes the confidence threshold on the
tuning half (0.5–0.95; only thresholds that route count) and prints, per candidate and timing:
- on the held-out half, at the tuned and at the shipped threshold: agreement, within one level and
  too low, with turn-level bootstrap 95% intervals; the difference of each from the router off;
  too low among the steps the router moved; the lag cost (agreement with every answer instant,
  less agreement as they landed); and switches per turn;
- calls and router spend per turn, latency p50 and p95, and simulated ready-in-time (information
  only). A step decision is ready when its latency is at most the step's tool time; a turn-start
  decision is ready when its latency is at most `turnStartWaitMs`. A late decision applies one
  line point later if it lands before the next dispatch;
- an exploration that holds every answer to one level under the user's level;
- the threshold sweep on the tuning half.

A candidate and timing passes when its threshold met within one ≥ 85% and too low ≤ 10% on the
tuning half, it ran every call, it switches at least 0.25 times per turn, and it has within one
≥ 85%, too low ≤ 10% and a lag cost of at most 3 points on the held-out half (Ruling 24). Among
those that pass, the report recommends the one with the largest gain in agreement over the router
off, ties to the lower router spend per turn (Ruling 26).

## Model calls and budget

Each call runs the installed CLI from an empty temp directory, with the prompt on stdin:

```
CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 meowcode -p --model <id> \
  --effort <level> --system-prompt <text> --tools "" --strict-mcp-config --disable-slash-commands \
  --no-session-persistence --setting-sources "" --output-format json --max-budget-usd <cap>
```

- `--setting-sources ""` keeps user settings (hooks, plugins, output styles) out of the prompt.
  It drops about 1,300 tokens per call that the in-app router never sends.
- The judge also runs with `DISABLE_PROMPT_CACHING=1`. Each excerpt is read once, so a cache write
  would cost twice the input price and never be read back.
- Latency is `duration_api_ms`. Wall time includes the CLI's start-up, which the in-process router
  never pays.
- `--bare` is not used: it signs in only with an API key.
- `--json-schema` is not used: it adds a tool round trip. A candidate that quotes its confidence
  is read with the number unquoted, and the run flags it as `coerced`.
- An answer over the router's 6,000-token cap counts as cut.
- Headless runs are never routed or logged by the in-app router, and `--no-session-persistence`
  keeps the calls out of the transcripts the sampler reads.

`--budget` (default $40) caps the spend of all phases together, read from each call's
`total_cost_usd` and kept in `spend.jsonl`. Each call reserves at least its own
`--max-budget-usd` cap (`--label-cap`, default $0.15; `--run-cap`, default $0.05), or 1.5 times
the costliest call so far when that is more. A call starts only when the spend so far, the
reservations in flight and its own reservation fit under the cap; otherwise the phase stops with
exit code 3. `--jobs` (default 6) sets how many calls run at once.
