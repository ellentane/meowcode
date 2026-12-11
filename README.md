# meowcode-src

Meowcode is upstream's CLI with the fork's changes replayed on every release: a rebrand, the pink
cat and pastel themes, a few fixes, and `/update`. This repo holds only those changes and the
tooling that applies them. The program's source (`src/`) is generated.

```
customize/            the fork itself
  rebrand.js            brand rules: phrases, words (string/comment text only), renames
  rebrand-exact.js      whole-literal swaps (docs links, brand spellings in prose)
  patches/NN-*.js       anchored patches: apply + assert, run in order after the rebrand
  added/src/            files the fork adds (mascot, the sprite cat and its keeper, cell segmenter, /update and its dialog, yolo mode)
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
bun fork guide           regenerate the subagent guide's model entries from Anthropic's docs
```

`/rewind` opens the normal checkpoint picker. `/rewind last` (or `/rewind reply`)
rewinds just the latest visible assistant response, including its streamed thinking/text
blocks, while keeping the user request and working files. It uses the native conversation
rewind and saves the retained head so the removed response stays out after restarting.
It does not send a retry; enter your next message when ready.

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

## The cat

The pink cat is the 1990 neko sprite, coloured from your theme, with a collar and a bell. In kitty
(or any terminal that answers upstream's kitty graphics probe) it is drawn as a real image above the
text, at pixel precision, and roams anywhere on the screen: it stands on the top of a block of text
(or the prompt box) and goes on over it, so a full screen doesn't hide it. Elsewhere, in tmux and in
terminals without kitty graphics, you get the text cat instead: the same cat in block characters,
drawn only on blank cells. What it does tells you something true: it paces or watches while the
model works, pounces when a Bash command starts, reads along during Read and Grep, paws at the keys
during Edit and Write, stretches when a turn ends well, startles at errors, sits by the prompt with
`?` when the session needs you and sleeps when nothing happens. While you type it only does calm
things and watches the cursor; your prompt saying its name or "meow" brings it over. In fullscreen
(where the terminal reports the mouse) you can click it to pet it, drag it to carry it, click blank
space to send it after a spot, and click the yarn to knock it along. It has a mood, energy and a
bond with you that carry across sessions in `meowcode/pet.json` under the config directory; nothing
it feels goes down because you were away.

There is one cat for the machine, shared by every window. One session, the keeper, runs it and every
window draws the part of the cat that is inside it, so nothing is handed over and nothing is
doubled. They talk over a Unix socket in `$XDG_RUNTIME_DIR/meowcode` (a directory only you can
enter); if the keeper's window closes, another session takes over from where the cat was. Without
`$XDG_RUNTIME_DIR` the sessions can't meet, and each keeps a cat of its own. A session still on an
older Meowcode keeps its own cat too, until it restarts. Each window is a room of its own. On
Hyprland, where two windows on a visible workspace sit side by side, the cat walks off the side of
one and into the next (half in each while it crosses) and on over the gap between them, terminal
margins included; where the next window's floor is too high to hop up to, it claws up the side
and leaps across. Where one window sits right on top of another, it drops through the upper one's
floor and falls in through the lower one's top, and climbs back up a side of the lower one (or up
the middle, where the two only overlap there) into the upper one. A session that needs you (a
permission question) pulls it over to sit by that prompt with `?`, and it stays there until the
session has its answer. Otherwise it follows you: look at another window for a second and it sets
off for it, through the windows between when it is further away (asleep, it lets you look a few
seconds more, then gets up with a stretch). The window it left by a side
shows paw prints toward where it went for a minute. A window it can't walk or climb to (another
workspace, or no Hyprland) gets it through the door: focus that window for a few seconds and the
cat leaves the old one and comes in on the floor at the side nearest it (from a window above or
below, down through the top or up through the floor); `/cat come` calls it from either. Switching to another workspace leaves the cat where it was until
you come back or call it. Each session finds its window by setting its terminal title to a token
for a moment, and again when that window closes or a terminal attaches to it. A window that can't
show the cat is no room: a session stopped with ctrl+z, one whose screen was handed to a background
session, and a background session nobody is attached to. An attached background session draws the
sprite when the terminal attached to it is kitty.

`/cat` says how it is and where; `/cat pet`, `play` (a yarn ball), `treat`, `name <name>`, `nap`,
`wake`, `come` (to this window), `off` and `on` (this window only: a window with the cat off isn't a
room). In a window the cat isn't in, pet, play, treat, nap and wake tell you which window it is in.
`/config` has a "Cat" row: off, calm (never walks), adaptive (the default) or lively;
`MEOWCODE_CAT=off` turns it off for one run. Reduced motion keeps it in place; with a screen reader
there is no cat. Anything that goes wrong in it hides it in that window for the session and writes
one line to `meowcode/cat.log`; if the keeper fails three times in a minute the cat stops in every
window until you log out, or until you turn it off and on in `/config`.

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

## Subagent control

The Agent tool lets the model choose, per subagent, whether it inherits the conversation, which
model it runs and at what effort. The tool description carries a guide
(`customize/added/src/meow-subagent-guide.js`) with each current model's price, its scores by
effort and its failure modes, so the choice rests on measurements rather than habit.

The guide has one entry per family (haiku, sonnet, opus, fable), for the newest model of that
family the release's code names. Most of it comes from Anthropic's public docs, keyed by model
id: `bun fork guide` looks the model's page up in `platform.claude.com/llms.txt` and copies its
name, API id, price and one-line description as written, and a model (Opus, through `claude -p`,
answer cached by the prompt's hash) condenses the model's prompting guide into *Use for*, *Not
for*, *Failure modes* and *Effort*. A model without a prompting guide gets the facts alone. The
result is the committed `customize/added/src/meow-subagent-models.js`, so `bun fork build` stays
offline and the tool description doesn't change between builds. It records a hash of what it
was made from; `bun fork update` regenerates it only when the release's models or the docs
changed (about a dollar of model time when all four change), and customize warns, naming
`bun fork guide`, when the release knows a model the file doesn't describe. Scores and
head-to-head comparisons aren't in the docs: they are kept by hand in
`customize/added/src/meow-subagent-measured.js`, each tagged with the exact model ids it was
measured on. An entry shows only while every id it names is its family's current model, so
when Fable 5.2 arrives, Fable 5.1's scores and "only when the user asks for it by name" drop out
on their own until they are measured again. The rest of the guide (when to delegate, context,
effort, writing the prompt) is written by hand.

`inherit_context` starts the child with the conversation. A general-purpose agent on the
parent's model is a true fork (same messages and tools, prompt cache reused); any other type or model gets a condensed briefing
(`meow-subagent-briefing.js`) in which earlier tool output is shortened, within 40,000 tokens
(8,000 for a teammate, whose spawn prompt upstream also stores). Reminders, hook output and other
messages the harness adds for the model are left out of it; what you typed while a turn ran is
kept, inside that turn.
`subagent_type: "fork"` works without `CLAUDE_CODE_FORK_SUBAGENT`; set it to `false` and a requested
fork becomes a briefing. A fork launched from inside a fork is refused, and `inherit_context` from an
agent that itself inherited gets a briefing. `effort` is `low`, `medium`, `high` or `xhigh`; `max`
is not available to subagents, workflow agents or routing and becomes `xhigh` with a note, and any
other value outside the levels becomes `high` (an integer, as upstream reads one) or `medium`. The
one exception is `CLAUDE_CODE_EFFORT_LEVEL=max`: the env level is every request's effort, so
subagents run at `max` too where the model has it. A fork
with its own effort keeps the parent's cache. Every launch result ends with one line saying what ran,
for example `model: sonnet (capped from opus) · effort: medium · context: briefing (38k tokens)`.

Two `/config` entries cap the choice: "Subagent max model" (off, haiku, sonnet, opus, fable, ordered
in that way) and "Subagent max effort" (off, low, medium, high, xhigh). Both are off by default. A
value above the cap is lowered to it, so a capped model can turn a fork into a briefing. Teammates
launched through the Agent tool are capped too (their model, and the effort their definition sets).
The env overrides still win over the caps: `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`,
`CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_COORDINATOR_FORCE_WORKER_INHERIT_MODEL`.
`CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` is different: it wins over a workflow script's `model`, and
the caps apply after it.

"Subagent prompt check" (on, warn only, off; on by default) sends a bad prompt back to the model
before anything is spent. It rejects a prompt that is too short to stand alone, one with no stated
deliverable, pressure emphasis (CRITICAL, MUST, NEVER, all-caps runs, `!!`) and a request to write
out reasoning. Code fences, backtick spans, tagged blocks and quoted lines are ignored. Milder
habits ("think step by step", "be thorough") only add a note to the launch line. The check runs in
the Agent tool's input validation, so a bounced prompt never reaches a permission prompt or a hook.
If the same rule fails twice in a row for the same description, the second call launches with the
problem as a note. Workflow script agents and SDK agents are not checked.

The harness also appends Meow's recommended paragraphs to the subagent's system prompt (to the head
of the first user message on a fork): keep working, verification, no extra review rounds and the
current date, each for the model, effort and tools it applies to. Agents resumed through
SendMessage get the same paragraphs they started with.

The footer row of a running subagent reads `○ Explore  Opus 5.5 ◐ medium  Map the tool internals`:
agent type, model, effort, then the purpose given at launch. A narrow terminal shortens the purpose
first.

Workflow scripts take an `effort` option on `agent()` beside `model`. The caps, the paragraphs and
the footer apply to them, and the workflow-authoring reference carries the same guide.
`SendMessage` takes an `effort` for a running subagent or teammate: it applies from the recipient's
next request, within the caps, and its footer row updates, once the message is delivered (an
undelivered one changes nothing). Under `CLAUDE_CODE_EFFORT_LEVEL` SendMessage refuses the change. A running agent's model cannot change.

The effort router picks the main session's effort for every agent step. A small model reads a
short digest of the turn (your request, the last step's tool calls and their results, its own
last three decisions) and answers with a level, a confidence, the kind of work and a reason of at
most 15 words. Your `/effort` level is the centre: it goes lower for reading, searching, known
commands and routine edits, stays at your level for normal work and goes higher for debugging
after a failure, design choices and the final check before reporting done. It never routes to
`max`, though it may lower from yours. It replaces self-routing: the `Route` tool, the per-turn
note and the route log are gone, and the old log is still read as the "self-routing" period.
Only the interactive main session is routed; subagents, forks, headless and SDK runs are not, and
headless runs are not logged either.

"Effort router" in `/config` is off, shadow or on, off by default. Off runs no router at all but
still logs each step at your level, as a baseline. Shadow asks the router at every step it would
and logs the level it would have set, but applies nothing: the conversation is the same as with
the router off. On applies the decisions. An old `subagentSelfRouting: true` with no router mode
saved reads as shadow, so turning on self-routing before now leaves the router watching, not
acting. Three more rows sit beside it. "Router model" is `haiku-low`, `haiku-medium`,
`haiku-high` (the default), `sonnet-low` or `sonnet-medium`. "Router timing" is `points` (the
default) or `step`: step asks at every step, points asks at a turn's start, when the step's tools
change category (reads, edits, shell, agents), after a failed step and every 8 steps otherwise.
"Router transcript rows" (on by default) shows each change as a dim row in the transcript,
`router → medium · reading test output`, which the model never sees. Three settings have no row
and are set by hand in the global config (`.claude.json` in the config directory, where `/config`
saves): `routerBudget`, the router's monthly spend in dollars (default 20), `routerAuditBudget`,
the audits' (default 5), and `routerAuditModel`, `opus-medium` (the default), `opus-high` or
`sonnet-medium`.

A level changes only when the router is at least 0.75 confident, and after a change it holds for
2 steps unless a failed step calls for a raise. A confident raise that comes during those 2 steps
waits and applies when they end, unless a newer decision replaces it; a lower one is dropped. The
defaults (`haiku-high`, points timing, 0.75)
come from an offline replay of 400 recorded steps against a stronger model's labels
([docs/router/2026-11-23-replay.md](docs/router/2026-11-23-replay.md)). On the held-out half
`haiku-high` agreed with the labels 11 points more often than running every step at your level,
picked too low a level on 6% of steps, and changed level 0.28 times a turn. `haiku-low` also met
the bar more cheaply but hardly ever changed level, and with step timing no candidate that routed
kept too low under 10%.
`subagentMaxEffort` and a permission layer's turn effort cap how far the router raises a level
but never pull it below yours; the model's own ceiling caps everything. A hook's turn effort or
`CLAUDE_CODE_EFFORT_LEVEL` holds the level, and the router stands aside. An `/effort` change
resets it to your new level. Each user turn starts from your level.

A decision for the next step starts when the main model's tool calls go out and runs while the
tools run. If it is back when the next request is built, it applies there; otherwise the level in
force holds and the decision waits for the next step. In mode on a turn's first request waits up
to 1.5 seconds for its decision. A mid-turn change adds one short line to the tool results,
`<system-reminder>Effort: medium.</system-reminder>`, because the API only applies a new
per-message effort after new input; the line is stored with the turn, so history stays
append-only and the prompt cache holds. The router stands down where a request can't carry a
per-message effort, where the model has no effort, before a session's first message, after three
failed router calls in a row (for the rest of the session: compaction keeps the pause, and
`/clear` starts a new session, which lifts it) and once `routerBudget` is spent for the month (a
UTC month, as the log's files are). Once a request on a model has stood down because it can't
carry a per-message effort or any effort, or a hook's effort held a turn's first request, the
turns after it make no routing call and don't wait (the classifier still reads each message)
until a request can be routed again; the first turn after such a change still asks once.
A router timeout (8 seconds), error or unreadable answer keeps the level in force; no router
problem ever fails a request. The footer reads `◐ xhigh → ● medium (router)` while a routed level
is in force, and the spinner says "with medium effort (router)".

`/route stats [7d | 30d | all]` (7 days by default; plain `/route` is the same) reads the log.
It shows the router's calls, cost, latency and how often a decision was ready in time; requests
by the level they ran at against yours, by kind; output, cost and time per step at each level and
an estimate of what downshifts saved and raises spent, less the router's own cost; how often your
next message was a correction after turns with a downshift, a raise or neither, interrupts, redone
edits and audit verdicts; off, shadow and on turns against each other and the self-routing
period; and the last ten decisions. On shadow data it says whether the go-live criteria are met
(audits right or one level off on at least 80% of steps and too low on at most 10%, over at least
20 audits), and it flags the rollback trigger: corrections after downshifted turns 5 points above
turns at your level over two weeks, or the router pausing in more than 5% of sessions. The router
picks different levels for different work, so these groups differ for that reason too; the report
says so beside each comparison.

Audits check the router against a stronger model. Steps the router acted on are sampled at a rate
that keeps the expected spend within `routerAuditBudget`, with changes of level, raises and the
first step of a turn sampled more often. The auditor reads the transcript around the step and
answers right, too low or too high, with the level it would have used. Audits run in the
background, a few at a time, once the session has been idle for a minute, and `/route audit` runs
up to ten pending ones now and sums up their verdicts. In shadow and on, the router model also
classifies each of your messages against the previous turn (correction, follow-up, approval, new
task or other), which is where the correction rates come from.

Everything is logged to `meowcode/router/router-YYYY-MM.jsonl` in the config directory
(`~/.local/share/meowcode/config` under the launcher), one file per month, the directory mode
0700 and the files 0600. A line is written for each main-loop request (the level it ran at and
why, the decision, the router's tokens and cost, the request's usage, cost and timing, tool names
and their outcome), for each turn, for each classified message, for each audit and for pauses,
mode changes and stand-downs. No prompt text, digest, tool output, file path or command is
stored: reasons and audit notes are the model's description of the kind of work, with anything
that looks like a path or a long id redacted, and audits find their content through the session
and request ids in the transcript. Several sessions write to the same file, a whole line at a
time. The router's calls count in the session's `/cost`. In the replay `haiku-high` at points
timing cost about $0.002 a turn; the classifier is the spec's estimate of about $0.0002 a message,
which the replay did not measure; audit sampling plans on $0.05 an audit until the log has its own
figure. `routerBudget` and `routerAuditBudget` cap the month.

Every Agent launch is logged to `meowcode/subagent-log.jsonl` in the same config directory: the
agent type, the model as capped, the effort as resolved, the context path (with the briefing's
size), the description, whether it ran in the background and the prompt check's verdict (passed,
warned, or launched after a repeat failure). Each prompt the check sends back gets a line with the
rules it broke, and each launch gets one when it ends (completed, failed or killed, foreground or
background): its duration, upstream's token figure for it, and the usage and credited cost of its
own requests (a subagent it launched counts on its own line). `/subagents stats` reads the log:
launches by model and effort and by context path, each with the share completed, the median time,
tokens and cost, then the bounces by rule and the share of checked calls bounced. Teammates,
remote agents and workflow agents are not logged. The same care applies: harder tasks get bigger
models and more effort, so the rows are not a controlled comparison.

## GPT models

GPT models from your ChatGPT plan run in Meowcode as the main model, through "Sign in with ChatGPT".
`/openai login` signs in once in the browser (the first time it says that GPT use counts toward the
plan's limits, as in Codex); `/openai status` shows the account, the plan and this session's prompt
cache rate, `/openai models` the models on your plan, and `/openai logout` signs out and revokes the
sign-in. After the first sign-in, restart Meowcode: `/model` then lists the plan's models, labelled
"ChatGPT plan", and `gpt` names the setting `gptDefault`, else the first model on the list. `/cost`
shows GPT usage as plan-billed.

Caching works as it does in Codex: every request carries a `session-id` header equal to its
`prompt_cache_key`, and each request repeats the previous one exactly and only appends to it, so
from the second request on nearly all of the prompt is read from the cache. The first request of a
session or of a new subagent is paid in full, the tool list included, and so is the first request
after a compaction. A mid-session `/effort` change costs one uncached request, which is why the
effort router stays off for GPT. If the cache misses twice in a row Meowcode says so once; `bun fork
smoke providers` runs a live check, by hand, that compares Meowcode's cache rate with Codex's on the
same task. `--provider openai|google` runs one section only, `--bin <path>` tests a given build
instead of the installed one, and `--tree <dir>` names that build's source tree (the Google
section reads its quota line from it). The Google section runs a tool turn, an image, a resume, a
compaction, an `xhigh` request and a cache comparison with `agy`, through a relay that caps its
requests and uncached tokens.

Tokens live in `providers/openai.json` in the config directory (mode 0600) and are refreshed on
their own; a GPT model that is not signed in stops with "GPT models need `/openai login`", and
Meowcode never falls back to Claude by itself.

## Gemini models

Gemini models from your Antigravity plan run in Meowcode as the main model, through the Google login
that agy (the Antigravity CLI) already holds. This needs agy installed and signed in, and Linux: the
login is read from the Secret Service keyring with `secret-tool`. `/gemini login` links that login
once: it reads the account's project, plan and model list from Google and writes a link record, and
the first time it says what the two workarounds below risk. Meowcode only reads the keyring, never
writes it, and never keeps the refresh token; when the access token is about to expire it runs
`agy models`, which makes agy refresh its own. `/gemini status` shows the account, the token's
minutes left, the quota Google reports, this session's prompt cache rate and the User-Agent
Meowcode sends; `/gemini models` lists the account's models (`--refresh` fetches the list again);
`/gemini logout` removes the link record and the list and leaves agy signed in. After the first
link, restart Meowcode: `/model` then lists the account's models, labelled with the plan, and
`gemini` names the setting `geminiDefault`, else the first model on the list.

Google refuses requests that don't identify as Antigravity, so Meowcode's requests send agy's
`antigravity/` User-Agent, and its system prompt goes in the first user message instead of the
system instruction. Google's terms forbid third-party use of this login, and both workarounds raise
the risk of action against the Google account; use an account you can afford to lose.

Caching reads back all but the last 2,049 tokens of each prompt, as long as each request repeats
the previous one exactly and only appends to it. The first request of a session or of a new
subagent is paid in full. A mid-session `/effort` change costs one uncached request, which is why
the effort router stays off for Gemini. If the cache misses twice in a row Meowcode says so once.

The link record is `providers/google.json` in the config directory (mode 0600, no token); a Gemini
model that is not linked stops with "Gemini models need `/gemini login`", and Meowcode never falls
back to another model by itself. The Agent tool offers Gemini to subagents, and a subagent may
name it, only after `google` is added to "Subagent providers" in `/config`. A Gemini main session's
own forks, `/btw`, `/fork`, `/subtask`, observers, model-less forked skills and launches that name
no model run on Gemini while that setting is left at its default; once a list is saved there, "none"
included, they run only if it holds `google`.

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
   A release with a names map (`tools/fork/names-maps/<v>.json`) and no commit on `upstream`
   is named from the map instead: per file of the pristine release, where it goes and what each
   of its bindings is called (by its place in a fixed walk of the module), and nothing of the
   code. Replaying it runs the same apply, export and move steps as a carry and gives the tree
   it was exported from, byte for byte, with no earlier tree and no model: that is how a clone
   without the `upstream` branch gets 2.1.337. The branch wins when it holds the release (the
   map is made from it: `bun fork names --export-map <v>`); the map wins over a carry.
   `bun fork names <v>` runs this stage alone.
   An update then regenerates the subagent guide's model entries for the release (see
   [Subagent control](#subagent-control)). A changed file is committed once its build is
   verified, and only on `main`; a build that fails puts the committed file back. Fetching the
   docs, asking the model or the entries' own checks may fail; the update then keeps the
   committed entries, logs why and goes on.
3. **customize**: rebrand (code, then text and zstd assets), copy `added/`, run every patch and
   its assert. Gates: no brand terms left anywhere, every patch asserted, patched modules parse.
   When customize fails in an update, the update repairs it (`tools/fork/stages/repair.js`) the
   way it is done by hand. A headless agent on the installed build gets the failure, the new
   tree and the upstream diff, and changes only `customize/` until customize passes. Then
   customize, build, verify and the drill run on the fix, and a second agent reviews it against
   each patch's intent. If all of that passes, the pipeline commits the fix in this repo's style
   and installs; `/update` and the notification name the patches and the commit. A failed gate or
   a rejected review goes back to the agent once. Anything short of a commit restores
   `customize/`, saves the attempt under `~/.local/share/meowcode/fork/repairs/` and stops as
   before. No repair runs while `customize/`, `tools/` or `test/` has uncommitted changes, or
   from `bun fork build`. `MEOWCODE_REPAIR=off` turns repair off. `MEOWCODE_REPAIR_MODEL`
   (default `claude-opus-5-5`) and `MEOWCODE_REPAIR_BUDGET` (USD per agent run, default 15)
   tune it.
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

Private changes that should not live in this repo go in an overlay: a directory laid out like
`customize/` (`patches/NN-*.js`, `added/src/`, optionally `test/`). Customize applies it as if it
were part of `customize/`: its added files are copied with ours (replacing one is an error) and
its patches run in number order with ours, written the same way (they import the helpers as
`../../tools/fork/lib/patch.js`). It is `MEOWCODE_OVERLAY` if set (`off` or empty for none),
else `~/.local/share/meowcode/overlay` if it exists. The build id covers its files, the brand gate
covers what it adds, and `bun fork status` and `doctor` say which overlay is in use. A failing
overlay patch stops customize with the overlay named; repair never runs for it, since repair only
edits `customize/`. Verify runs this repo's tests only.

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
