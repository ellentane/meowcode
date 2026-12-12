# GPT and Gemini as the main model

Meowcode can run GPT models from a ChatGPT plan and Gemini models from an Antigravity plan in the same terminal, with the same tools, permissions, subagents and prompt cache discipline as the Claude models. Nothing is on until you sign in, and nothing falls back from one provider to another behind your back.

<p align="center"><img src="../assets/model-picker.svg" alt="The /model picker with three tabs: Claude, ChatGPT plan and Antigravity plan, the ChatGPT tab open" width="700"></p>

The picker above came from a session against the repo's fake provider, with made-up models on made-up plans. No account was used.

## Signing in

| Command | What it does |
|---|---|
| `/openai login` | signs in with ChatGPT in the browser, once |
| `/openai status` | the account, the plan and this session's prompt-cache rate |
| `/openai models` | the models on your plan |
| `/openai logout` | signs out and revokes the sign-in |
| `/gemini login` | links the Google login that `agy` (the Antigravity CLI) already holds |
| `/gemini status` | the account, minutes left on the token, the quota Google reports, the cache rate, the User-Agent sent |
| `/gemini models` | the account's models (`--refresh` asks again) |
| `/gemini logout` | removes the link and leaves `agy` signed in |

After the first sign-in, restart Meowcode. `/model` then lists the plan's models under their own tab, and `gpt` and `gemini` work as aliases for the setting `gptDefault` or `geminiDefault`, else the first model on the list.

GPT tokens live in `providers/openai.json` in the config directory, mode 0600, and refresh on their own. The Gemini link is `providers/google.json`, with no token in it: Meowcode reads agy's login from the Secret Service keyring with `secret-tool`, never writes the keyring, and when the access token is about to expire it runs `agy models` so that agy refreshes its own. That keyring read makes Gemini Linux only.

## The risk, plainly

The two sign-ins are not equally safe.

GPT goes through OpenAI's own route for open-source apps, "Sign in with ChatGPT". The first `/openai login` registers your install as a client called Meowcode, and requests go to `api.openai.com` with only the documented headers. The route is still a preview, your plan pays for every request, and ChatGPT lets you set a weekly cap per app.

Gemini borrows agy's login, and Google refuses requests that don't look like they come from agy. Meowcode therefore sends agy's `antigravity/` User-Agent and puts its system prompt in the first user message instead of the system instruction. Google's terms forbid third-party use of this login, and Google has suspended accounts over it.

Use an account you can afford to have restricted, Google's above all. Signing in is the opt-in, and the two `logout` commands undo it. [The backends fact sheet](2026-11-26-backends.md) has the sources, with dates.

## How a request gets there

Upstream speaks one protocol, Anthropic's Messages API. The provider support is built so that upstream never has to know anything else exists.

```mermaid
flowchart LR
  L[upstream's query loop] -->|Messages API request| R{registry:<br/>whose model?}
  R -->|claude-*| A[Anthropic API]
  R -->|gpt-*| S[seam]
  R -->|gemini-*| S
  S --> O[OpenAI translator] --> OR[(Responses API)]
  S --> G[Gemini translator] --> GC[(Code Assist)]
  OR -. SSE events .-> S
  GC -. SSE events .-> S
  S -. Messages API SSE .-> L
```

- **The registry** ([`meow-models.js`](../../customize/added/src/meow-models.js)) answers one question: which provider owns a model id. `gpt` and every `gpt-*` id are OpenAI's, `gemini` and every `gemini-*` id Google's, listed or not. An id a provider ever listed stays owned for the life of the process, so a model can't quietly slide back to another provider. The registry also knows each model's context window, effort levels, image and media support, from the account's own model list first, then the providers' docs, then a short hand-kept table.
- **The seam** ([`meow-provider-seam.js`](../../customize/added/src/meow-provider-seam.js) and [`meow-provider-fetch.js`](../../customize/added/src/meow-provider-fetch.js)) is a `fetch` handed to upstream's own SDK client. It reads the request's method, path, body and abort signal, decides key by key what may cross, answers some things locally (token counting is an estimate), hands the rest to a translator, and streams the translator's events back as Messages API SSE. It never forwards an inbound header and never connects to the inbound URL.
- **The translators** ([`meow-openai-wire.js`](../../customize/added/src/meow-openai-wire.js), [`meow-gemini-wire.js`](../../customize/added/src/meow-gemini-wire.js)) are pure functions with no I/O. Each turns a Messages API request into the provider's own request, and the provider's stream and errors back into the seam's events. Gemini 3's thought signatures go back exactly where they arrived, because a missing one is a 400.
- **Seventeen patches** (75 to 91) wire it in: the routing, capabilities, errors, the picker's tabs, `/usage`, subagents, auto mode, thinking, and audio and video for Gemini's Read.

## Keeping the prompt cache

Both providers cache by prefix: a request is cheap only if it repeats the previous one byte for byte and appends to it. Upstream gets this right for its own API, and the translators keep it right on the way out.

Every earlier message must translate to the same bytes on every request. So the translators use a fixed key order, no clock, no counters and no randomness, and rebuild everything from the message alone. Anything that exists only on the wire, such as a follow-up that asks a stopped reply to continue, goes after every earlier item, so the next request still extends the last.

GPT requests carry a `session-id` header equal to their `prompt_cache_key`, as Codex sends them. The key is an HMAC of the session or agent id under a random salt kept per install ([`meow-provider-cache-key.js`](../../customize/added/src/meow-provider-cache-key.js)), so a provider never sees the same UUID that upstream sends to Anthropic. A fork that continues its parent's prefix keys on its parent's id, so it reads the parent's cache.

A monitor ([`meow-cache-monitor.js`](../../customize/added/src/meow-cache-monitor.js)) watches every request against the one before it in the same stream:

| Provider | A request misses when it read from the cache... |
|---|---|
| OpenAI | less than half of the previous request's input |
| Google | less than half of the previous prompt minus its last 2,049 tokens, once prompts reach 4,096 tokens |

The Google rule follows what live requests showed about its implicit cache. Two misses in a row show one warning row. Requests the cache can't be expected to serve, such as a model or effort change, a tool connecting, a compaction or a rewind, never count. The first request of a session or a new subagent is always paid in full. A mid-session `/effort` change costs one uncached request, so the effort router stays off for GPT and Gemini.

`bun fork smoke providers` runs a live check by hand against both. It compares Meowcode's cache rate with Codex's and agy's on the same task, and through a relay that caps its requests and uncached tokens it runs the Gemini side through a tool turn, an image, a resume, a compaction and an `xhigh` request. It needs you to be signed in.

## No silent fallback

A GPT model that isn't signed in stops with "GPT models need `/openai login`", and Gemini with its equivalent. Meowcode never switches to a Claude model, or to the other provider, to keep a turn going. You chose the model, and the plan it bills.

## Subagents, search and the rest

- **Subagents** can use GPT or Gemini only after `openai` or `google` is in "Subagent providers" in `/config`. Until then the Agent tool doesn't offer them and refuses a launch that names one. A Gemini main session's own forks, such as `/btw`, `/fork` and model-less skills, stay on Gemini under the default.
- **Auto mode** decides a GPT or Gemini model's tool calls the way yolo mode does, with yolo's guard, or with the classifier if you set "Foreign models in auto mode" to `classifier`. The classifier itself always runs on a Claude model, chosen by "Foreign classifier model".
- **WebSearch** made by a GPT or Gemini model runs on that model's own provider: the Responses API's `web_search` tool, or Code Assist's `googleSearch`. The results come back in the same blocks a first-party search gives, so the transcript looks the same.
- **Audio and video.** A Gemini model whose model list says it takes audio or video can Read a media file and hear or watch it. If the session later moves to a model that can't, the file becomes a short note in the request.
- **`/usage`** shows the ChatGPT plan's limit windows, from headers on replies that were coming anyway, and the Antigravity quota, from one call when you open it.
- **`/cost`** shows GPT and Gemini usage as plan-billed.

## Testing it without an account

Every rule above is tested against a fake provider ([`test/support/fake-provider.js`](../../test/support/fake-provider.js)) that serves the seam's own small wire format plus Anthropic-shaped and Google-shaped faces, on loopback. Every provider base URL defaults to a dead loopback port during tests, and a test base URL that isn't on this machine is ignored. A stray variable can't send a token anywhere. [Testing](../testing.md) has the rest.
