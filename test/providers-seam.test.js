import "./support/provider-env.js";
import { expect, test } from "bun:test";
import { registryEntry } from "../customize/added/src/meow-models.js";
import {
  BILLING_PREFIX, BLOCK_TYPES, OUTPUT_CONFIG_KEYS, OVERFLOW_MARKER, REQUEST_KEYS, estimateTokens, foldEvents, isMarkedProviderError,
  isProviderOverflowError, jsonResponse, localAnswer, markedErrorBody, markedProviderMessage, overflowBody, resolveEffort,
  sanitizeInbound, sse, streamErrorBody, streamOverflowBody, syntheticIds,
} from "../customize/added/src/meow-provider-seam.js";

test("the tables name every key and block type of the brief", () => {
  expect(Object.keys(REQUEST_KEYS).filter((k) => REQUEST_KEYS[k] === "mapped").sort()).toEqual(
    ["messages", "model", "output_config", "stop_sequences", "system", "tool_choice", "tools"]);
  expect(Object.keys(REQUEST_KEYS).filter((k) => REQUEST_KEYS[k] === "shape")).toEqual(["stream"]);
  expect(Object.keys(REQUEST_KEYS).filter((k) => REQUEST_KEYS[k] === "dropped").sort()).toEqual(
    ["betas", "context_management", "diagnostics", "max_tokens", "metadata", "safeguards", "speed", "temperature", "thinking", "thread", "top_p"]);
  expect(OUTPUT_CONFIG_KEYS).toEqual({ effort: "mapped", format: "dropped" });
  expect(Object.keys(BLOCK_TYPES).filter((k) => BLOCK_TYPES[k] === "mapped")).toHaveLength(7);
  expect(Object.keys(BLOCK_TYPES).filter((k) => BLOCK_TYPES[k] === "dropped")).toHaveLength(17);
  expect(BILLING_PREFIX).toBe("x-anthropic-billing-header:");
});

test("allow-list: keys by table, unknown reported once, billing header gone", () => {
  const { request, report } = sanitizeInbound({ model: "fake-sol", stream: true, max_tokens: 9, metadata: { user_id: "u" }, brand_new: 1,
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=1; cch=0" }, { type: "text", text: "You are", cache_control: { type: "ephemeral" } }],
    output_config: { effort: "high", format: { type: "json" } },
    messages: [{ role: "user", content: "hi", clear_at: 3 }, { role: "assistant", content: [{ type: "text", text: "a", citations: [] }, { type: "server_tool_use", id: "s" }, { type: "tool_reference", tool_name: "x" }] }],
    tools: [{ name: "Read", description: "r", input_schema: { type: "object" }, defer_loading: true, cache_control: {} }, { type: "web_search_20250305", name: "web_search" }] });
  expect(Object.keys(request).sort()).toEqual(["messages", "model", "output_config", "stream", "system", "tools", "web_search"]);
  expect(request.web_search).toEqual({ allowed_domains: [], blocked_domains: [] }); // the server tool's rules, for native search
  expect(request.system).toEqual([{ type: "text", text: "You are" }]);
  expect(request.output_config).toEqual({ effort: "high" });
  expect(request.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }, { role: "assistant", content: [{ type: "text", text: "a" }] }]);
  expect(request.tools).toEqual([{ name: "Read", description: "r", input_schema: { type: "object" } }]);
  expect(Object.keys(report).sort()).toEqual(["blocks", "dropped", "keys", "unknown"]);
  expect(report.unknown).toEqual(["brand_new"]);
  expect(report.dropped).toEqual(expect.arrayContaining(["max_tokens", "metadata", "output_config.format", "server_tool_use", "tool_reference", "tool:web_search_20250305"]));
});

test("the report lists keys and block types sorted and unique", () => {
  const { report } = sanitizeInbound({ model: "m", messages: [
    { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }, { type: "mystery" }] }] });
  expect(report.keys).toEqual(["messages", "model"]);
  expect(report.blocks).toEqual(["mystery", "text"]);
  expect(report.unknown).toEqual(["mystery"]);
  expect(report.dropped).toEqual([]);
});

test("a string system is one text block, and a billing-only system disappears", () => {
  expect(sanitizeInbound({ model: "m", system: "Be brief", messages: [] }).request.system).toEqual([{ type: "text", text: "Be brief" }]);
  const billing = sanitizeInbound({ model: "m", system: `${BILLING_PREFIX} cc_version=2`, messages: [] }).request;
  expect("system" in billing).toBe(false);
});

test("the inbound body is left untouched", () => {
  const body = { model: "m", system: [{ type: "text", text: "s", cache_control: {} }], messages: [{ role: "user", content: "hi", x: 1 }] };
  const before = JSON.stringify(body);
  sanitizeInbound(body);
  expect(JSON.stringify(body)).toBe(before);
});

test("image and document blocks keep only base64 sources", () => {
  const img = (source) => ({ role: "user", content: [{ type: "image", source }, { type: "document", source }] });
  const { request, report } = sanitizeInbound({ model: "fake-sol", messages: [img({ type: "url", url: "https://x" }), img({ type: "file", file_id: "f" }), img({ type: "base64", media_type: "image/png", data: "AA" })] });
  expect(request.messages.map(m => m.content.length)).toEqual([0, 0, 2]);
  expect(report.dropped).toEqual(expect.arrayContaining(["image:url", "document:url", "image:file", "document:file"]));
});

test("tool_result keeps tool_use_id, is_error and its text and image parts", () => {
  const { request } = sanitizeInbound({ model: "fake-sol", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "boom", cache_control: {} }] }] });
  expect(request.messages[0].content[0]).toEqual({ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "boom" }] });
});

test("tool_result parts: base64 images stay, references and url images go", () => {
  const png = { type: "base64", media_type: "image/png", data: "AA" };
  const { request, report } = sanitizeInbound({ model: "m", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [
    { type: "text", text: "ok", cache_control: {} }, { type: "image", source: png }, { type: "image", source: { type: "url", url: "u" } }, { type: "tool_reference", tool_name: "x" }] }] }] });
  expect(request.messages[0].content[0]).toEqual({ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "ok" }, { type: "image", source: png }] });
  expect(report.dropped).toEqual(expect.arrayContaining(["image:url", "tool_reference"]));
});

test("tool_use and thinking keep only their own fields", () => {
  const { request } = sanitizeInbound({ model: "m", messages: [{ role: "assistant", content: [
    { type: "thinking", thinking: "t", signature: "s", extra: 1 }, { type: "tool_use", id: "u1", name: "Read", input: { a: 1 }, caller: "x" }] }] });
  expect(request.messages[0].content).toEqual([{ type: "thinking", thinking: "t", signature: "s" }, { type: "tool_use", id: "u1", name: "Read", input: { a: 1 } }]);
});

test("effort: explicit, nearest lower, thinking disabled, default", () => {
  const sol = registryEntry("fake-sol");
  expect(resolveEffort({ output_config: { effort: "high" } }, sol)).toBe("high");
  expect(resolveEffort({ output_config: { effort: "max" } }, sol)).toBe("xhigh");
  expect(resolveEffort({ thinking: { type: "disabled" } }, sol)).toBe("low");
  expect(resolveEffort({}, sol)).toBe("medium");
});

test("effort: an explicit level beats disabled thinking, and an unknown level falls back", () => {
  const sol = registryEntry("fake-sol");
  expect(resolveEffort({ output_config: { effort: "high" }, thinking: { type: "disabled" } }, sol)).toBe("high");
  expect(resolveEffort({ output_config: { effort: "loud" } }, sol)).toBe("medium");
  const narrow = { effortLevels: ["medium", "high"], defaultEffort: "high" };
  expect(resolveEffort({ output_config: { effort: "low" } }, narrow)).toBe("medium");
  expect(resolveEffort({ thinking: { type: "disabled" } }, narrow)).toBe("medium");
});

test("local answers", async () => {
  const u = "http://meowcode-provider.invalid", at = (url, body) => localAnswer({ method: "POST", url, body, provider: "fake", model: "fake-sol" });
  expect((await localAnswer({ method: "GET", url: `${u}/v1/models`, body: {}, provider: "fake", model: "fake-sol" })).status).toBe(404);
  const probe = at(`${u}/v1/messages?beta=true`, { model: "fake-sol", max_tokens: 1, messages: [{ role: "user", content: "Hi" }] });
  expect(await probe.json()).toMatchObject({ type: "message", role: "assistant", model: "fake-sol", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  expect(at(`${u}/v1/messages`, { model: "fake-sol", messages: [] }).status).toBe(400);
  expect(at(`${u}/v1/messages`, { model: "fake-sol", max_tokens: 1, messages: [] }).status).toBe(400);   // empty messages wins over the probe
  expect(at(`${u}/v1/messages?beta=true`, { model: "fake-sol", max_tokens: 1, stream: true, messages: [{ role: "user", content: "Hi" }] })).toBeNull();
});

test("local answers: ordinary requests pass, headers are exactly two, errors are Anthropic-shaped", async () => {
  const u = "http://meowcode-provider.invalid", at = (method, url, body) => localAnswer({ method, url, body, provider: "fake", model: "fake-sol" });
  expect(at("POST", `${u}/v1/messages`, { model: "fake-sol", max_tokens: 4096, messages: [{ role: "user", content: "Hi" }] })).toBeNull();
  const probe = at("POST", `${u}/v1/messages`, { max_tokens: 1, messages: [{ role: "user", content: "Hi" }] });
  expect([...probe.headers.keys()].sort()).toEqual(["content-type", "request-id"]);
  expect(probe.headers.get("content-type")).toBe("application/json");
  expect(probe.headers.get("request-id")).toMatch(/^req-fk-[0-9a-f]{32}$/);
  expect((await probe.json()).id).toMatch(/^msg-fk-[0-9a-f]{32}$/);
  const empty = at("POST", `${u}/v1/messages`, { model: "fake-sol" });
  expect(empty.status).toBe(400);
  expect((await empty.json()).error.type).toBe("invalid_request_error");
  const other = at("GET", `${u}/v1/messages`, {});
  expect(other.status).toBe(404);
  expect(await other.json()).toMatchObject({ type: "error", error: { type: "not_found_error" } });
  expect(at("POST", `${u}/v1/messages`, undefined).status).toBe(400);
});

test("the query string is ignored", () => {
  const u = "http://meowcode-provider.invalid", body = { model: "fake-sol", stream: true, messages: [{ role: "user", content: "x" }] };
  expect(localAnswer({ method: "POST", url: `${u}/v1/messages/count_tokens?beta=true`, body, provider: "fake", model: "fake-sol" })).toBeNull();   // served, by the fetch
  expect(localAnswer({ method: "POST", url: `${u}/v1/messages/x?beta=true`, body, provider: "fake", model: "fake-sol" }).status).toBe(404);
});

test("synthetic ids fail Anthropic's patterns", () => {
  const { messageId, requestId } = syntheticIds("fake");
  expect(messageId).toMatch(/^msg-fk-[0-9a-f]{32}$/); expect(requestId).toMatch(/^req-fk-[0-9a-f]{32}$/);
  expect(/^req_[A-Za-z0-9_-]{1,36}$/.test(requestId)).toBe(false); expect(/^msg_[A-Za-z0-9_]{1,64}$/.test(messageId)).toBe(false);
  expect(syntheticIds("openai").messageId).toMatch(/^msg-oa-/);
  expect(syntheticIds("google").requestId).toMatch(/^req-gg-/);
  expect(syntheticIds("fake").messageId).not.toBe(messageId);
});

test("marked errors", () => {
  const body = markedErrorBody("fake", { kind: "terminal", code: "usage_limit", message: "model: x; OAuth token has been revoked" });
  expect(body).toEqual({ type: "error", error: { type: "api_error", message: "model x; OAuth token was revoked", meow_provider: { provider: "fake", kind: "terminal", code: "usage_limit" } } });
  expect(isMarkedProviderError({ status: 422, error: body })).toBe(true);
  expect(isMarkedProviderError({ status: undefined, error: body })).toBe(true);           // in-stream form
  expect(isMarkedProviderError({ originalError: { error: body } })).toBe(true);
  expect(isMarkedProviderError({ cause: { error: body } })).toBe(true);
  expect(isMarkedProviderError({ status: 422, error: { type: "error", error: { type: "api_error", message: "x" } } })).toBe(false);
  for (const junk of [undefined, null, "x", 5, {}, { error: null }]) expect(isMarkedProviderError(junk)).toBe(false);   // runs on every Claude error
  expect(markedProviderMessage({ error: body })).toBe("model x; OAuth token was revoked");
});

test("marked errors: the sanitised text never holds the forbidden phrases, and detection never throws", () => {
  const body = markedErrorBody("fake", { kind: "terminal", message: "model:: a; Model: b; OAuth token has been revoked has been revoked" });
  expect(body.error.message).not.toMatch(/model:/i);
  expect(body.error.message).not.toContain("OAuth token has been revoked");
  const hostile = { get error() { throw new Error("boom"); } };
  expect(isMarkedProviderError(hostile)).toBe(false);
  expect(isMarkedProviderError({ cause: hostile })).toBe(false);
  expect(markedProviderMessage({ cause: { error: body } })).toBe(body.error.message);
  expect(markedProviderMessage({})).toBe("");
});

test("overflow message and counts", () => {
  expect(overflowBody({ tokens: 250000, limit: 200000, estimate: 1 }).error).toEqual({ type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" });
  expect(overflowBody({ limit: 200000, estimate: 150000 }).error.message).toBe("prompt is too long: 200001 tokens > 200000 maximum");
  expect(/prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)/i.test(overflowBody({ limit: 5, estimate: 9 }).error.message)).toBe(true);
});

test("an in-stream overflow carries its own marker, not the marked-error one", () => {
  const body = overflowBody({ tokens: 9, limit: 8, estimate: 1 });
  const marked = streamOverflowBody(body);
  expect(marked).toEqual({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 9 tokens > 8 maximum", [OVERFLOW_MARKER]: true } });
  expect(OVERFLOW_MARKER).toBe("meow_provider_overflow");
  expect(body.error).not.toHaveProperty(OVERFLOW_MARKER); // the 400's body is left as it was
  // as the SDK holds an in-stream error: the event's body as `error`, also under cause or originalError
  for (const err of [{ error: marked }, { cause: { error: marked } }, { originalError: { error: marked } }]) expect(isProviderOverflowError(err)).toBe(true);
  for (const err of [{ error: body }, { error: { error: { [OVERFLOW_MARKER]: "yes" } } }, {}, null, undefined]) expect(isProviderOverflowError(err)).toBe(false);
  expect(isProviderOverflowError({ get error() { throw new Error("boom"); } })).toBe(false);
  expect(isMarkedProviderError({ error: marked })).toBe(false); // formatting never prints it verbatim
});

test("stream error body is an unmarked api_error", () => {
  expect(streamErrorBody("cut off")).toEqual({ type: "error", error: { type: "api_error", message: "cut off" } });
});

test("sse writes one event frame", () => {
  const event = { type: "ping" };
  expect(sse(event)).toBe('event: ping\ndata: {"type":"ping"}\n\n');
});

test("jsonResponse carries exactly content-type and request-id", async () => {
  const res = jsonResponse(422, { a: 1 }, "req-fk-x");
  expect(res.status).toBe(422);
  expect([...res.headers.entries()].sort()).toEqual([["content-type", "application/json"], ["request-id", "req-fk-x"]]);
  expect(await res.json()).toEqual({ a: 1 });
});

test("fold: events become one Message", () => {
  const m = foldEvents([
    { type: "message_start", message: { id: "msg-fk-1", type: "message", role: "assistant", model: "fake-sol", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "t" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "meow1:fake:s" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_fk_1", name: "Read", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"file_" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "path\":\"/x\"}" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    { type: "message_stop" }]);
  expect(m).toEqual({ id: "msg-fk-1", type: "message", role: "assistant", model: "fake-sol", stop_reason: "tool_use", stop_sequence: null,
    content: [{ type: "thinking", thinking: "t", signature: "meow1:fake:s" }, { type: "tool_use", id: "toolu_fk_1", name: "Read", input: { file_path: "/x" } }],
    usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});

test("fold: text deltas join, an argument-less tool_use keeps its start input, pings are ignored", () => {
  const m = foldEvents([
    { type: "message_start", message: { id: "i", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: "ping" },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "he" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "llo" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "Now", input: {} } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" }]);
  expect(m.content).toEqual([{ type: "text", text: "hello" }, { type: "tool_use", id: "t", name: "Now", input: {} }]);
  expect(m.usage).toEqual({ input_tokens: 0, output_tokens: 3 });
  expect(m.stop_reason).toBe("end_turn");
});

test("estimateTokens is ceil(chars / 4)", () => { expect(estimateTokens("abcde")).toBe(2); expect(estimateTokens("")).toBe(0); });
