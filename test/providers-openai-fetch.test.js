import "./support/openai-env.js";
// OpenAI behind the provider fetch, against the local fake (test/support/fake-openai.js): the
// fixed headers and the session-id, the refresh after a 401 or OpenAI's bare 400 on an expired
// token, the sign-in's failures, Esc during a refresh, abortProviderRequests and the first-failure
// logs. The composition root (meow-provider-client.js) runs from the built tree at MEOWCODE_SRC,
// in this process and in child processes for start-up. Nothing here reaches the real OpenAI or
// the real config directory.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLIENT, MODELS_JSON, ROWS, V1_STORE, cleanProviders, configDir, dirLock, seedOpenAI } from "./support/openai-env.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { removeWhenGone } from "./support/temp-dir.js";
import { loadFixture, oaCompleted, oaIncomplete, oaStream, oaText } from "./support/openai-stream.js";
import { MSG_URL, post, sseEvents, user } from "./support/fake-provider.js";
import { openTree } from "../tools/fork/lib/patch.js";
import { factoryOf } from "../customize/patches/75-provider-routing.js";
import { _resetRegistry, reloadForeignList, setForeignSettingsReader } from "../customize/added/src/meow-models.js";
import { createOpenAIAuth, readStore } from "../customize/added/src/meow-openai-auth.js";
import { writeModelCache } from "../customize/added/src/meow-openai-models.js";
import { openaiTranslator } from "../customize/added/src/meow-openai-wire.js";
import { markedErrorBody } from "../customize/added/src/meow-provider-seam.js";
import {
  _resetProviderState, abortProviderRequests, createProviderFetch, registerProvider,
} from "../customize/added/src/meow-provider-fetch.js";

const SRC = process.env.MEOWCODE_SRC ? path.resolve(process.env.MEOWCODE_SRC) : null;

// Before any module of the tree loads: every Anthropic credential the environment can carry set
// to a marker, as 1a's routing test does, so a leak shows in what the fake records.
const MARKED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "MEOWCODE_OPENAI_API_BASE", "MEOWCODE_OPENAI_AUTH_BASE"];
const saved = Object.fromEntries(MARKED.map((key) => [key, process.env[key]]));
Object.assign(process.env, { ANTHROPIC_API_KEY: "sk-ant-SEAMKEY", ANTHROPIC_AUTH_TOKEN: "SEAMTOKEN", ANTHROPIC_CUSTOM_HEADERS: "X-Seam-Custom: SEAMCUSTOM" });

let fake, clock, auth, f;
const s = (ms) => Math.floor(ms / 1000);
const send = (body = {}, init = {}) => f(MSG_URL, { ...post({ model: "gpt-6.2-sol", stream: true, messages: [user("hi")], ...body }), ...init });
// removed after the file's tests, and by a watcher once the process ends, should afterAll never come
const childConfig = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-openai-child-"));
const childConfig2 = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-openai-child-"));
for (const dir of [childConfig, childConfig2]) removeWhenGone(dir);

beforeAll(async () => {
  fake = await startFakeOpenAI();
  process.env.MEOWCODE_OPENAI_API_BASE = fake.apiBase;
  process.env.MEOWCODE_OPENAI_AUTH_BASE = fake.authBase;
});
afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  for (const dir of [childConfig, childConfig2]) fs.rmSync(dir, { recursive: true, force: true });
  await fake.close();
});
beforeEach(() => {
  cleanProviders();
  clock = Date.now();
  seedOpenAI(configDir);
  _resetRegistry();
  _resetProviderState();
  fake.reset();
  auth = createOpenAIAuth({ fetchImpl: fetch, lock: dirLock, now: () => clock });
  registerProvider("openai", { translator: openaiTranslator, auth });
  f = createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1" }, { timeScale: 0.005, sleep: async () => {} });
});
afterEach(async () => {
  await auth.settled();
  cleanProviders();
});

test("a GPT request: fixed headers, session-id from the cache key, translated back", async () => {
  fake.script({ raw: [loadFixture("1-first-inference").response.stream] });
  const events = (await sseEvents(await send())).filter((e) => e.type !== "ping");
  expect(events.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text).join("")).toBe("Hello, world!");
  expect(events[0].message).toMatchObject({ model: "gpt-6.2-sol", id: expect.stringMatching(/^msg-oa-[0-9a-f]{32}$/) });
  const q = fake.requests("responses")[0];
  expect(Object.keys(q.headers).sort()).toEqual(await fake.controlHeaderNames({ "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer x", "session-id": "x" }));
  expect([q.headers["session-id"], q.body.prompt_cache_key, q.headers.authorization]).toEqual(["sess-1", "sess-1", "Bearer at-1"]);
});
test("401: one refresh and one retry with the new token", async () => {
  fake.script({ status: 401, json: { error: { code: "invalid_api_key", message: "bad" } } });
  await sseEvents(await send());
  const [q1, q2] = fake.requests("responses");
  expect(fake.requests("token").length).toBe(1); expect(q2.headers.authorization).toBe(`Bearer ${fake.auth.tokens().access}`); expect(q1.body).toEqual(q2.body);
});
test("a 401 after another process refreshed: the retry uses its token, no second refresh", async () => {
  // refresh(observed) gets the token the 401 answered, so the file's newer token counts as a refresh
  fake.script({ status: 401, json: { error: { code: "invalid_api_key", message: "bad" } }, before: () => seedOpenAI(configDir, { accessToken: "at-2", refreshToken: "rt-2" }) });
  expect((await send()).status).toBe(200);
  expect(fake.requests("token").length).toBe(0); expect(fake.requests("responses").map((q) => q.headers.authorization)).toEqual(["Bearer at-1", "Bearer at-2"]);
});
test("the bare 400 on an expired token: one refresh, one retry; again is terminal", async () => {
  // the token is handed out while valid, then expires before OpenAI answers
  const bare = () => ({ status: 400, json: { error: { message: "Bad Request", type: null, code: null } }, before: () => { clock += 700_000; } });
  seedOpenAI(configDir, { expiresAt: s(clock) + 600 });
  fake.script(bare()); expect((await send()).status).toBe(200);
  expect([fake.requests("responses").length, fake.requests("token").length]).toEqual([2, 1]);
  // the second bare 400 comes once the new token has expired too: terminal all the same, no second refresh
  fake.reset(); seedOpenAI(configDir, { expiresAt: s(clock) + 600 }); fake.script(bare()); fake.script({ ...bare(), before: () => { clock += 4_000_000; } });
  const res = await send(); expect(res.status).toBe(422); expect((await res.json()).error.message).toBe("Bad Request");
  expect(fake.requests("responses").length).toBe(2); expect(fake.requests("token").length).toBe(1);
});
test("the bare 400 on a valid token is terminal at once", async () => {
  fake.script({ status: 400, json: { error: { message: "Bad Request", type: null, code: null } } });
  const res = await send(); expect(res.status).toBe(422); expect(fake.requests("token").length).toBe(0); expect(fake.requests("responses").length).toBe(1);
});
test("a refresh that can't reach OpenAI: bounded retries, then unavailable; tokens kept", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) - 1 }); for (let i = 0; i < 4; i++) fake.auth.failNextRefresh("network");
  const res = await send(); expect(res.status).toBe(422);
  expect((await res.json()).error.message).toMatch(/^OpenAI is unavailable right now: couldn't refresh the ChatGPT sign-in/);
  expect(readStore().accounts[CLIENT].refresh_token).toBe("rt-1"); expect(fake.requests("responses").length).toBe(0);
  expect(fake.requests("token").length).toBe(4);   // the first request and three retries
});
test("Esc mid-refresh ends the request and stores the rotated token", async () => {   // Review Focus 1
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); fake.auth.refreshDelayMs(200);
  const esc = new AbortController(); const res = send({}, { signal: esc.signal });
  await Bun.sleep(50); esc.abort();
  await expect(res).rejects.toThrow(/abort/i);
  expect(readStore().accounts[CLIENT].access_token).toBe("at-1");   // ended at once, with the refresh still out
  await auth.settled();
  expect(fake.requests("token").length).toBe(1); expect(fake.requests("responses").length).toBe(0);
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: fake.auth.tokens().access, refresh_token: fake.auth.tokens().refresh });
});
test("a fold's deadline counts the wait for a refresh", async () => {   // ruling 41
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); fake.auth.refreshDelayMs(300);
  fake.script({ raw: [{ sleep: 200 }, oaStream(oaText("late"), oaCompleted())] });
  const ff = createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1", timeoutMs: 400 }, { timeScale: 1, sleep: async () => {} });
  const res = await ff(MSG_URL, post({ model: "gpt-6.2-sol", messages: [user("hi")] }));   // 360 ms: less than the refresh and the reply
  expect(res.status).toBe(422); expect((await res.json()).error.meow_provider.code).toBe("fold_timeout");
  await auth.settled(); expect(readStore().accounts[CLIENT].access_token).toBe(fake.auth.tokens().access);   // the refresh went on
});
test("the first replay rejection and the first unnamed 400 are logged once, without the body", async () => {
  const logged = []; const lf = createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1" }, { timeScale: 0.005, sleep: async () => {}, log: (m) => logged.push(String(m)) });
  const lsend = () => lf(MSG_URL, post({ model: "gpt-6.2-sol", stream: true, messages: [user("SECRET_PROMPT")] }));
  for (let i = 0; i < 2; i++) { fake.script({ status: 400, json: { error: { code: "brand_new_code", type: "invalid_request_error", param: "input[0]", message: "Nope." } } }); await lsend(); }
  const lines = logged.filter((m) => m.includes("brand_new_code"));
  expect(lines.length).toBe(1); expect(lines[0]).toMatch(/400.*invalid_request_error.*input\[0\].*Nope\./); expect(logged.join("\n")).not.toContain("SECRET_PROMPT");
  // a replay rejection: logged once, though the first is retried in replay mode and rejected again
  for (let i = 0; i < 3; i++) fake.script({ status: 400, json: { error: { code: "invalid_encrypted_content", type: "invalid_request_error", param: "input[3].encrypted_content", message: "Could not decrypt." } } });
  await lsend();
  const replays = logged.filter((m) => m.includes("invalid_encrypted_content"));
  expect(replays.length).toBe(1); expect(replays[0]).toMatch(/replay_rejected.*400.*invalid_encrypted_content.*invalid_request_error.*encrypted_content.*Could not decrypt\./);
  expect(logged.join("\n")).not.toContain("SECRET_PROMPT");
  _resetProviderState(); fake.script({ status: 400, json: { error: { code: "brand_new_code", type: "invalid_request_error", message: "Again." } } }); await lsend();
  expect(logged.filter((m) => m.includes("brand_new_code")).length).toBe(2);   // the once-flags go with the state
});
test("a name the translator drops is logged once", async () => {
  const logged = []; const lf = createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1" }, { timeScale: 0.005, sleep: async () => {}, log: (m) => logged.push(String(m)) });
  for (let i = 0; i < 2; i++) await sseEvents(await lf(MSG_URL, post({ model: "gpt-6.2-sol", stream: true, stop_sequences: ["STOP"], messages: [user("hi")] })));
  expect(logged.filter((m) => m.includes("dropped request name not sent: stop_sequences")).length).toBe(1);
});
test("signed out: GPT models need /openai login, nothing sent", async () => {
  seedOpenAI(configDir, { signedIn: false }); const res = await send();
  expect((await res.json()).error).toMatchObject({ message: "GPT models need `/openai login`", meow_provider: { provider: "openai" } });
  expect(fake.requests("responses").length).toBe(0);
});
test("the usage limit: one request, the plan line and the link", async () => {
  fake.script({ status: 429, json: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "You've hit your limit." } } });
  const res = await send(); expect(res.status).toBe(422);
  expect((await res.json()).error.message).toBe("You've hit your limit.\nUsing ChatGPT plan. Manage usage: https://chatgpt.com/settings/usage");
  expect(fake.requests("responses").length).toBe(1);
});
test("abortProviderRequests ends GPT requests only", async () => {
  fake.script({ raw: [oaStream(oaText("a")), { sleep: 5000 }] });
  const res = await send(); const events = sseEvents(res);
  await Bun.sleep(50);
  expect(abortProviderRequests("google", { kind: "terminal", message: "x" })).toBe(0);
  expect(abortProviderRequests("openai", { kind: "terminal", code: "signed_out", message: "Signed out of ChatGPT: run `/openai login`" })).toBe(1);
  expect(abortProviderRequests("openai", { kind: "terminal", message: "again" })).toBe(0);   // already ended, still unwinding
  expect((await events).at(-1)).toEqual(markedErrorBody("openai", { kind: "terminal", code: "signed_out", message: "Signed out of ChatGPT: run `/openai login`" }));
  for (let i = 0; i < 50 && !fake.requests("responses").at(-1).closed; i++) await Bun.sleep(10);   // the fake hears the close a moment later
  expect(fake.requests("responses").at(-1).closed).toBe(true);
  expect(abortProviderRequests("openai", { kind: "terminal", message: "x" })).toBe(0);
});
test("abortProviderRequests before the 200 answers the marked 422", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); fake.auth.refreshDelayMs(300);   // the request waits on a refresh
  const res = send({ stream: false });
  await Bun.sleep(50);
  expect(abortProviderRequests("openai", { kind: "terminal", code: "signed_out", message: "Signed out" })).toBe(1);
  const answer = await res; expect(answer.status).toBe(422);
  expect(await answer.json()).toEqual(markedErrorBody("openai", { kind: "terminal", code: "signed_out", message: "Signed out" }));
  expect(fake.requests("responses").length).toBe(0);
});
test("a skipped stop's follow-up keeps the session-id", async () => {
  fake.script({ events: oaStream(oaText("part"), oaIncomplete("content_filter")) });
  await sseEvents(await send());
  expect(fake.requests("responses").map((q) => q.headers["session-id"])).toEqual(["sess-1", "sess-1"]);
  expect(fake.requests("responses")[1].body.input.at(-1)).toEqual({ role: "user", content: [{ type: "input_text", text: "continue" }] });
});

// Ruling 68 (c): an id the list does not hold is refused before any request, and before any token.
const NO_LIST = "OpenAI is unavailable right now: the ChatGPT model list hasn't been fetched yet; run /openai models";
const refusedWith = async (res, failure) => { expect(res.status).toBe(422); expect(await res.json()).toEqual(markedErrorBody("openai", failure)); };
const nothingSent = () => { expect(fake.requests("responses")).toEqual([]); expect(fake.requests("token")).toEqual([]); };
test("an id the list does not hold is refused with the not-listed line, nothing sent", async () => {
  seedOpenAI(configDir, { rows: [ROWS[1]], expiresAt: s(clock) + 10 }); _resetRegistry();   // a due token too: no refresh for a refused request
  await refusedWith(await send(), { kind: "terminal", code: "not_listed", message: "gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use." });
  nothingSent();
});
test("with no model list at all, an id is refused with the no-list line, nothing sent", async () => {
  cleanProviders(); seedOpenAI(configDir, { rows: null, expiresAt: s(clock) + 10 }); _resetRegistry();
  await refusedWith(await send(), { kind: "terminal", code: "no_model_list", message: NO_LIST });
  await refusedWith(await send({ stream: false }), { kind: "terminal", code: "no_model_list", message: NO_LIST });   // a fold too
  nothingSent();
});
test("the gpt alias with no target gets the no-list line", async () => {
  cleanProviders(); seedOpenAI(configDir, { rows: null }); _resetRegistry();
  f = createProviderFetch({ provider: "openai", model: "gpt", cacheKey: "sess-1" }, { timeScale: 0.005, sleep: async () => {} });
  await refusedWith(await send({ model: "gpt" }), { kind: "terminal", code: "no_model_list", message: NO_LIST });
  nothingSent();
});
test("signed out, an unlisted id gets the login line first", async () => {
  cleanProviders(); seedOpenAI(configDir, { rows: [ROWS[1]], signedIn: false }); _resetRegistry();
  await refusedWith(await send(), { kind: "auth", code: null, message: "GPT models need `/openai login`" });
  cleanProviders(); seedOpenAI(configDir, { rows: null, signedIn: false }); _resetRegistry();
  await refusedWith(await send(), { kind: "auth", code: null, message: "GPT models need `/openai login`" });
  nothingSent();
});
test("a list that drops the id mid-session refuses its next request", async () => {
  await sseEvents(await send());
  expect(fake.requests("responses").length).toBe(1);
  writeModelCache(CLIENT, [ROWS[1]], { nowS: s(clock) }); reloadForeignList();
  await refusedWith(await send(), { kind: "terminal", code: "not_listed", message: "gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use." });
  expect(fake.requests("responses").length).toBe(1);
});
// Ruling 72 (a): the gpt alias keeps its target for the process; a reload that drops it leaves a
// target the fetch refuses, never a move to the next listed model.
test("a list that drops the gpt alias's target refuses its next request, never moving it", async () => {
  setForeignSettingsReader(() => ({ gptDefault: null }));
  try {
    f = createProviderFetch({ provider: "openai", model: "gpt", cacheKey: "sess-1" }, { timeScale: 0.005, sleep: async () => {} });
    await sseEvents(await send({ model: "gpt" }));
    expect(fake.requests("responses").map((q) => q.body.model)).toEqual(["gpt-6.2-sol"]);
    writeModelCache(CLIENT, [ROWS[1]], { nowS: s(clock) }); reloadForeignList();
    await refusedWith(await send({ model: "gpt" }), { kind: "terminal", code: "not_listed", message: "gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use." });
    expect(fake.requests("responses").length).toBe(1); expect(fake.requests("token")).toEqual([]);
  } finally { setForeignSettingsReader(null); }
});
// Ruling 72 (c): an id only the ownership ledger holds (a list once gave it) is refused before any request.
test("an id only the ownership ledger holds is refused, nothing sent", async () => {
  cleanProviders(); seedOpenAI(configDir, { rows: null });
  fs.writeFileSync(path.join(configDir, "providers", "owned.json"), JSON.stringify({ version: 1, owned: { "codex-mini-latest": "openai" } }));
  _resetRegistry();
  f = createProviderFetch({ provider: "openai", model: "codex-mini-latest", cacheKey: "sess-1" }, { timeScale: 0.005, sleep: async () => {} });
  await refusedWith(await send({ model: "codex-mini-latest" }), { kind: "terminal", code: "no_model_list", message: NO_LIST });
  nothingSent();
});
// Finding 4: count_tokens is no GPT request, so it never refreshes a token.
test("count_tokens with a due token answers its estimate and refreshes nothing", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 });                                  // inside the refresh window
  const res = await f(MSG_URL.replace("/messages", "/messages/count_tokens"), post({ model: "gpt-6.2-sol", messages: [user("hi")] }));
  expect(res.status).toBe(200); expect((await res.json()).input_tokens).toBeGreaterThan(0);
  expect(fake.requests("token")).toEqual([]);
  seedOpenAI(configDir, { signedIn: false });
  await refusedWith(await f(MSG_URL.replace("/messages", "/messages/count_tokens"), post({ model: "gpt-6.2-sol", messages: [user("hi")] })), { kind: "auth", code: null, message: "GPT models need `/openai login`" });
});

// Seeds `dir` (a temp dir) with `store` written raw or seedOpenAI(dir, seed), plus a model cache
// fetched at `modelsFetchedAt`, then imports the tree's composition root in a fresh process and
// waits for its start-up work to finish. In the binary, patch 82 calls startUpDecided once
// initializeClientState has decided interactivity (it also counts a stdout that is not a
// terminal as non-interactive, and the child's is a pipe); the child has no command-line run, so
// it calls it with the decision from -p alone, awaits it and prints a marker the test checks, so
// a "nothing was sent" assertion is about a start-up that finished. A child still running at
// CHILD_DEADLINE_MS is killed.
const CHILD_DEADLINE_MS = 15000;
const STARTED = "meowcode-startup-done";
async function startChild(dir, { store, seed, modelsFetchedAt, argv }) {
  if (store) {
    fs.mkdirSync(path.join(dir, "providers"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, "providers", "openai.json"), JSON.stringify(store, null, 2), { mode: 0o600 });
    writeModelCache(CLIENT, ROWS, { nowS: modelsFetchedAt, file: path.join(dir, "providers", "openai-models.json") });
  } else {
    seedOpenAI(dir, { ...seed, fetchedAt: modelsFetchedAt });
  }
  const script = `process.argv.push(...${JSON.stringify(argv ?? [])});
const { startUpDecided } = await import("${SRC}/meow-provider-client.js");
await startUpDecided(!process.argv.includes("-p"));
console.log("${STARTED}");
process.exit(0);`;
  const child = Bun.spawn(["bun", "-e", script], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir, MEOWCODE_OPENAI_API_BASE: fake.apiBase, MEOWCODE_OPENAI_AUTH_BASE: fake.authBase },
    stdout: "pipe", stderr: "pipe", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL",
  });
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, err).toBe(0);
    expect(out.trim().split("\n").at(-1), err).toBe(STARTED);
  } finally {
    child.kill("SIGKILL");
  }
}

// against the built tree (MEOWCODE_SRC), as 1a's routing test does
describe.skipIf(!SRC)("composition root", () => {
  beforeEach(async () => {
    (await import(`${SRC}/meow-models.js`))._resetRegistry();
    (await import(`${SRC}/meow-provider-fetch.js`))._resetProviderState();
  });
  test("cacheKeyOf and the stream key", async () => {
    const { cacheKeyOf, foreignFetchContext } = await import(`${SRC}/meow-provider-client.js`);
    const { providerCacheKey } = await import(`${SRC}/meow-provider-cache-key.js`);
    expect(cacheKeyOf({ agentId: "a", meowCacheKey: "p" })).toBe("p"); expect(cacheKeyOf({ agentId: "a" })).toBe("a");
    expect(cacheKeyOf(undefined)).toBe((await import(`${SRC}/vendor/lodash/is-equal.js`)).currentSessionId());
    // a fork sharing its parent's key keeps its own stream for the monitor; only the derived key is sent (ruling 40)
    expect(foreignFetchContext("openai", { model: "gpt-6.2-sol", agentContext: { agentId: "fork-1", meowCacheKey: "s-9" } })).toMatchObject({ cacheKey: providerCacheKey("s-9"), streamKey: "fork-1" });
    expect(providerCacheKey("s-9")).not.toBe("s-9");
    // WebSearch's inner request keeps the key and is a stream of its own for the monitor
    expect(foreignFetchContext("openai", { model: "gpt-6.2-sol", querySource: "web_search_tool", agentContext: { agentId: "fork-1", meowCacheKey: "s-9" } })).toMatchObject({ cacheKey: providerCacheKey("s-9"), streamKey: "fork-1:web_search" });
  });
  test("upstream's own client for gpt-6.2-sol reaches the fake OpenAI with no Anthropic credentials", async () => {
    const { name, file } = await factoryOf(openTree(SRC));
    const client = await (await import(path.join(SRC, file)))[name]({ model: "gpt-6.2-sol", maxRetries: 0, source: "repl_main_thread", agentContext: { agentType: "main", agentId: "s-9" } });
    await client.beta.messages.create({ model: "gpt-6.2-sol", max_tokens: 100, messages: [{ role: "user", content: "hi" }], system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=1" }, { type: "text", text: "You are" }] });
    const { providerCacheKey } = await import(`${SRC}/meow-provider-cache-key.js`);
    const q = fake.requests("responses").at(-1);
    expect(q.headers["session-id"]).toBe(providerCacheKey("s-9")); expect(q.body.prompt_cache_key).toBe(providerCacheKey("s-9"));
    expect(JSON.stringify(q)).not.toMatch(/SEAMKEY|SEAMTOKEN|SEAMCUSTOM|x-anthropic-billing-header|"s-9"/);
  });
  test("the token request's transport closes the socket when the auth's deadline aborts it", async () => {
    const { tokenTransport } = await import(`${SRC}/meow-provider-client.js`);
    fake.auth.failNextRefresh("hang");
    const deadline = new AbortController();
    const sent = tokenTransport(`${fake.authBase}/api/accounts/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=refresh_token&refresh_token=rt-1", signal: deadline.signal });
    for (let i = 0; i < 100 && !fake.requests("token").length; i++) await Bun.sleep(10);
    deadline.abort();
    await expect(sent).rejects.toThrow(/abort/i);
    for (let i = 0; i < 100 && !fake.requests("token")[0].dropped; i++) await Bun.sleep(10);
    expect(fake.requests("token")[0].dropped).toBe(true);
  });
  test("start-up never refreshes: an expired v1 token is upgraded and left alone", async () => {
    await startChild(childConfig, { store: V1_STORE, modelsFetchedAt: s(Date.now()) - 7200 });   // V1_STORE's token expired in November
    expect(JSON.parse(fs.readFileSync(path.join(childConfig, "providers/openai.json"), "utf8")).version).toBe(2);
    expect(fake.requests("token")).toEqual([]); expect(fake.requests("models")).toEqual([]);
  }, 20000);
  test("start-up lists a stale model cache once with a valid token, and never in -p", async () => {
    await startChild(childConfig, { seed: { expiresAt: s(Date.now()) + 3600 }, modelsFetchedAt: s(Date.now()) - 7200 });
    expect(fake.requests("models").length).toBe(1); expect(fake.requests("token")).toEqual([]);
    fake.reset(); await startChild(childConfig2, { seed: { expiresAt: s(Date.now()) + 3600 }, modelsFetchedAt: s(Date.now()) - 7200, argv: ["-p", "x"] });
    expect(fake.requests("models")).toEqual([]);
  }, 20000);
  test("start-up leaves a token that is due alone, and a fresh cache unlisted", async () => {
    const { refreshModelsIfStale } = await import(`${SRC}/meow-provider-client.js`);
    seedOpenAI(configDir, { expiresAt: s(Date.now()) + 200, fetchedAt: s(Date.now()) - 7200 });
    expect(await refreshModelsIfStale()).toBe("skipped");
    seedOpenAI(configDir, { expiresAt: s(Date.now()) + 3600 });
    expect(await refreshModelsIfStale()).toBe("fresh");
    seedOpenAI(configDir, { signedIn: false, fetchedAt: s(Date.now()) - 7200 });
    expect(await refreshModelsIfStale()).toBe("signed-out");
    expect(fake.requests("models")).toEqual([]); expect(fake.requests("token")).toEqual([]);
    seedOpenAI(configDir, { expiresAt: s(Date.now()) + 3600, fetchedAt: s(Date.now()) - 7200 });
    fake.setModels({ models: [...MODELS_JSON.models, { ...MODELS_JSON.models[0], slug: "gpt-7-nova", display_name: "GPT-7-Nova" }] });
    const { registryEntry } = await import(`${SRC}/meow-models.js`);
    expect(registryEntry("gpt-7-nova")).toMatchObject({ provider: "openai", listed: false });   // a gpt-* id no list names (ruling 68)
    expect(await refreshModelsIfStale()).toBe("refreshed"); expect(fake.requests("models").length).toBe(1);
    expect(registryEntry("gpt-7-nova")).toMatchObject({ provider: "openai", listed: true, displayName: "GPT-7-Nova" });   // the running process sees the new list
  });
});
