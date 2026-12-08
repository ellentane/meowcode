import "./support/openai-env.js";
import { expect, test } from "bun:test";
import { providerInfo } from "../customize/added/src/meow-models.js";
import {
  buildRequest, classifyError, decoder, encodeSignature, encodeToolId, mapUsage, openaiTranslator,
} from "../customize/added/src/meow-openai-wire.js";
import {
  loadFixture, oaCall, oaCompleted, oaCreated, oaEvent, oaFailed, oaIncomplete, oaReasoning, oaStream, oaText,
} from "./support/openai-stream.js";

const CTX = { model: "gpt-6.1-sol", cacheKey: "k", shape: "stream" };
const run = (stream, ctx = CTX) => { const d = decoder(ctx); return [...d.push(stream), ...d.end()]; };
const completed = (name) => JSON.parse(loadFixture(name).response.stream.split("\n\n").find((b) => b.startsWith("event: response.completed")).split("\ndata: ")[1]).response.usage;
const texts = (ev) => ev.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text).join("");
const argsOf = (ev, index) => JSON.parse(ev.filter((e) => e.index === index && e.delta?.type === "input_json_delta").map((e) => e.delta.partial_json).join(""));

test("a text reply", () => {
  const ev = run(loadFixture("1-first-inference").response.stream);
  expect(ev[0]).toEqual({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  expect(ev.filter((e) => e.delta).map((e) => e.delta.text)).toEqual(["Hello", ",", " world", "!"]);
  expect(ev.at(-2)).toEqual({ type: "content_block_stop", index: 0 });
  expect(ev.at(-1)).toEqual({ type: "finish", stop: { kind: "end_turn" }, usage: mapUsage(completed("1-first-inference")) });
});
test("two calls in one reply", () => {
  const ev = run(loadFixture("15-parallel-true").response.stream);
  expect(ev.filter((e) => e.type === "content_block_start").map((e) => e.content_block)).toEqual([
    { type: "tool_use", id: encodeToolId("call_scrub0003"), name: "lookup", input: {} }, { type: "tool_use", id: encodeToolId("call_scrub0004"), name: "lookup", input: {} }]);
  expect([argsOf(ev, 0), argsOf(ev, 1)]).toEqual([{ key: "alpha" }, { key: "beta" }]);
  expect(ev.at(-1).stop).toEqual({ kind: "tool_use" });
});
test("a 64-character name and 36 argument deltas", () => {
  const ev = run(loadFixture("16-long-name-ref-anyof-format").response.stream);
  expect(ev[0].content_block.name).toBe("mcp__claude_ai_Live_Test_Server__bulk_update_upgrade_options_xxx");
  expect(argsOf(ev, 0)).toEqual({ items: [{ id: "00000000-0000-4000-8000-000000000001", url: "https://example.com" }], mode: "fast" });
});
test("a reasoning item is a thinking block whose signature carries it", () => {
  const ev = run(loadFixture("23-gpt-6.2-sol-max").response.stream);
  expect(ev.slice(0, 3)).toEqual([{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: encodeSignature({ id: "rs_scrub0002", encrypted_content: "<SCRUBBED_ENCRYPTED_CONTENT>" }) } },
    { type: "content_block_stop", index: 0 }]);
  expect(texts(ev)).toBe("OK");
});
test("summary parts stream as thinking, a blank line between parts", () => {
  const ev = run(oaStream(oaReasoning({ id: "rs_1", summaries: ["Plan A", "Plan B"], encrypted: "ENC" }), oaText("x", { outputIndex: 1 }), oaCompleted()));
  expect(ev.filter((e) => e.delta?.type === "thinking_delta").map((e) => e.delta.thinking).join("")).toBe("Plan A\n\nPlan B");
  expect(ev.find((e) => e.delta?.type === "signature_delta").delta.signature).toBe(encodeSignature({ id: "rs_1", encrypted_content: "ENC" }));
  expect(run(oaStream(oaReasoning({ id: "rs_2" }), oaText("y", { outputIndex: 1 }), oaCompleted())).filter((e) => e.type === "content_block_start").map((e) => e.content_block.type)).toEqual(["text"]);
});
test("summary parts without ciphertext: the thinking block stops at the item's end, unsigned", () => {
  const ev = run(oaStream(oaReasoning({ id: "rs_3", summaries: ["Plan"] }), oaText("z", { outputIndex: 1 }), oaCompleted()));
  const think = ev.find((e) => e.content_block?.type === "thinking").index;
  expect(ev.some((e) => e.type === "content_block_stop" && e.index === think)).toBe(true);
  expect(ev.some((e) => e.delta?.type === "signature_delta")).toBe(false);
  expect(ev.findIndex((e) => e.type === "content_block_stop" && e.index === think)).toBeLessThan(ev.findIndex((e) => e.content_block?.type === "text"));
});
test("context_length_exceeded in the stream is one overflow failure", () => {
  expect(run(loadFixture("22-context-overflow").response.stream)).toEqual([{ type: "failure", failure: { kind: "overflow", code: "context_length_exceeded",
    type: "invalid_request_error", param: "input",   // ruling 32: kept for the first-overflow log
    message: "Your input exceeds the context window of this model. Please adjust your input and try again." } }]);
});
test("incomplete replies", () => {
  expect(run(oaStream(oaText("a"), oaIncomplete("max_output_tokens"))).at(-1).stop).toEqual({ kind: "max_tokens" });
  expect(run(oaStream(oaIncomplete("content_filter"))).at(-1).stop).toEqual({ kind: "skip", reason: "content_filter" });
});
test("any chunking, CRLF, unknown events and [DONE] give the same events", () => {
  for (const name of ["1-first-inference", "15-parallel-true", "23-gpt-6.2-sol-max", "22-context-overflow"]) {
    const s = loadFixture(name).response.stream, want = run(s);
    for (const size of [1, 2, 3, 7, 64, 1000]) { const d = decoder(CTX), got = []; for (let i = 0; i < s.length; i += size) got.push(...d.push(s.slice(i, i + size))); got.push(...d.end()); expect(got).toEqual(want); }
    expect(run(s.replaceAll("\n", "\r\n"))).toEqual(want);
    expect(run(`event: response.brand_new\ndata: {"type":"response.brand_new","x":1}\n\n${s}data: [DONE]\n\n`)).toEqual(want);
  }
});
test("usage", () => {
  expect(mapUsage({ input_tokens: 13552, input_tokens_details: { cached_tokens: 13312, cache_write_tokens: 200 }, output_tokens: 40 }))
    .toEqual({ input_tokens: 240, output_tokens: 40, cache_read_input_tokens: 13312, cache_creation_input_tokens: 200 });
  expect(mapUsage({ input_tokens: 9, output_tokens: 1 })).toEqual({ input_tokens: 9, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
});
test("error classes (spec §11)", () => {
  const c = (status, body, headers = {}) => classifyError({ status, headers: new Headers(headers), text: typeof body === "string" ? body : JSON.stringify(body) });
  const e = (code, message = "m", param = null) => ({ error: { code, message, param, type: "x" } });
  expect(c(401, loadFixture("22-invalid-token").response.body)).toMatchObject({ kind: "auth", code: "invalid_api_key", status: 401 });
  expect(c(400, '{"error":{"message":"Bad Request","type":null,"code":null}}')).toEqual({ kind: "auth", expiredOnly: true, status: 400, code: null, message: "Bad Request" });
  expect(c(400, '{\n  "error": {\n    "code": null,\n    "type": null,\n    "message": "Bad Request"\n  }\n}').expiredOnly).toBe(true);   // pretty-printed, other key order
  expect(c(400, '{"error":{"message":"Bad Request","type":null,"code":null,"param":"x"}}').kind).toBe("terminal");
  expect(c(400, '{"error":{"message":"Bad Request","type":"invalid_request_error","code":null}}').kind).toBe("terminal");
  expect(c(400, loadFixture("22-system-role-item").response.body)).toMatchObject({ kind: "terminal", message: "System messages are not allowed" });
  expect(c(400, loadFixture("23-gpt-6.2-sol-none").response.body).message).toMatch(/^Unsupported value: .* \(param: reasoning\.effort\)$/);
  expect(c(429, e("subscription_sharing_usage_limit_exceeded", "You've hit your limit."))).toMatchObject({ kind: "terminal", message: "You've hit your limit.\nUsing ChatGPT plan. Manage usage: https://chatgpt.com/settings/usage" });
  for (const code of ["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"]) expect(c(503, e(code)).kind).toBe("retryable");
  expect(c(429, e("rate_limit_exceeded"), { "retry-after": "7" })).toMatchObject({ kind: "retryable", retryAfterMs: 7000 });
  expect(c(502, "<html>bad gateway</html>")).toMatchObject({ kind: "retryable", status: 502 });
  expect(c(401, e("subscription_sharing_invalid_user")).kind).toBe("auth");
  expect(c(403, e("subscription_sharing_user_not_eligible", "Not eligible."))).toMatchObject({ kind: "terminal", message: "Not eligible." });
  expect(c(400, e("subscription_sharing_unsupported_capability", "No.", "tools[0]")).message).toBe("No. (param: tools[0])");
  expect(c(400, e("subscription_sharing_route_not_supported", "Route.")).kind).toBe("terminal");
  expect(c(400, e("invalid_encrypted_content")).kind).toBe("replay_rejected");
  expect(c(400, e("invalid_value", "bad", "input[3].encrypted_content")).kind).toBe("replay_rejected");
  expect(c(400, e("context_length_exceeded")).kind).toBe("overflow");
  expect(c(500, "")).toMatchObject({ kind: "retryable", message: "HTTP 500" });
});

// Beyond the brief's cases: the edges the fetch depends on.

test("a split at every position gives the same events", () => {
  for (const name of ["1-first-inference", "22-context-overflow"]) {
    const s = loadFixture(name).response.stream, want = run(s);
    for (let i = 0; i <= s.length; i += 1) { const d = decoder(CTX); expect([...d.push(s.slice(0, i)), ...d.push(s.slice(i)), ...d.end()]).toEqual(want); }
  }
});
test("CRLF framing split one character at a time, a CR between pieces included", () => {
  const s = loadFixture("15-parallel-true").response.stream, want = run(s), crlf = s.replaceAll("\n", "\r\n");
  const d = decoder(CTX), got = [];
  for (const ch of crlf) got.push(...d.push(ch));
  got.push(...d.end());
  expect(got).toEqual(want);
});
test("a last event with no blank line after it still counts", () => {
  expect(run(oaStream(oaText("a"), oaCompleted()).replace(/\n\n$/, "")).at(-1).type).toBe("finish");
});
test("indices count blocks in the order they start", () => {
  const ev = run(oaStream(oaReasoning({ id: "rs_1", summaries: ["t"], encrypted: "E" }), oaText("hi", { outputIndex: 1 }),
    oaCall({ callId: "call_1", name: "Read", args: { file_path: "/a" }, outputIndex: 2 }), oaCompleted()));
  expect(ev.filter((e) => e.type === "content_block_start").map((e) => [e.index, e.content_block.type])).toEqual([[0, "thinking"], [1, "text"], [2, "tool_use"]]);
  expect(argsOf(ev, 2)).toEqual({ file_path: "/a" });
  expect(ev.at(-1).stop).toEqual({ kind: "tool_use" });
});
test("a call whose arguments came only with the item's end gets them as one delta", () => {
  const added = oaEvent("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_9", name: "Bash", arguments: "" } });
  const done = oaEvent("response.output_item.done", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_9", name: "Bash", arguments: '{"command":"ls"}' } });
  const ev = run(oaStream(added, done, oaCompleted()));
  expect(ev.filter((e) => e.delta?.type === "input_json_delta")).toEqual([{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } }]);
  expect(ev.filter((e) => e.type === "content_block_stop")).toEqual([{ type: "content_block_stop", index: 0 }]);
  // Deltas already seen are not sent a second time.
  expect(run(oaStream(oaCall({ callId: "call_1", name: "x", args: { a: 1 } }), oaCompleted())).filter((e) => e.delta?.type === "input_json_delta").length).toBe(1);
});
test("a refusal part is a text block", () => {
  const at = { item_id: "msg_1", output_index: 0, content_index: 0 };
  const ev = run(oaStream(oaEvent("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_1", content: [] } }),
    oaEvent("response.content_part.added", { ...at, part: { type: "refusal", refusal: "" } }), oaEvent("response.refusal.delta", { ...at, delta: "I can't." }),
    oaEvent("response.content_part.done", { ...at, part: { type: "refusal", refusal: "I can't." } }), oaCompleted()));
  expect(ev.slice(0, 3)).toEqual([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "I can't." } }, { type: "content_block_stop", index: 0 }]);
});
test("finish carries the mapped usage; an incomplete reply carries it too", () => {
  expect(run(oaStream(oaText("a"), oaCompleted({ input: 50, cached: 30, cacheWrite: 4, output: 7 }))).at(-1).usage)
    .toEqual({ input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 30, cache_creation_input_tokens: 4 });
  expect(run(oaStream(oaIncomplete("max_output_tokens", { input: 10, output: 3 }))).at(-1)).toEqual({ type: "finish", stop: { kind: "max_tokens" },
    usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
test("an incomplete reason nobody named is retried once", () => {
  expect(run(oaStream(oaIncomplete("something_new"))).at(-1).stop).toEqual({ kind: "retry_once", reason: "something_new" });
});
test("in-stream failures are classed by code, once", () => {
  const one = (s) => { const f = run(s).filter((e) => e.type === "failure"); expect(f.length).toBe(1); return f[0].failure; };
  expect(one(oaStream(oaFailed("server_error", "Oops.")))).toEqual({ kind: "retryable", code: "server_error", type: "invalid_request_error", message: "Oops." });
  expect(one(oaStream(oaFailed("rate_limit_exceeded", "Slow.")))).toMatchObject({ kind: "retryable" });
  expect(one(oaStream(oaFailed("invalid_encrypted_content", "No.")))).toMatchObject({ kind: "replay_rejected", code: "invalid_encrypted_content" });
  expect(one(oaStream(oaFailed("subscription_sharing_usage_limit_exceeded", "Limit.")))).toMatchObject({ kind: "terminal", message: "Limit.\nUsing ChatGPT plan. Manage usage: https://chatgpt.com/settings/usage" });
  expect(one(oaStream(oaFailed("weird_code", "Strange.")))).toMatchObject({ kind: "terminal", code: "weird_code", message: "Strange." });
  // response.failed alone, and an error event in the public API's flat shape.
  const failed = (error) => oaEvent("response.failed", { response: { status: "failed", error } });
  expect(one(oaStream(failed({ code: "context_length_exceeded", message: "Too long." })))).toEqual({ kind: "overflow", code: "context_length_exceeded", message: "Too long." });
  expect(one(oaStream(failed(null)))).toMatchObject({ kind: "terminal" });
  expect(one(oaStream(failed(null))).message).toBeTruthy();
  expect(one(oaStream(oaEvent("error", { code: "server_error", message: "Flat.", param: null })))).toEqual({ kind: "retryable", code: "server_error", message: "Flat." });
  expect(one(oaStream(oaEvent("error", { code: null, message: "bad", param: "input[2].encrypted_content" })))).toMatchObject({ kind: "replay_rejected" });
});
test("nothing after the reply's end or failure is decoded", () => {
  const ev = run(oaStream(oaText("a"), oaCompleted(), oaText("late", { outputIndex: 1 }), oaFailed("server_error", "x")));
  expect(ev.at(-1).type).toBe("finish");
  expect(texts(ev)).toBe("a");
  expect(run(oaStream(oaFailed("server_error", "x"), oaText("late"), oaCompleted())).map((e) => e.type)).toEqual(["failure"]);
});
test("a stream that stops early ends with no finish; the fetch reports it", () => {
  const ev = run(oaCreated() + oaEvent("response.output_item.added", { output_index: 0, item: { type: "message", id: "m", content: [] } }));
  expect(ev).toEqual([]);
});
test("junk data and comments are skipped", () => {
  expect(run(`: keep-alive\n\ndata: {not json\n\n${oaStream(oaText("a"), oaCompleted())}`)).toEqual(run(oaStream(oaText("a"), oaCompleted())));
});
test("classifyError takes plain header objects, missing headers and odd retry-after values", () => {
  const body = JSON.stringify({ error: { code: "rate_limit_exceeded", message: "m" } });
  expect(classifyError({ status: 429, headers: { "retry-after": "2.5" }, text: body }).retryAfterMs).toBe(2500);
  expect(classifyError({ status: 429, text: body })).toEqual({ kind: "retryable", status: 429, code: "rate_limit_exceeded", message: "m" });
  expect(classifyError({ status: 503, headers: new Headers({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }), text: "" }).retryAfterMs).toBeUndefined();
  expect(classifyError({ status: 503, headers: new Headers({ "retry-after": "-3" }), text: "" }).retryAfterMs).toBeUndefined();
});
test("classifyError keeps the type and param a terminal or replay failure came with, for the logs", () => {
  const f = classifyError({ status: 400, headers: new Headers(), text: JSON.stringify({ error: { code: "x", type: "invalid_request_error", param: "p", message: "m" } }) });
  expect(f).toEqual({ kind: "terminal", status: 400, code: "x", type: "invalid_request_error", param: "p", message: "m (param: p)" });
  const r = classifyError({ status: 400, headers: new Headers(), text: JSON.stringify({ error: { code: "invalid_encrypted_content", type: "invalid_request_error", param: null, message: "m" } }) });
  expect(r).toEqual({ kind: "replay_rejected", status: 400, code: "invalid_encrypted_content", type: "invalid_request_error", message: "m" });
  expect(classifyError({ status: 400, headers: new Headers(), text: '{"detail":"Unsupported parameter: foo"}' })).toEqual({ kind: "terminal", status: 400, message: "Unsupported parameter: foo" });
  expect(classifyError({ status: 404, headers: new Headers(), text: "  not here  " })).toEqual({ kind: "terminal", status: 404, message: "not here" });
});
test("every kind keeps the type and param OpenAI sent, and only those (ruling 32)", () => {
  const c = (status, error) => classifyError({ status, headers: new Headers(), text: JSON.stringify({ error }) });
  expect(c(400, { code: "context_length_exceeded", type: "invalid_request_error", param: "input", message: "Too long." }))
    .toEqual({ kind: "overflow", status: 400, code: "context_length_exceeded", type: "invalid_request_error", param: "input", message: "Too long." });
  expect(c(503, { code: "server_error", type: "server_error", param: null, message: "m" })).toEqual({ kind: "retryable", status: 503, code: "server_error", type: "server_error", message: "m" });
  expect(c(401, { code: "invalid_api_key", type: "invalid_request_error", param: null, message: "m" })).toEqual({ kind: "auth", status: 401, code: "invalid_api_key", type: "invalid_request_error", message: "m" });
  const overflow = c(400, { code: "context_length_exceeded", message: "Too long." });
  expect("type" in overflow || "param" in overflow).toBe(false);
});
test("a 5xx naming encrypted_content is not a replay rejection; a 400 detail naming it is", () => {
  expect(classifyError({ status: 500, text: JSON.stringify({ error: { code: "server_error", message: "encrypted_content store down" } }) }).kind).toBe("retryable");
  expect(classifyError({ status: 400, text: '{"detail":"Invalid encrypted_content"}' }).kind).toBe("replay_rejected");
});
test("the assembled translator", () => {
  expect(openaiTranslator).toEqual({ buildRequest, decoder, classifyError });
});
test("the plan line and the usage link (ProviderInfo)", () => {
  expect(providerInfo("openai")).toMatchObject({ planLine: "Using ChatGPT plan", manageUsageUrl: "https://chatgpt.com/settings/usage" });
  expect(providerInfo("google")).toMatchObject({ planLine: "Using Antigravity plan", manageUsageUrl: null });
  expect(providerInfo("fake")).toMatchObject({ planLine: null, manageUsageUrl: null });
});
