import { windowsFile } from "./support/provider-env.js";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import { _resetRegistry, contextWindowOf } from "../customize/added/src/meow-models.js";
import { markedErrorBody } from "../customize/added/src/meow-provider-seam.js";
import {
  _resetProviderState, createProviderFetch, foldDeadlineMs, registerProvider, useUpstreamApiTimeout,
} from "../customize/added/src/meow-provider-fetch.js";
import { fakeAuth, fakeTranslator } from "../customize/added/src/meow-fake-wire.js";
import { GeminiAuthProblem } from "../customize/added/src/meow-gemini-auth.js";
import {
  MSG_URL, fail, finish, open, post, sseEvents, startFakeProvider, text, thinking, tool, usage, user,
} from "./support/fake-provider.js";

const CTX = { provider: "fake", model: "fake-sol", cacheKey: "c1" };
const sleeps = [];
let refreshCalls = 0;
const DEPS = { timeScale: 1, sleep: (ms) => (sleeps.push(ms), Promise.resolve()) };
const auth = { token: (...a) => fakeAuth.token(...a), refresh: async () => { refreshCalls += 1; return true; } };
let fake, f, savedBaseUrl;
const send = (body, headers) => f(MSG_URL, post({ model: "fake-sol", messages: [user("hi")], ...body }, headers));

beforeAll(async () => {
  fake = await startFakeProvider();
  savedBaseUrl = process.env.MEOWCODE_FAKE_PROVIDER;
  process.env.MEOWCODE_FAKE_PROVIDER = fake.fakeUrl;
  registerProvider("fake", { translator: fakeTranslator, auth });
  f = createProviderFetch(CTX, DEPS);
});
beforeEach(() => { _resetProviderState(); _resetRegistry(); fake.reset(); sleeps.length = 0; refreshCalls = 0; });
afterAll(async () => {
  await fake.close();
  process.env.MEOWCODE_FAKE_PROVIDER = savedBaseUrl;
  registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });
  fs.rmSync(windowsFile, { force: true });
  _resetRegistry();
});

test("a terminal error before the stream is a marked 422", async () => {
  fake.script("fake", { status: 429, json: { error: { kind: "terminal", code: "usage_limit", message: "weekly cap reached" } } });
  const res = await send({ stream: true });
  expect(res.status).toBe(422);
  expect((await res.json()).error).toEqual({ type: "api_error", message: "weekly cap reached", meow_provider: { provider: "fake", kind: "terminal", code: "usage_limit" } });
  expect(fake.requests("fake").length).toBe(1);
});
test("retryable: first request plus 3 retries at 2, 4, 8 s, then unavailable", async () => {
  for (let i = 0; i < 4; i++) fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "upstream 503" } } });
  const res = await send({ stream: true });
  expect(res.status).toBe(422);
  expect((await res.json()).error.message).toBe("Fake provider is unavailable right now: upstream 503");
  expect(fake.requests("fake").length).toBe(4);
  expect(sleeps).toEqual([2000, 4000, 8000]);
});
test("a stated delay is waited; one over 60 s is terminal at once", async () => {
  fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "busy", retry_after_ms: 3000 } } });
  expect((await send({ stream: true })).status).toBe(200); expect(sleeps).toEqual([3000]);
  fake.reset(); sleeps.length = 0;
  fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "busy", retry_after_ms: 61000 } } });
  expect((await send({ stream: true })).status).toBe(422); expect(sleeps).toEqual([]); expect(fake.requests("fake").length).toBe(1);
});
test("auth: one refresh and one retry, then the provider's signed-out line", async () => {
  for (let i = 0; i < 2; i++) fake.script("fake", { status: 401, json: { error: { kind: "auth", message: "expired" } } });
  const res = await send({ stream: true });
  expect(res.status).toBe(422); expect((await res.json()).error.message).toBe("Signed out of the fake provider");
  expect(fake.requests("fake").length).toBe(2); expect(refreshCalls).toBe(1);
});
test("overflow: 400 with provider counts, else the estimate floored at M + 1; M is learned", async () => {
  fake.script("fake", { status: 400, json: { error: { kind: "overflow", message: "too long", tokens: 250000, limit: 150000 } } });
  const res = await send({ stream: true });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toEqual({ type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 150000 maximum" }); // no marker on a 400
  expect(contextWindowOf("fake-sol")).toBe(150000);
  fake.script("fake", { status: 400, json: { error: { kind: "overflow", message: "too long" } } });
  expect((await (await send({ stream: true })).json()).error.message).toBe("prompt is too long: 150001 tokens > 150000 maximum");
});
test("a drop before any block is retried inside the same stream", async () => {
  fake.script("fake", { events: [{ sleep: 10 }, { drop: true }] }); fake.script("fake", { events: [...text("ok"), finish({ kind: "end_turn" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake").length).toBe(2);
  expect(events.filter(e => e.type === "message_start").length).toBe(1);
  expect(events.filter(e => e.type === "content_block_start").length).toBe(1);
});
test("a drop after a finished block ends with an unmarked api_error event", async () => {
  fake.script("fake", { events: [...text("a"), { drop: true }] });
  const last = (await sseEvents(await send({ stream: true }))).at(-1);
  expect(last).toEqual({ type: "error", error: { type: "api_error", message: expect.any(String) } });
  expect(fake.requests("fake").length).toBe(1);
});
test("a drop inside an open block writes the error event and no content_block_stop", async () => {
  fake.script("fake", { events: [...open("partial"), { drop: true }] });
  const events = await sseEvents(await send({ stream: true }));
  const lastDelta = events.findLastIndex(e => e.type === "content_block_delta");
  expect(events.slice(lastDelta + 1).map(e => e.type).filter(t => t !== "ping")).toEqual(["error"]);
  expect(events.at(-1).error.meow_provider).toBeUndefined();
});
test("a terminal failure after the 200 ends the stream with the marked event", async () => {
  fake.script("fake", { events: [...text("a"), fail("terminal", "stop now")] });
  expect((await sseEvents(await send({ stream: true }))).at(-1)).toEqual(markedErrorBody("fake", { kind: "terminal", message: "stop now" }));
});
test("an empty reply is retried once, then an empty text block with end_turn", async () => {
  fake.script("fake", { events: [finish({ kind: "end_turn" })] }); fake.script("fake", { events: [finish({ kind: "end_turn" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake").length).toBe(2);
  expect(events.filter(e => e.type === "content_block_start").map(e => e.content_block)).toEqual([{ type: "text", text: "" }]);
  expect(events.find(e => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
});
test("skipped stop with nothing emitted resends the same request", async () => {
  fake.script("fake", { events: [finish({ kind: "skip", reason: "safety" })] }); fake.script("fake", { events: [...text("ok"), finish({ kind: "end_turn" })] });
  await sseEvents(await send({ stream: true }));
  const [q1, q2] = fake.requests("fake");
  expect(q2.body).toEqual(q1.body);
});
test("skipped stop after output: follow-up carries the partial reply and a user continue", async () => {
  fake.script("fake", { events: [...text("part"), finish({ kind: "skip", reason: "safety" }, usage(10, 1))] });
  fake.script("fake", { events: [...text(" rest"), finish({ kind: "end_turn" }, usage(12, 2))] });
  const events = await sseEvents(await send({ stream: true }));
  const q2 = fake.requests("fake")[1].body;
  expect(q2.followUp).toBe(true);
  expect(q2.messages.slice(-2)).toEqual([{ role: "assistant", content: [{ type: "text", text: "part" }] }, { role: "user", content: [{ type: "text", text: "continue" }] }]);
  expect(events.filter(e => e.type === "message_start").length).toBe(1);
  expect(events.filter(e => e.delta?.type === "text_delta").map(e => e.delta.text)).toEqual(["part", " rest"]);
  expect(events.find(e => e.type === "message_delta").usage).toMatchObject({ input_tokens: 22, output_tokens: 3 });
});
test("a half-finished tool call is dropped on a skipped stop", async () => {
  fake.script("fake", { events: [...text("x"), { t: "start", block: { type: "tool_use", id: "toolu_fk_3", name: "Read", input: {} } }, { t: "delta", delta: { type: "input_json_delta", partial_json: "{\"fi" } }, finish({ kind: "skip", reason: "safety" })] });
  fake.script("fake", { events: [...text("y"), finish({ kind: "end_turn" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(JSON.stringify(events)).not.toContain("toolu_fk_3");
  expect(JSON.stringify(fake.requests("fake")[1].body.messages)).not.toContain("tool_use");
});
test("the 5th counted stop in a row gives up; output resets the count", async () => {
  for (let i = 0; i < 5; i++) fake.script("fake", { events: [finish({ kind: "skip", reason: "recitation" })] });
  const res = await send({ stream: true });
  expect(res.status).toBe(200);
  expect((await sseEvents(res)).at(-1)).toEqual(markedErrorBody("fake", { kind: "terminal", message: "Fake provider stopped the reply: recitation" }));
  expect(fake.requests("fake").length).toBe(5);
  fake.reset();
  const skip = () => fake.script("fake", { events: [finish({ kind: "skip", reason: "recitation" })] });
  for (let i = 0; i < 4; i++) skip();
  fake.script("fake", { events: [...text("x"), finish({ kind: "skip", reason: "recitation" })] });
  for (let i = 0; i < 4; i++) skip();
  fake.script("fake", { events: [...text("done"), finish({ kind: "end_turn" })] });
  expect((await sseEvents(await send({ stream: true }))).find(e => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
});
test("a skipped stop that added only thinking does not reset the count: the 5th surfaces", async () => {   // ruling 123 m5
  fake.script("fake", { events: [...text("start"), finish({ kind: "skip", reason: "safety" })] });
  for (let i = 0; i < 5; i++) fake.script("fake", { events: [...thinking(`plan ${i}`, `sig-${i}`), finish({ kind: "skip", reason: "safety" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake").length).toBe(6);
  expect(events.at(-1)).toEqual(markedErrorBody("fake", { kind: "terminal", message: "Fake provider stopped the reply: safety" }));
  // Empty text is no continuation either.
  fake.reset();
  for (let i = 0; i < 5; i++) fake.script("fake", { events: [...thinking("t", "s"), ...text(""), finish({ kind: "skip", reason: "safety" })] });
  expect((await sseEvents(await send({ stream: true }))).at(-1)).toEqual(markedErrorBody("fake", { kind: "terminal", message: "Fake provider stopped the reply: safety" }));
  expect(fake.requests("fake").length).toBe(5);
  // Real text after thinking is.
  fake.reset();
  for (let i = 0; i < 4; i++) fake.script("fake", { events: [...thinking("t", "s"), ...text(""), finish({ kind: "skip", reason: "safety" })] });
  fake.script("fake", { events: [...thinking("t", "s"), ...text("on"), finish({ kind: "skip", reason: "safety" })] });
  for (let i = 0; i < 4; i++) fake.script("fake", { events: [finish({ kind: "skip", reason: "safety" })] });
  fake.script("fake", { events: [...text("done"), finish({ kind: "end_turn" })] });
  expect((await sseEvents(await send({ stream: true }))).find((e) => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
});
test("follow-ups are capped at 20 per request", async () => {
  for (let i = 0; i < 21; i++) fake.script("fake", { events: [...text("x"), finish({ kind: "skip", reason: "safety" })] });
  const last = (await sseEvents(await send({ stream: true }))).at(-1);
  expect(fake.requests("fake").length).toBe(21);
  expect(last.error.message).toBe("Fake provider stopped the reply: safety");
});
test("retry_once: retried before emission, else an unmarked error event", async () => {
  fake.script("fake", { events: [finish({ kind: "retry_once", reason: "malformed" })] }); fake.script("fake", { events: [...text("ok"), finish({ kind: "end_turn" })] });
  await sseEvents(await send({ stream: true })); expect(fake.requests("fake").length).toBe(2);
  fake.reset(); fake.script("fake", { events: [...text("a"), finish({ kind: "retry_once", reason: "malformed" })] });
  const last = (await sseEvents(await send({ stream: true }))).at(-1);
  expect(last.type).toBe("error"); expect(last.error.meow_provider).toBeUndefined(); expect(fake.requests("fake").length).toBe(1);
});
test("replay rejected: one retry in replay mode, sticky for the conversation", async () => {
  fake.script("fake", { status: 400, json: { error: { kind: "replay", message: "bad ciphertext" } } });
  await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake")[1].body.replay).toEqual({ dropReasoning: true, skipSignatures: true });
  await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake")[2].body.replay).toEqual({ dropReasoning: true, skipSignatures: true });
  const other = createProviderFetch({ ...CTX, cacheKey: "c2" }, DEPS);
  await sseEvents(await other(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user("hi")] })));
  expect(fake.requests("fake")[3].body.replay).toEqual({ dropReasoning: false, skipSignatures: false });
  for (let i = 0; i < 2; i++) fake.script("fake", { status: 400, json: { error: { kind: "replay", message: "bad again" } } }, { match: "Z" });
  expect((await f(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user("Z")] }))).status).toBe(422);
});
test("disabled: the provider is unavailable for the rest of the process", async () => {
  fake.script("fake", { status: 403, json: { error: { kind: "disabled", message: "disabled for terms" } } });
  expect((await (await send({ stream: true })).json()).error.message).toBe("disabled for terms");
  const again = await send({ stream: true });
  expect(again.status).toBe(422); expect((await again.json()).error.message).toBe("disabled for terms");
  expect(fake.requests("fake").length).toBe(1);
});
test("a failing request beside a healthy one", async () => {           // Review Focus 3
  fake.script("fake", { events: [...text("one"), { sleep: 200 }, ...text("two"), finish({ kind: "end_turn" })] }, { match: "A" });
  fake.script("fake", { status: 400, json: { error: { kind: "terminal", message: "nope" } } }, { match: "B" });
  const [a, b] = await Promise.all(["A", "B"].map((m) => f(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user(m)] }))));
  expect(b.status).toBe(422); expect((await b.json()).error.message).toBe("nope");
  expect((await sseEvents(a)).find(e => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
  expect(fake.requests("fake").length).toBe(2);
});
test("fold mode retries everything, since nothing is emitted until the end", async () => {
  fake.script("fake", { events: [...text("a"), { drop: true }] }); fake.script("fake", { events: [...text("whole"), finish({ kind: "end_turn" })] });
  const res = await send({ stream: false });
  expect(res.status).toBe(200); expect((await res.json()).content).toEqual([{ type: "text", text: "whole" }]);
  expect(fake.requests("fake").length).toBe(2);
});

// Beyond the brief: the rules the brief's cases leave open, and the Task 3 review notes.
const terminal = (code, message) => ({ type: "api_error", message, meow_provider: { provider: "fake", kind: "terminal", code } });
async function withFake({ translator = {}, auth: authOver = {} }, run) {
  registerProvider("fake", { translator: { ...fakeTranslator, ...translator }, auth: { ...auth, ...authOver } });
  try {
    return await run();
  } finally {
    registerProvider("fake", { translator: fakeTranslator, auth });
  }
}

test("retries after the 200 share the budget, then the marked unavailable event", async () => {
  for (let i = 0; i < 4; i++) fake.script("fake", { events: [{ drop: true }] });
  const res = await send({ stream: true });
  expect(res.status).toBe(200);
  const events = await sseEvents(res);
  expect(events.at(-1)).toEqual(markedErrorBody("fake", { kind: "terminal", message: "Fake provider is unavailable right now: stream ended before the reply finished" }));
  expect(events.filter(e => e.type === "message_start").length).toBe(1);
  expect(fake.requests("fake").length).toBe(4); expect(sleeps).toEqual([2000, 4000, 8000]);
});
test("a stream that ends without finish is retried while nothing is emitted", async () => {
  fake.script("fake", { events: [{ t: "start", block: { type: "tool_use", id: "toolu_fk_7", name: "Read", input: {} } }] });
  fake.script("fake", { events: [...tool("toolu_fk_8", "Read", { file_path: "/x" }), finish({ kind: "tool_use" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake").length).toBe(2);
  expect(JSON.stringify(events)).not.toContain("toolu_fk_7");
  expect(events.filter(e => e.type === "content_block_start").map(e => e.content_block.id)).toEqual(["toolu_fk_8"]);
  expect(events.find(e => e.type === "message_delta").delta.stop_reason).toBe("tool_use");
});
test("a 5xx on a follow-up after output is an unmarked error event, not a retry", async () => {
  fake.script("fake", { events: [...text("part"), finish({ kind: "skip", reason: "safety" })] });
  fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "upstream 503" } } });
  const events = await sseEvents(await send({ stream: true }));
  expect(events.at(-1)).toEqual({ type: "error", error: { type: "api_error", message: "upstream 503" } });
  expect(fake.requests("fake").length).toBe(2); expect(sleeps).toEqual([]);
});
test("auth on a follow-up refreshes and resends the follow-up; a false refresh is the signed-out line", async () => {
  fake.script("fake", { events: [...text("part"), finish({ kind: "skip", reason: "safety" })] });
  fake.script("fake", { status: 401, json: { error: { kind: "auth", message: "expired" } } });
  fake.script("fake", { events: [...text(" rest"), finish({ kind: "end_turn" })] });
  const events = await sseEvents(await send({ stream: true }));
  const [, q2, q3] = fake.requests("fake");
  expect(q3.body).toEqual(q2.body); expect(q3.body.followUp).toBe(true); expect(refreshCalls).toBe(1);
  expect(events.find(e => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
  fake.reset();
  fake.script("fake", { status: 401, json: { error: { kind: "auth", message: "expired" } } });
  await withFake({ auth: { refresh: async () => false } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatchObject({ message: "Signed out of the fake provider", meow_provider: { kind: "auth" } });
  });
  expect(fake.requests("fake").length).toBe(1);
});
test("a throwing refresh is a marked auth_error", async () => {
  fake.script("fake", { status: 401, json: { error: { kind: "auth", message: "expired" } } });
  await withFake({ auth: { refresh: async () => { throw new Error("keyring locked"); } } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual(terminal("auth_error", "Fake provider sign-in could not be refreshed: keyring locked"));
  });
  expect(fake.requests("fake").length).toBe(1);
});
test("overflow after the 200 is the overflow error event", async () => {
  fake.script("fake", { events: [fail("overflow", "too long", { tokens: 210000, limit: 190000 })] });
  const events = await sseEvents(await send({ stream: true }));
  // the overflow marker (not meow_provider): patch 78 stops it, so upstream compacts without a re-send
  expect(events.at(-1)).toEqual({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 190000 maximum", meow_provider_overflow: true } });
  expect(contextWindowOf("fake-sol")).toBe(190000);
});
test("follow-up indices continue the reply's running index", async () => {
  fake.script("fake", { events: [...text("a"), ...text("b"), finish({ kind: "skip", reason: "safety" })] });
  fake.script("fake", { events: [...text("c"), finish({ kind: "end_turn" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(events.filter(e => e.type === "content_block_start").map(e => e.index)).toEqual([0, 1, 2]);
  expect(events.filter(e => e.type === "content_block_stop").map(e => e.index)).toEqual([0, 1, 2]);
});
test("fold mode: a skipped stop stitches the follow-up; terminal is a 422; overflow a 400", async () => {
  fake.script("fake", { events: [...text("part"), finish({ kind: "skip", reason: "safety" })] });
  fake.script("fake", { events: [...text(" rest"), finish({ kind: "end_turn" })] });
  const res = await send({ stream: false });
  expect((await res.json()).content).toEqual([{ type: "text", text: "part" }, { type: "text", text: " rest" }]);
  fake.script("fake", { events: [...text("a"), fail("terminal", "stop now")] });
  const t = await send({ stream: false });
  expect(t.status).toBe(422); expect((await t.json()).error.message).toBe("stop now");
  fake.script("fake", { events: [fail("overflow", "too long", { tokens: 9, limit: 8 })] });
  const o = await send({ stream: false });
  expect(o.status).toBe(400); expect((await o.json()).error).toEqual({ type: "invalid_request_error", message: "prompt is too long: 9 tokens > 8 maximum" });
});
test("fold mode: a second retry_once is a marked 422, never a 5xx the SDK would retry", async () => {
  for (let i = 0; i < 2; i++) fake.script("fake", { events: [...text("a"), finish({ kind: "retry_once", reason: "malformed" })] });
  const res = await send({ stream: false });
  expect(res.status).toBe(422);
  expect((await res.json()).error).toMatchObject({ message: "Fake provider ended the reply early: malformed", meow_provider: { kind: "terminal" } });
  expect(fake.requests("fake").length).toBe(2);
});

// Task 3 review M3: how a finish treats blocks the translator left open.
test("finish closes an open block and flushes a complete held tool call", async () => {
  fake.script("fake", { events: [...open("partial"), { t: "start", block: { type: "tool_use", id: "toolu_fk_4", name: "Read", input: {} } },
    { t: "delta", delta: { type: "input_json_delta", partial_json: "{\"file_path\":\"/x\"}" } }, finish({ kind: "tool_use" })] });
  const events = (await sseEvents(await send({ stream: true }))).filter(e => e.type !== "ping");
  expect(events.map(e => [e.type, e.index])).toEqual([["message_start", undefined], ["content_block_start", 0], ["content_block_delta", 0],
    ["content_block_stop", 0], ["content_block_start", 1], ["content_block_delta", 1], ["content_block_stop", 1], ["message_delta", undefined], ["message_stop", undefined]]);
  expect(events.at(-2).delta.stop_reason).toBe("tool_use");
  fake.script("fake", { events: [...open("partial"), finish({ kind: "end_turn" })] });
  expect((await (await send({ stream: false })).json()).content).toEqual([{ type: "text", text: "partial" }]);
});
test("finish drops a half-finished held tool call, and the reply does not claim tool_use", async () => {
  fake.script("fake", { events: [...text("x"), { t: "start", block: { type: "tool_use", id: "toolu_fk_5", name: "Read", input: {} } },
    { t: "delta", delta: { type: "input_json_delta", partial_json: "{\"fi" } }, finish({ kind: "tool_use" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(JSON.stringify(events)).not.toContain("toolu_fk_5");
  expect(events.find(e => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
});

// Task 3 review M1: an Esc must surface as an abort wherever it lands.
test("an abort between the provider's 2xx and the stream rejects with AbortError", async () => {
  const rejections = []; const onRej = (e) => rejections.push(e); process.on("unhandledRejection", onRej);
  fake.script("fake", { events: [...text("a"), { sleep: 5000 }, finish({ kind: "end_turn" })] });
  const ac = new AbortController();
  const g = createProviderFetch(CTX, { ...DEPS, transport: async (url, init) => {
    const res = await fetch(url, init);
    queueMicrotask(() => ac.abort());
    return res;
  } });
  await expect(g(MSG_URL, { ...post({ model: "fake-sol", stream: true, messages: [user("hi")] }), signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
  await Bun.sleep(100);
  expect(fake.requests("fake").at(-1).closed).toBe(true);
  process.off("unhandledRejection", onRej); expect(rejections).toEqual([]);
});
test("an abort during a retry wait rejects at once and sends nothing more", async () => {
  fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "busy" } } });
  const g = createProviderFetch(CTX, { timeScale: 1 });
  const ac = new AbortController();
  const pending = g(MSG_URL, { ...post({ model: "fake-sol", stream: true, messages: [user("hi")] }), signal: ac.signal });
  await Bun.sleep(100); ac.abort();
  const t0 = performance.now();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(performance.now() - t0).toBeLessThan(500);
  expect(fake.requests("fake").length).toBe(1);
});
test("an abort during a retry wait after the 200 errors the stream with AbortError", async () => {
  fake.script("fake", { events: [{ drop: true }] });
  const g = createProviderFetch(CTX, { timeScale: 1 });
  const ac = new AbortController();
  const res = await g(MSG_URL, { ...post({ model: "fake-sol", stream: true, messages: [user("hi")] }), signal: ac.signal });
  const reader = res.body.getReader();
  await reader.read();
  await Bun.sleep(100); ac.abort();
  await expect((async () => { for (;;) if ((await reader.read()).done) return; })()).rejects.toMatchObject({ name: "AbortError" });
  expect(fake.requests("fake").length).toBe(1);
});

// Task 3 review notes: translator output that is the wrong shape is a marked translator_error.
test("a buildRequest that returns a non-object is a marked translator_error, for messages and count_tokens", async () => {
  await withFake({ translator: { buildRequest: () => null } }, async () => {
    for (const res of [await send({ stream: true }), await send({ stream: false }),
      await f(MSG_URL.replace("/messages", "/messages/count_tokens"), post({ model: "fake-sol", messages: [user("hi")] }))]) {
      expect(res.status).toBe(422);
      expect((await res.json()).error.meow_provider).toEqual({ provider: "fake", kind: "terminal", code: "translator_error" });
    }
  });
  expect(fake.requests("fake").length).toBe(0); expect(sleeps).toEqual([]);
});
test("a classifyError that returns no failure is a marked translator_error, not retried", async () => {
  fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "busy" } } });
  await withFake({ translator: { classifyError: () => undefined } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error.meow_provider).toEqual({ provider: "fake", kind: "terminal", code: "translator_error" });
  });
  expect(fake.requests("fake").length).toBe(1); expect(sleeps).toEqual([]);
});
test("a decoder whose push returns a non-array ends the stream with the marked translator_error", async () => {
  fake.script("fake", { events: [...text("a"), finish({ kind: "end_turn" })] });
  const decoder = () => ({ push: () => "nope", end: () => [] });
  await withFake({ translator: { decoder } }, async () => {
    const last = (await sseEvents(await send({ stream: true }))).at(-1);
    expect(last).toMatchObject({ type: "error", error: { meow_provider: { provider: "fake", kind: "terminal", code: "translator_error" } } });
  });
  expect(fake.requests("fake").length).toBe(1); expect(sleeps).toEqual([]);
});
test("a failure event of an unknown kind is a marked translator_error", async () => {
  fake.script("fake", { events: [fail("mystery", "what")] });
  const last = (await sseEvents(await send({ stream: true }))).at(-1);
  expect(last.error.meow_provider).toEqual({ provider: "fake", kind: "terminal", code: "translator_error" });
  expect(fake.requests("fake").length).toBe(1);
});

// Fix round 1 (review I1, I2, I3 with ruling 16).
test("a second retry_once with nothing emitted is a marked terminal event in a stream", async () => {
  for (let i = 0; i < 2; i++) fake.script("fake", { events: [finish({ kind: "retry_once", reason: "malformed" })] });
  const res = await send({ stream: true });
  expect(res.status).toBe(200);
  expect((await sseEvents(res)).at(-1)).toEqual(markedErrorBody("fake", { kind: "terminal", message: "Fake provider ended the reply early: malformed" }));
  expect(fake.requests("fake").length).toBe(2);
});
test("a skipped stop after a finished tool call ends the reply with tool_use, no follow-up", async () => {
  fake.script("fake", { events: [...text("x"), ...tool("toolu_fk_6", "Read", { file_path: "/x" }), finish({ kind: "skip", reason: "safety" }, usage(4, 2))] });
  const events = (await sseEvents(await send({ stream: true }))).filter(e => e.type !== "ping");
  expect(fake.requests("fake").length).toBe(1);
  expect(events.filter(e => e.type === "content_block_start").map(e => e.content_block.type)).toEqual(["text", "tool_use"]);
  expect(events.at(-2)).toEqual({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: usage(4, 2) });
  fake.script("fake", { events: [...tool("toolu_fk_7", "Read", { file_path: "/y" }), finish({ kind: "skip", reason: "safety" })] });
  const folded = await (await send({ stream: false })).json();
  expect(folded).toMatchObject({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_fk_7", input: { file_path: "/y" } }] });
  expect(fake.requests("fake").length).toBe(2);
});
test("max_tokens with no block is not retried: an empty text block with max_tokens", async () => {
  fake.script("fake", { events: [finish({ kind: "max_tokens" }, usage(9, 32000))] });
  const events = await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake").length).toBe(1);
  expect(events.filter(e => e.type === "content_block_start").map(e => e.content_block)).toEqual([{ type: "text", text: "" }]);
  expect(events.find(e => e.type === "message_delta").delta.stop_reason).toBe("max_tokens");
  fake.script("fake", { events: [finish({ kind: "max_tokens" })] });
  expect((await (await send({ stream: false })).json())).toMatchObject({ stop_reason: "max_tokens", content: [{ type: "text", text: "" }] });
  expect(fake.requests("fake").length).toBe(2);
});
test("a tool_use finish with no block gets the one empty-reply retry", async () => {
  fake.script("fake", { events: [finish({ kind: "tool_use" })] }); fake.script("fake", { events: [finish({ kind: "tool_use" })] });
  const events = await sseEvents(await send({ stream: true }));
  expect(fake.requests("fake").length).toBe(2);
  expect(events.find(e => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
});

// Final review I1: upstream cuts a non-streaming request at its API timeout and sends it again,
// so a fold gives up first, marked, and nothing is re-sent.
test("the fold deadline is the shorter of upstream's cut and the client's timeout, less 10%", () => {
  try {
    expect(foldDeadlineMs(300000)).toBe(270000);
    expect(foldDeadlineMs(undefined)).toBeNull();
    useUpstreamApiTimeout(() => 120000);
    expect(foldDeadlineMs(600000)).toBe(108000);
    expect(foldDeadlineMs(undefined)).toBe(108000);
    useUpstreamApiTimeout(() => "20000"); // upstream may hand back API_TIMEOUT_MS as it was read
    expect(foldDeadlineMs(600000)).toBe(18000);
    useUpstreamApiTimeout(() => { throw new Error("no config"); });
    expect(foldDeadlineMs(600000)).toBe(540000);
  } finally {
    useUpstreamApiTimeout(null);
  }
});
test("a fold past its deadline is a marked 422 before the client's timeout, and one request", async () => {
  fake.script("fake", { events: [{ sleep: 5000 }, ...text("late"), finish({ kind: "end_turn" })] });
  const g = createProviderFetch({ ...CTX, timeoutMs: 3000 }, { timeScale: 1 });
  const t0 = performance.now();
  const res = await g(MSG_URL, post({ model: "fake-sol", messages: [user("hi")] }));
  const took = performance.now() - t0;
  expect(res.status).toBe(422);
  expect((await res.json()).error).toEqual(terminal("fold_timeout", "Fake provider took too long: the reply did not finish within 3 s without streaming, so it was stopped and not sent again"));
  expect(took).toBeGreaterThanOrEqual(2650);
  expect(took).toBeLessThan(3000);
  await Bun.sleep(50);
  expect(fake.requests("fake").length).toBe(1);
  expect(fake.requests("fake")[0].closed).toBe(true);
}, 10000);
test("upstream's shorter cut sets the deadline under the time scale; a stream has none", async () => {
  useUpstreamApiTimeout(() => 20000);
  try {
    const g = createProviderFetch({ ...CTX, timeoutMs: 600000 }, { timeScale: 0.1 }); // 18 s scaled to 1.8 s
    fake.script("fake", { events: [{ sleep: 3000 }, ...text("late"), finish({ kind: "end_turn" })] });
    const t0 = performance.now();
    const res = await g(MSG_URL, post({ model: "fake-sol", messages: [user("hi")] }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.meow_provider).toEqual({ provider: "fake", kind: "terminal", code: "fold_timeout" });
    expect(performance.now() - t0).toBeLessThan(2000); // before upstream's cut, scaled the same way
    fake.reset();
    fake.script("fake", { events: [...text("a"), { sleep: 2500 }, ...text("b"), finish({ kind: "end_turn" })] });
    const events = await sseEvents(await g(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user("hi")] })));
    expect(events.find((e) => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
  } finally {
    useUpstreamApiTimeout(null);
  }
}, 10000);
test("an abort from upstream during a fold stays an AbortError, not the deadline's error", async () => {
  fake.script("fake", { events: [{ sleep: 5000 }, ...text("late"), finish({ kind: "end_turn" })] });
  const g = createProviderFetch({ ...CTX, timeoutMs: 10000 }, { timeScale: 1 });
  const ac = new AbortController();
  const pending = g(MSG_URL, { ...post({ model: "fake-sol", messages: [user("hi")] }), signal: ac.signal });
  await Bun.sleep(100); ac.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});

// Ledger L76 (Task 4 M2): a rejection after output is an unmarked error upstream re-sends; the
// re-send must go out in replay mode.
test("a replay rejection mid-stream makes the conversation's next request replay", async () => {
  fake.script("fake", { events: [...text("a"), fail("replay", "bad ciphertext")] });
  const last = (await sseEvents(await send({ stream: true }))).at(-1);
  expect(last.type).toBe("error"); expect(last.error.meow_provider).toBeUndefined();
  expect(fake.requests("fake").length).toBe(1);
  await sseEvents(await send({ stream: true })); // upstream's re-send
  expect(fake.requests("fake")[1].body.replay).toEqual({ dropReasoning: true, skipSignatures: true });
});

// Plan 2 Task 8: Google's link failures reach this fetch as 1b's auth rejections, and the auth's
// wire fields reach the translator.
test("a link failure is answered at once, with no provider request and no retry", async () => {   // Review Focus 2
  const problem = new GeminiAuthProblem("keyring_locked");
  await withFake({ auth: { token: async () => { throw problem; } } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual({ type: "api_error", message: "The keyring is locked. Unlock it (your desktop session's login keyring), then try again.", meow_provider: { provider: "fake", kind: "terminal", code: "keyring_locked" } });
    expect(fake.requests("fake").length).toBe(0); expect(sleeps).toEqual([]);
  });
});
test("a refresh that fails after a 401 is answered as its failure", async () => {
  fake.script("fake", { status: 401, json: { error: { kind: "auth", message: "expired" } } });
  await withFake({ auth: { refresh: async () => { throw new GeminiAuthProblem("refresh_failed", "exit 2"); } } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual(terminal("refresh_failed", "`agy models` failed (exit 2), so the Google token was not refreshed. Run `agy` to check its sign-in."));
    expect(fake.requests("fake").length).toBe(1); expect(sleeps).toEqual([]);
  });
});
test("auth.wire() reaches the translator as ctx.wire, for messages and count_tokens", async () => {
  const seen = [];
  const translator = { buildRequest: (request, ctx) => { seen.push(ctx.wire); return fakeTranslator.buildRequest(request, ctx); } };
  const countTokens = () => f(MSG_URL.replace("/messages", "/messages/count_tokens"), post({ model: "fake-sol", messages: [user("hi")] }));
  await withFake({ translator, auth: { wire: () => ({ project: "p" }) } }, async () => {
    await sseEvents(await send({ stream: true }));
    expect((await countTokens()).status).toBe(200);
  });
  await withFake({ translator }, async () => {                                           // an auth with no wire()
    await sseEvents(await send({ stream: true }));
    expect((await countTokens()).status).toBe(200);
  });
  expect(seen).toEqual([{ project: "p" }, { project: "p" }, {}, {}]);
});
