# Subagents and effort

Upstream's Agent tool can start a subagent, and in upstream that is about all the model gets to decide. Meowcode lets the model choose three things per launch: whether the child starts with the conversation, which model it runs, and how hard it thinks. It also gives the model what it needs to choose well, and shows you what it chose.

<p align="center"><img src="assets/subagents.svg" alt="Two background agents running, with the footer listing Explore on Haiku 5.5 at low effort and general-purpose on Sonnet 5.5 at medium, each with its purpose" width="760"></p>

The footer above lists every running agent with its type, model, effort and the purpose it was given: `○ Explore  Haiku 5.5 ○ low  Map menu reads in orders`. A narrow terminal shortens the purpose first. The screen came from a scripted session against the fake provider.

## The choice

The Agent tool takes three more fields:

| Field | Values | What it does |
|---|---|---|
| `inherit_context` | `true` / `false` | start the child with the conversation, or with only its prompt |
| `model` | `haiku`, `sonnet`, `opus`, `fable` | the child's model |
| `effort` | `low`, `medium`, `high`, `xhigh` | the child's thinking effort |

A general-purpose agent on the parent's own model that inherits the context is a true fork: the same messages and tools, so the prompt cache carries over. Any other inheriting agent gets a condensed briefing ([`meow-subagent-briefing.js`](../customize/added/src/meow-subagent-briefing.js)) in which earlier tool output is shortened, within 40,000 tokens. Reminders and hook output stay out of it, and whatever you typed while a turn ran stays in, inside that turn.

`max` effort isn't offered to subagents. A request for it becomes `xhigh` with a note. Every launch result ends with one line that says what actually ran:

```
model: sonnet (capped from opus) · effort: medium · context: briefing (38k tokens)
```

## The guide in the tool description

A choice is only as good as what the model knows when it makes it. The Agent tool's description carries a guide ([`meow-subagent-guide.js`](../customize/added/src/meow-subagent-guide.js)) with one entry per model family: the current model's price, its scores at each effort level, what it is for, what it is not for, and how it tends to fail.

Most of an entry comes from Anthropic's public docs. `bun fork guide` looks each model up in the docs index and copies its name, API id, price and one-line description as written. A model then condenses the model's prompting guide into *Use for*, *Not for*, *Failure modes* and *Effort*, and the answer is cached by the prompt's hash. The result is a committed file ([`meow-subagent-models.js`](../customize/added/src/meow-subagent-models.js)), so a build stays offline and the tool description doesn't change between builds. `bun fork update` regenerates it only when the release's models or the docs changed, for about a dollar when all four families change.

Benchmark scores aren't in the docs, so they are kept by hand in [`meow-subagent-measured.js`](../customize/added/src/meow-subagent-measured.js), each tagged with the exact model ids it was measured on. An entry shows only while every id it names is still its family's current model. When a new model arrives, the old scores drop out on their own instead of quietly describing the wrong model.

The rest of the guide, on when to delegate, which context to give, and how to write the prompt, is written by hand.

## Caps

Two rows in `/config` put a ceiling on what the model may pick:

| Row | Values |
|---|---|
| Subagent max model | off, haiku, sonnet, opus, fable |
| Subagent max effort | off, low, medium, high, xhigh |

Both are off by default. A choice above the cap is lowered to it, and the launch line says so. Teammates and workflow agents are capped too. The usual environment overrides (`CLAUDE_CODE_SUBAGENT_MODEL_FORCE`, `CLAUDE_CODE_EFFORT_LEVEL`) still win over the caps.

## The prompt check

A subagent knows only what its prompt tells it, and a bad prompt wastes a whole run. "Subagent prompt check" (on, warn only, off; on by default) sends a bad prompt back to the model before anything is spent. It rejects:

- a prompt too short to stand on its own;
- one with no stated deliverable;
- pressure emphasis: CRITICAL, MUST, NEVER, runs of capitals, `!!`;
- a request to write out reasoning.

Code fences, backtick spans, tagged blocks and quoted lines are ignored. Milder habits, like "think step by step" or "be thorough", only add a note to the launch line. The check runs in the tool's input validation, so a bounced prompt never reaches a permission prompt or a hook. If the same rule fails twice in a row for the same task, the second call launches with the problem attached as a note, so the check can't trap a model in a loop.

## Changing effort later

`SendMessage` takes an `effort` for a running subagent or teammate. It applies from the recipient's next request, within the caps, and its footer row updates once the message is delivered. Workflow scripts take an `effort` option on `agent()` beside `model`, with the same caps, guide and footer.

## The log

Every launch goes to `meowcode/subagent-log.jsonl` in the config directory: the type, the model as capped, the effort as resolved, the context path and the briefing's size, whether it ran in the background, and the prompt check's verdict. Each launch gets a second line when it ends, with its duration, tokens and cost.

`/subagents stats` reads the log: launches by model and effort and by context path, each with the share completed, the median time, tokens and cost, then the bounced prompts by rule. Harder tasks get bigger models and more effort, so these rows describe what happened and don't compare models fairly.

## The effort router

The main session has an effort level too, and a single level for a whole session is a blunt tool: reading a file needs less thought than finding why a test fails. The effort router ([`meow-router.js`](../customize/added/src/meow-router.js)) picks the level for each step of a turn.

A small model reads a short digest of the turn: your request, the last step's tool calls and results, and its own last three decisions. It answers with a level, a confidence, the kind of work and a reason of at most 15 words. Your `/effort` level is the centre. The router goes lower for reading, searching, known commands and routine edits, stays at your level for normal work, and goes higher for debugging after a failure, design choices and the last check before reporting done. It never routes to `max`.

A few rules keep it from thrashing or getting in the way:

- A level changes only at 0.75 confidence or more, then holds for 2 steps unless a failed step calls for a raise.
- The decision for the next step runs while the current step's tools run, so it usually costs no waiting.
- A change mid-turn adds one short line, `Effort: medium.`, to the tool results, and that line is stored with the turn. History stays append-only and the prompt cache holds.
- A timeout, an error or an answer it can't read keeps the level in force. No router problem ever fails a request.
- It has a monthly budget, $20 by default, and it pauses for the session after three failed calls in a row.

"Effort router" in `/config` is off by default. Shadow mode asks the router at every step and logs what it would have done without applying anything, so you can see its choices before trusting it. `/route stats` reads the log and says whether the go-live bar is met. That bar is checked by audits: a stronger model reads the transcript around a sample of the router's steps and says whether the level was right, too low or too high.

### How the defaults were picked

The defaults, Haiku at high effort asked at a turn's start and when the work changes, with the 0.75 bar, came from an offline replay of 400 recorded steps against a stronger model's labels. On the held-out half, that setup agreed with the labels 11 points more often than running every step at your level. It picked too low a level on 6% of steps and changed level 0.28 times a turn, for about $0.002 a turn.

The cheapest candidate, Haiku at low effort, also met the bar. It changed level only 0.11 times a turn, so it was barely routing. The full tables are in [the replay report](router/2026-11-23-replay.md), and [`tools/router-eval/`](../tools/router-eval/) reruns it.
