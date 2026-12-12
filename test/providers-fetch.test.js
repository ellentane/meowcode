import "./support/provider-env.js";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { registryEntry } from "../customize/added/src/meow-models.js";
import { resolveEffort, sanitizeInbound } from "../customize/added/src/meow-provider-seam.js";
import {
  MAX_COUNTED_STOPS, MAX_FOLLOW_UPS, MAX_STATED_DELAY_MS, PING_MS, RETRY_DELAYS_MS, _resetProviderState, createProviderFetch,
  providerFor, registerProvider,
} from "../customize/added/src/meow-provider-fetch.js";
import { FAKE_HEADERS, fakeAuth, fakeBaseUrl, fakeHeaders, fakeTranslator } from "../customize/added/src/meow-fake-wire.js";
import {
  MSG_URL, controlHeaderNames, finish, post, sseEvents, startFakeProvider, text, thinking, tool, usage, user,
} from "./support/fake-provider.js";

const CTX = { provider: "fake", model: "fake-sol", cacheKey: "c1" };
let fake, f, savedBaseUrl;
const send = (body, headers) => f(MSG_URL, post({ model: "fake-sol", messages: [user("hi")], ...body }, headers));
// The TranslateContext the fetch builds for f (no output_config, no thinking: the model's default effort).
const ctxFor = (request, report) => {
  const entry = registryEntry("fake-sol");
  return { model: entry.id, entry, effort: resolveEffort(request, entry), cacheKey: "c1", shape: request.stream ? "stream" : "fold",
    token: "fake-token", replay: { dropReasoning: false, skipSignatures: false }, followUp: false, report };
};

beforeAll(async () => {
  fake = await startFakeProvider();
  savedBaseUrl = process.env.MEOWCODE_FAKE_PROVIDER;
  process.env.MEOWCODE_FAKE_PROVIDER = fake.fakeUrl;
  registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });
  f = createProviderFetch(CTX, { timeScale: 0.005 });
});
beforeEach(() => { fake.reset(); _resetProviderState(); });
afterAll(async () => {
  await fake.close();
  process.env.MEOWCODE_FAKE_PROVIDER = savedBaseUrl;
});

test("the constants and the registration", () => {
  expect([PING_MS, RETRY_DELAYS_MS, MAX_STATED_DELAY_MS, MAX_COUNTED_STOPS, MAX_FOLLOW_UPS]).toEqual([20000, [2000, 4000, 8000], 60000, 5, 20]);
  expect(providerFor("fake")).toEqual({ translator: fakeTranslator, auth: fakeAuth });
  expect(providerFor("google")).toBeNull();
});

test("the fake wire: headers, the eleven body keys, the base url", async () => {
  expect(fakeHeaders(null)).toEqual({ ...FAKE_HEADERS, "session-id": "none" });
  expect(FAKE_HEADERS).toEqual({ "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer fake-token", "user-agent": "meowcode-fake/1" });
  expect(fakeBaseUrl()).toBe(fake.fakeUrl);
  expect(await fakeAuth.token()).toBe("fake-token");
  expect(await fakeAuth.refresh()).toBe(true);
  const { request, report } = sanitizeInbound({ model: "fake-sol", stream: true, messages: [user("hi")] });
  const built = fakeTranslator.buildRequest(request, ctxFor(request, report));
  expect(built.url).toBe(`${fake.fakeUrl}/v1/turn`);
  expect(built.headers).toEqual(fakeHeaders("c1"));
  const body = JSON.parse(built.body);
  expect(Object.keys(body)).toEqual(["model", "effort", "shape", "followUp", "replay", "system", "messages", "tools", "tool_choice", "stop_sequences", "inbound"]);
  expect(body).toMatchObject({ model: "fake-sol", effort: "medium", shape: "stream", followUp: false, system: null, tools: null, inbound: report });
});

test("the fake decoder: records split across chunks, indices count starts, unknown records ignored", () => {
  const d = fakeTranslator.decoder({});
  const wire = [...text("a"), { t: "mystery" }, ...tool("toolu_fk_1", "Read", { x: 1 }), finish({ kind: "skip", reason: "safety" })]
    .map((r) => `data: ${JSON.stringify(r)}\n\n`).join("");
  const events = [...d.push(wire.slice(0, 37)), ...d.push(wire.slice(37)), ...d.end()];
  expect(events.map((e) => [e.type, e.index])).toEqual([["content_block_start", 0], ["content_block_delta", 0], ["content_block_stop", 0],
    ["content_block_start", 1], ["content_block_delta", 1], ["content_block_stop", 1], ["finish", undefined]]);
  expect(events.at(-1)).toEqual({ type: "finish", stop: { kind: "skip", reason: "safety" }, usage: usage(0, 0) });
  expect(fakeTranslator.decoder({}).push('data: {"t":"fail","kind":"replay","message":"m","retry_after_ms":5}\n\n'))
    .toEqual([{ type: "failure", failure: { kind: "replay_rejected", message: "m", retryAfterMs: 5 } }]);
  expect(fakeTranslator.classifyError({ status: 400, headers: new Headers(), text: JSON.stringify({ error: { kind: "overflow", message: "long", tokens: 9, limit: 8 } }) }))
    .toEqual({ kind: "overflow", message: "long", status: 400, tokens: 9, limit: 8 });
});

test("a streamed reply", async () => {
  fake.script("fake", { events: [...thinking("t", "meow1:fake:s"), ...text("hi"), finish({ kind: "end_turn" }, usage(7, 3, 2))] });
  const events = (await sseEvents(await send({ stream: true }))).filter(e => e.type !== "ping");
  expect(events.map(e => e.type)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  expect(events[0].message).toMatchObject({ model: "fake-sol", id: expect.stringMatching(/^msg-fk-/), role: "assistant", content: [] });
  expect(events.at(-2)).toEqual({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 } });
});
test("response headers are content-type and request-id only", async () => {
  const res = await send({ stream: true });
  expect([...res.headers.keys()].sort()).toEqual(["content-type", "request-id"]);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  expect(res.headers.get("request-id")).toMatch(/^req-fk-[0-9a-f]{32}$/);
  await res.text();
});
// patch 90: a registration's observe sees every reply's status and headers, a failed one too, and
// a throw in it changes nothing about the request.
test("observe sees each reply's status and headers, and its throw changes nothing", async () => {
  const seen = [];
  registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth, observe: ({ status, headers }) => seen.push([status, headers.get("x-codex-primary-used-percent")]) });
  try {
    expect(providerFor("fake").observe).toBeFunction();
    fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "busy" } }, headers: { "x-codex-primary-used-percent": "40" } });
    fake.script("fake", { events: [...text("hi"), finish({ kind: "end_turn" })], headers: { "x-codex-primary-used-percent": "41" } });
    const events = (await sseEvents(await send({ stream: true }))).filter((e) => e.type !== "ping");
    expect(events.at(-1).type).toBe("message_stop");
    expect(seen).toEqual([[503, "40"], [200, "41"]]);
    registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth, observe: () => { throw new Error("observer broke"); } });
    fake.script("fake", { events: [...text("still"), finish({ kind: "end_turn" })] });
    const again = (await sseEvents(await send({ stream: true }))).filter((e) => e.type !== "ping");
    expect(again.map((e) => e.type)).toContain("message_stop");
    expect(again.find((e) => e.type === "content_block_delta").delta.text).toBe("still");
  } finally {
    registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });
  }
});
test("outbound headers are the fake's list plus transport; no inbound header crosses", async () => {
  await (await send({ stream: true }, { "x-api-key": "sk-SEAM", authorization: "Bearer SEAM", "x-seam-custom": "SEAM", "anthropic-beta": "b" })).text();
  const got = fake.requests("fake").at(-1);
  expect(Object.keys(got.headers).sort()).toEqual(await controlHeaderNames(fake));
  expect(JSON.stringify(got.headers)).not.toMatch(/SEAM|anthropic-beta/);
  expect(got.path).toBe("/fake/v1/turn");
});
test("the fetch's cacheKey reaches the translator and goes out as session-id", async () => {
  await (await send({ stream: true })).text(); await (await send({ stream: false })).text();
  const other = createProviderFetch({ ...CTX, cacheKey: "c2" }, { timeScale: 0.005 });
  await (await other(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user("hi")] }))).text();
  expect(fake.requests("fake").slice(-3).map(q => q.headers["session-id"])).toEqual(["c1", "c1", "c2"]);
});
test("the inbound URL is never contacted", async () => {
  const urls = [], f = createProviderFetch(CTX, { timeScale: 0.005, transport: (url, init) => (urls.push(url), fetch(url, init)) });
  await (await f(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user("hi")] }))).text();
  expect(urls.length).toBe(1); expect(urls[0].startsWith(fake.fakeUrl)).toBe(true);
});
test("a non-streaming request is folded into one Message", async () => {
  fake.script("fake", { events: [...text("hi"), ...tool("toolu_fk_1", "Read", { file_path: "/x" }), finish({ kind: "tool_use" }, usage(5, 2))] });
  const res = await send({ stream: false });
  expect(res.headers.get("content-type")).toBe("application/json");
  expect(await res.json()).toMatchObject({ type: "message", model: "fake-sol", stop_reason: "tool_use",
    content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "toolu_fk_1", name: "Read", input: { file_path: "/x" } }] });
  expect(fake.requests("fake").at(-1).body.shape).toBe("fold");
});
test("pings while the provider is silent, and _chunkTimes.lastAt follows every write", async () => {
  fake.script("fake", { events: [...text("a"), { sleep: 650 }, ...text("b"), finish({ kind: "end_turn" })] });
  const res = await send({ stream: true });
  const first = res._chunkTimes.lastAt;
  expect(typeof first).toBe("number");
  const events = await sseEvents(res);
  expect(res._chunkTimes.lastAt).toBeGreaterThan(first);
  const between = events.slice(events.findIndex(e => e.delta?.text === "a"), events.findIndex(e => e.delta?.text === "b"));
  expect(between.filter(e => e.type === "ping").length).toBeGreaterThanOrEqual(3);
});
test("the 200 goes out at once, and pings cover the silence before the first block", async () => {
  fake.script("fake", { events: [{ sleep: 650 }, ...text("a"), finish({ kind: "end_turn" })] });
  const t0 = performance.now(), res = await send({ stream: true });
  expect(performance.now() - t0).toBeLessThan(400);
  const events = await sseEvents(res);
  const firstBlock = events.findIndex(e => e.type === "content_block_start");
  expect(events[0].type).toBe("message_start");
  expect(events.slice(0, firstBlock).filter(e => e.type === "ping").length).toBeGreaterThanOrEqual(3);
});
test("tool_use blocks reach upstream whole", async () => {
  fake.script("fake", { events: [{ t: "start", block: { type: "tool_use", id: "toolu_fk_9", name: "Read", input: {} } }, { sleep: 300 }, { t: "delta", delta: { type: "input_json_delta", partial_json: "{}" } }, { t: "stop" }, finish({ kind: "tool_use" })] });
  const res = await send({ stream: true }), reader = res.body.getReader(), seen = [];
  const t0 = performance.now();
  for (let r; !(r = await reader.read()).done;) seen.push([performance.now() - t0, new TextDecoder().decode(r.value)]);
  expect(seen.find(([, s]) => s.includes("toolu_fk_9"))[0]).toBeGreaterThanOrEqual(290); // timers fire up to a few ms early
});
test("count_tokens is local: ceil(translated body chars / 4)", async () => {
  const body = { model: "fake-sol", messages: [user("hello there")] };
  const res = await f(MSG_URL.replace("/messages", "/messages/count_tokens"), post(body));
  const { request, report } = sanitizeInbound(body);
  const expected = Math.ceil(fakeTranslator.buildRequest(request, ctxFor(request, report)).body.length / 4);
  expect(await res.json()).toEqual({ input_tokens: expected });
  expect(fake.requests("fake").length).toBe(0);
});
test("count_tokens with empty messages answers the local 400 too", async () => {
  const res = await f(MSG_URL.replace("/messages", "/messages/count_tokens"), post({ model: "fake-sol", messages: [] }));
  expect(res.status).toBe(400);
  expect((await res.json()).error.type).toBe("invalid_request_error");
});
test("probes, empty messages and other paths never reach the provider", async () => {
  await f(MSG_URL, post({ model: "fake-sol", max_tokens: 1, messages: [user("Hi")] }));
  await f(MSG_URL, post({ model: "fake-sol", stream: true, messages: [] }));
  await f("http://meowcode-provider.invalid/v1/files", post({}));
  expect(fake.requests("fake").length).toBe(0);
});
test("a provider with no translator answers 422 marked with its sign-in line", async () => {
  const g = createProviderFetch({ provider: "openai", model: "gpt-x" });
  const res = await g(MSG_URL, post({ model: "gpt-x", stream: true, messages: [user("hi")] }));
  expect(res.status).toBe(422);
  expect((await res.json()).error).toMatchObject({ type: "api_error", message: "GPT models need `/openai login`", meow_provider: { provider: "openai" } });
});
test("unknown and dropped request names are logged once per process", async () => {
  const lines = [], g = createProviderFetch(CTX, { timeScale: 0.005, log: (line) => lines.push(line) });
  for (let i = 0; i < 2; i++) await (await g(MSG_URL, post({ model: "fake-sol", stream: true, meow_probe_key: 1, temperature: 0, messages: [user("hi")] }))).text();
  expect(lines.filter((l) => l.includes("meow_probe_key"))).toEqual(["[meow-provider] fake: unknown request name not sent: meow_probe_key"]);
  expect(lines.filter((l) => l.includes("temperature"))).toEqual(["[meow-provider] fake: dropped request name not sent: temperature"]);
});
test("abort mid-stream", async () => {                                   // Review Focus 1
  const rejections = []; const onRej = (e) => rejections.push(e); process.on("unhandledRejection", onRej);
  fake.script("fake", { events: [...text("a"), { sleep: 5000 }, ...text("b"), finish({ kind: "end_turn" })] });
  const ac = new AbortController(), res = await f(MSG_URL, { ...post({ model: "fake-sol", stream: true, messages: [user("hi")] }), signal: ac.signal });
  const reader = res.body.getReader();
  while (!new TextDecoder().decode((await reader.read()).value).includes('"a"'));
  ac.abort();
  const t0 = performance.now();
  await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
  expect(performance.now() - t0).toBeLessThan(500);
  const at = res._chunkTimes.lastAt; await Bun.sleep(350);
  expect(res._chunkTimes.lastAt).toBe(at);
  expect(fake.requests("fake").at(-1).closed).toBe(true);
  process.off("unhandledRejection", onRej); expect(rejections).toEqual([]);
});
test("an abort before the 200 rejects the fetch and closes the provider request", async () => {
  fake.script("fake", { events: [{ sleep: 5000 }, ...text("late"), finish({ kind: "end_turn" })] });
  const ac = new AbortController();
  const pending = f(MSG_URL, { ...post({ model: "fake-sol", stream: false, messages: [user("hi")] }), signal: ac.signal });
  await Bun.sleep(100); ac.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await Bun.sleep(100);
  expect(fake.requests("fake").at(-1).closed).toBe(true);
  const already = new AbortController(); already.abort();
  await expect(f(MSG_URL, { ...post({ model: "fake-sol", stream: true, messages: [user("hi")] }), signal: already.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(fake.requests("fake").length).toBe(1);
});
test("cancelling the body closes the provider request and stops the pings", async () => {
  fake.script("fake", { events: [...text("a"), { sleep: 5000 }, finish({ kind: "end_turn" })] });
  const res = await send({ stream: true }), reader = res.body.getReader();
  while (!new TextDecoder().decode((await reader.read()).value).includes('"a"'));
  await reader.cancel();
  const at = res._chunkTimes.lastAt; await Bun.sleep(350);
  expect(res._chunkTimes.lastAt).toBe(at);
  expect(fake.requests("fake").at(-1).closed).toBe(true);
});
test("two requests at once", async () => {                               // Review Focus 3
  fake.script("fake", { events: [...text("one"), { sleep: 200 }, ...text("two"), finish({ kind: "end_turn" })] }, { match: "A" });
  fake.script("fake", { events: [...text("three"), finish({ kind: "end_turn" })] }, { match: "B" });
  const [a, b] = await Promise.all(["A", "B"].map(async (m) => sseEvents(await f(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user(m)] })))));
  const texts = (es) => es.filter(e => e.delta?.type === "text_delta").map(e => [e.index, e.delta.text]);
  expect(texts(a)).toEqual([[0, "one"], [1, "two"]]); expect(texts(b)).toEqual([[0, "three"]]);
  expect(a[0].message.id).not.toBe(b[0].message.id);
});
test("a Uint8Array body", async () => {
  const res = await f(MSG_URL, { method: "POST", body: new TextEncoder().encode(JSON.stringify({ model: "fake-sol", stream: true, messages: [user("hi")] })) });
  expect(res.status).toBe(200);
  await res.text();
});

// Fix round 1: a throwing translator or auth is a marked terminal error, never a fetch rejection.
async function withFake({ translator = {}, auth = {} }, run) {
  registerProvider("fake", { translator: { ...fakeTranslator, ...translator }, auth: { ...fakeAuth, ...auth } });
  try {
    return await run();
  } finally {
    registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });
  }
}
const boom = (what) => () => { throw new Error(`${what} broke`); };
const terminal = (code, message) => ({ type: "api_error", message, meow_provider: { provider: "fake", kind: "terminal", code } });

test("a throwing buildRequest is a marked 422, for messages and count_tokens, and nothing is sent", async () => {
  await withFake({ translator: { buildRequest: boom("build") } }, async () => {
    for (const res of [await send({ stream: true }), await send({ stream: false }),
      await f(MSG_URL.replace("/messages", "/messages/count_tokens"), post({ model: "fake-sol", messages: [user("hi")] }))]) {
      expect(res.status).toBe(422);
      const { error } = await res.json();
      expect(error).toEqual(terminal("translator_error", "Fake provider translator failed to build the request: build broke"));
    }
  });
  expect(fake.requests("fake").length).toBe(0);
});
test("a throwing auth.token is a marked 422 and nothing is sent", async () => {
  await withFake({ auth: { token: async () => { throw new Error("keyring locked"); } } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual(terminal("auth_error", "Fake provider sign-in could not be read: keyring locked"));
  });
  expect(fake.requests("fake").length).toBe(0);
});
test("a throwing classifyError is a marked 422 after one provider request", async () => {
  fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "busy" } } });
  await withFake({ translator: { classifyError: boom("classify") } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual(terminal("translator_error", "Fake provider translator failed to read an error reply: classify broke"));
  });
  expect(fake.requests("fake").length).toBe(1);
});
test("a throwing decoder() is a marked 422 and the provider body is cancelled", async () => {
  fake.script("fake", { events: [...text("a"), { sleep: 5000 }, finish({ kind: "end_turn" })] });
  await withFake({ translator: { decoder: boom("decoder") } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual(terminal("translator_error", "Fake provider translator failed to start a decoder: decoder broke"));
  });
  await Bun.sleep(100);
  expect(fake.requests("fake").at(-1).closed).toBe(true);
});
test("a decoder that throws mid-stream ends it with the marked event, cancels the provider and stops the pings", async () => {
  const rejections = []; const onRej = (e) => rejections.push(e); process.on("unhandledRejection", onRej);
  const decoder = (ctx) => {
    const inner = fakeTranslator.decoder(ctx);
    return { push: (s) => { if (s.includes("boom")) throw new Error("bad record"); return inner.push(s); }, end: () => inner.end() };
  };
  fake.script("fake", { events: [...text("a"), { sleep: 200 }, ...text("boom"), { sleep: 5000 }, finish({ kind: "end_turn" })] });
  fake.script("fake", { events: [...text("boom"), { sleep: 5000 }, finish({ kind: "end_turn" })] });
  await withFake({ translator: { decoder } }, async () => {
    const res = await send({ stream: true });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text)).toEqual(["a"]);
    expect(events.at(-1)).toEqual({ type: "error", error: terminal("translator_error", "Fake provider translator failed to decode the reply: bad record") });
    const at = res._chunkTimes.lastAt; await Bun.sleep(350);
    expect(res._chunkTimes.lastAt).toBe(at);
    expect(fake.requests("fake").at(-1).closed).toBe(true);
    const folded = await send({ stream: false });
    expect(folded.status).toBe(422);
    expect((await folded.json()).error.meow_provider).toEqual({ provider: "fake", kind: "terminal", code: "translator_error" });
  });
  await Bun.sleep(100);
  expect(fake.requests("fake").map((q) => q.closed)).toEqual([true, true]);
  process.off("unhandledRejection", onRej); expect(rejections).toEqual([]);
});
