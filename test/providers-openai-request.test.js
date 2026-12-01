import "./support/openai-env.js";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { sanitizeInbound } from "../customize/added/src/meow-provider-seam.js";
import {
  API_BASE, NAMESPACE, OPENAI_HEADER_NAMES, REPLAY_REJECTION_CODES, SIGNATURE_PREFIX, apiBase, buildRequest, decodeSignature,
  decodeToolId, encodeSignature, encodeToolId, isReplayRejection, loopbackOverride, toInput,
} from "../customize/added/src/meow-openai-wire.js";
import { loadFixture } from "./support/openai-stream.js";

// A file that ran earlier must not point the URL elsewhere; whatever was set is put back after.
const SAVED = { api: process.env.MEOWCODE_OPENAI_API_BASE, auth: process.env.MEOWCODE_OPENAI_AUTH_BASE };
const restore = (name, value) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
beforeEach(() => { delete process.env.MEOWCODE_OPENAI_API_BASE; delete process.env.MEOWCODE_OPENAI_AUTH_BASE; });
afterAll(() => { restore("MEOWCODE_OPENAI_API_BASE", SAVED.api); restore("MEOWCODE_OPENAI_AUTH_BASE", SAVED.auth); });

const ENTRY = { id: "gpt-6.1-sol", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh", "max"], effortWire: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  defaultEffort: "low", imageInput: true, pdfInput: true, parallelToolCalls: true };
const ctx = (over = {}) => ({ model: "gpt-6.1-sol", entry: ENTRY, effort: "medium", cacheKey: "sess-1", shape: "stream", token: "at-1",
  replay: { dropReasoning: false, skipSignatures: false }, followUp: false, report: { keys: [], blocks: [], unknown: [], dropped: [] }, ...over });
const req = (messages, over = {}) => sanitizeInbound({ model: "gpt-6.1-sol", stream: true, system: [{ type: "text", text: "You are" }, { type: "text", text: "Be brief" }], messages, ...over }).request;
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const body = (r, c = ctx()) => JSON.parse(buildRequest(r, c).body);
const sig = (id, enc) => encodeSignature({ id, encrypted_content: enc });

test("constants", () => {
  expect([API_BASE, NAMESPACE, SIGNATURE_PREFIX]).toEqual(["https://api.openai.com/v1", "meowcode", "meow1:openai:"]);
  expect(OPENAI_HEADER_NAMES).toEqual(["accept", "authorization", "content-type", "session-id"]);
  expect(Object.keys(buildRequest(req([user("hi")]), ctx()).headers).sort()).toEqual(OPENAI_HEADER_NAMES);
});
test("headers are the fixed list, and session-id is the prompt_cache_key", () => {
  const { url, headers, body: text } = buildRequest(req([user("hi")]), ctx());
  expect(url).toBe("https://api.openai.com/v1/responses");
  expect(headers).toEqual({ "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer at-1", "session-id": "sess-1" });
  const b = JSON.parse(text);
  expect(b.prompt_cache_key).toBe("sess-1");
  expect(Object.keys(b)).toEqual(["model", "instructions", "input", "reasoning", "include", "store", "stream", "prompt_cache_key"]);
  expect(b).toMatchObject({ model: "gpt-6.1-sol", instructions: "You are\n\nBe brief", reasoning: { effort: "medium", summary: "auto" }, include: ["reasoning.encrypted_content"], store: false, stream: true });
});
test("a fold request still streams, and the key is ctx.cacheKey as given", () => {
  const { headers, body: text } = buildRequest(req([user("hi")], { stream: false }), ctx({ shape: "fold", cacheKey: "k-9f2a" }));
  expect([headers["session-id"], JSON.parse(text).prompt_cache_key, JSON.parse(text).stream]).toEqual(["k-9f2a", "k-9f2a", true]);
});
test("tools go raw in one namespace, in upstream's order", () => {
  const schema = loadFixture("16-long-name-ref-anyof-format").request.body.tools[0].tools[0];
  const tools = [{ name: "Read", description: "r", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }, { name: schema.name, description: schema.description, input_schema: schema.parameters }];
  const b = body(req([user("hi")], { tools }));
  expect(Object.keys(b)).toEqual(["model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "include", "store", "stream", "prompt_cache_key"]);
  expect(b.tools).toEqual([{ type: "namespace", name: "meowcode", description: "Meowcode tools.", tools: [
    { type: "function", name: "Read", description: "r", strict: false, parameters: tools[0].input_schema }, schema] }]);
  expect([b.tool_choice, b.parallel_tool_calls]).toEqual(["auto", true]);
});
test("tool_choice", () => {
  const t = [{ name: "Read", description: "r", input_schema: { type: "object" } }];
  const choice = (tool_choice) => body(req([user("hi")], { tools: t, tool_choice })).tool_choice;
  expect([choice({ type: "auto" }), choice({ type: "any" }), choice({ type: "tool", name: "Read" }), choice({ type: "none" })]).toEqual(["auto", "required", { type: "function", name: "Read" }, "none"]);
  expect(body(req([user("hi")], { tools: t }), ctx({ entry: { ...ENTRY, parallelToolCalls: false } })).parallel_tool_calls).toBe(false);
  expect(Object.keys(body(req([user("hi")], { tools: [], tool_choice: { type: "any" } })))).not.toContain("tool_choice");
});
test("effort goes through the entry's wire map", () => {
  for (const e of ENTRY.effortLevels) expect(body(req([user("hi")]), ctx({ effort: e })).reasoning.effort).toBe(e);
  expect(body(req([user("hi")]), ctx({ effort: "max", entry: { ...ENTRY, effortWire: { ...ENTRY.effortWire, max: "xhigh" } } })).reasoning.effort).toBe("xhigh");
});
test("images and PDFs, as the live test sent them", () => {
  const fx = loadFixture("18-input-image").request.body.input, data = fx[0].content[1].image_url.split(",")[1];
  expect(toInput([{ role: "user", content: [{ type: "text", text: fx[0].content[0].text }, { type: "image", source: { type: "base64", media_type: "image/png", data } }] }], { entry: ENTRY, replay: {} })).toEqual(fx);
  const pdf = loadFixture("18-input-file-pdf").request.body.input[0].content[1];
  const out = toInput([{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.file_data.split(",")[1] } }] }], { entry: ENTRY, replay: {} });
  expect(out[0].content[0]).toEqual({ ...pdf, filename: "document.pdf" });
});
test("flags off: the part is dropped and reported", () => {
  const c = ctx({ entry: { ...ENTRY, imageInput: false, pdfInput: false } });
  const b = body(req([{ role: "user", content: [{ type: "text", text: "x" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AA" } }] }]), c);
  expect(b.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "x" }] }]);
  expect(c.report.dropped).toEqual(expect.arrayContaining(["image:flag-off", "document:flag-off"]));
  body(req([{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } }] }]), c);
  expect(c.report.dropped.filter((d) => d === "image:flag-off")).toHaveLength(1);
});
test("a replayed call matches the shape OpenAI accepted (#14)", () => {
  const fx = loadFixture("14-replay-no-item-id-tools").request.body.input, call = fx[1];
  const id = encodeToolId(call.call_id);
  expect(toInput([{ role: "user", content: [{ type: "text", text: fx[0].content[0].text }] },
    { role: "assistant", content: [{ type: "tool_use", id, name: "lookup", input: { key: "alpha" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: '{"value": 42}' }] }] }], { entry: ENTRY, replay: {} })).toEqual(fx);
  expect(JSON.stringify(toInput([{ role: "assistant", content: [{ type: "tool_use", id, name: "lookup", input: { key: "alpha" } }] }], { entry: ENTRY, replay: {} })[0])).toBe(JSON.stringify(call));
});
test("an assistant turn: reasoning, text and two calls, then outputs before the reminder", () => {
  const a = encodeToolId("call_a"), b = encodeToolId("call_b");
  expect(toInput([
    { role: "assistant", content: [{ type: "thinking", thinking: "plan", signature: sig("rs_1", "ENC") }, { type: "text", text: "Reading." },
      { type: "tool_use", id: a, name: "Read", input: { file_path: "/x" } }, { type: "tool_use", id: b, name: "Read", input: { file_path: "/y" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: a, content: "A" }, { type: "tool_result", tool_use_id: b, is_error: true, content: [{ type: "text", text: "no" }, { type: "text", text: "such file" }] }, { type: "text", text: "<system-reminder>r</system-reminder>" }] },
    user("next")], { entry: ENTRY, replay: {} })).toEqual([
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "ENC" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
    { type: "function_call", call_id: "call_a", namespace: "meowcode", name: "Read", arguments: "{\"file_path\":\"/x\"}" },
    { type: "function_call", call_id: "call_b", namespace: "meowcode", name: "Read", arguments: "{\"file_path\":\"/y\"}" },
    { type: "function_call_output", call_id: "call_a", output: "A" },
    { type: "function_call_output", call_id: "call_b", output: "no\nsuch file" },
    { role: "user", content: [{ type: "input_text", text: "<system-reminder>r</system-reminder>" }] },
    { role: "user", content: [{ type: "input_text", text: "next" }] }]);
});
test("item keys are in the written order", () => {
  const a = encodeToolId("call_a");
  const out = toInput([{ role: "assistant", content: [{ type: "thinking", thinking: "p", signature: sig("rs_1", "E") }, { type: "text", text: "t" }, { type: "tool_use", id: a, name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: a, content: "A" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QQ" } }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "QQ" } }] }], { entry: ENTRY, replay: {} });
  expect(out.map((i) => Object.keys(i))).toEqual([["type", "id", "summary", "encrypted_content"], ["type", "role", "content"], ["type", "call_id", "namespace", "name", "arguments"], ["type", "call_id", "output"], ["role", "content"]]);
  expect(out.at(-1).content.map((p) => Object.keys(p))).toEqual([["type", "image_url", "detail"], ["type", "filename", "file_data"]]);
});
test("a tool result's image follows the outputs", () => {                    // Review Focus 4
  const a = encodeToolId("call_a");
  const out = toInput([{ role: "assistant", content: [{ type: "tool_use", id: a, name: "Read", input: { file_path: "/p.png" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: a, content: [{ type: "text", text: "image" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QQ" } }] }, { type: "text", text: "reminder" }] }], { entry: ENTRY, replay: {} });
  expect(out.slice(1)).toEqual([{ type: "function_call_output", call_id: "call_a", output: "image" },
    { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,QQ", detail: "auto" }, { type: "input_text", text: "reminder" }] }]);
});
test("history from another provider", () => {                               // Review Focus 5
  const fx = loadFixture("37-claude-id").request.body.input, cid = fx[1].call_id;
  const out = toInput([user("q"), { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "EqQBCkYIBhgCKkA" }, { type: "redacted_thinking", data: "x" }, { type: "thinking", thinking: "g", signature: "meow1:google:W10=" }, { type: "tool_use", id: cid, name: "lookup", input: { key: "alpha" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: cid, content: '{"value": 42}' }] }], { entry: ENTRY, replay: {} });
  expect(out.slice(1)).toEqual([{ ...fx[1] }, fx[2]]);
});
test("dropReasoning leaves reasoning items out", () => {
  const h = [{ role: "assistant", content: [{ type: "thinking", thinking: "p", signature: sig("rs_1", "E") }, { type: "text", text: "t" }] }, user("u")];
  expect(toInput(h, { entry: ENTRY, replay: { dropReasoning: true } }).map((i) => i.type ?? i.role)).toEqual(["message", "user"]);
  expect(toInput([{ role: "assistant", content: [{ type: "thinking", thinking: "", signature: sig("rs_2", "E") }] }, user("u")], { entry: ENTRY, replay: {} })[0].summary).toEqual([]);
  expect(body(req(h), ctx({ replay: { dropReasoning: true, skipSignatures: true } })).input.map((i) => i.type ?? i.role)).toEqual(["message", "user"]);
});
test("a trailing assistant message folds into a user note", () => {
  expect(body(req([user("q"), { role: "assistant", content: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }] }])).input.at(-1))
    .toEqual({ role: "user", content: [{ type: "input_text", text: "continue from: part one\n\npart two" }] });
  const a = encodeToolId("call_a");
  expect(body(req([user("q"), { role: "assistant", content: [{ type: "thinking", thinking: "p", signature: sig("rs_1", "E") }, { type: "text", text: "half" }, { type: "tool_use", id: a, name: "Read", input: {} }] }])).input)
    .toEqual([{ role: "user", content: [{ type: "input_text", text: "q" }] }, { role: "user", content: [{ type: "input_text", text: "continue from: half" }] }]);
});
test("stop_sequences are not sent and are reported", () => {
  const c = ctx(); const b = body(req([user("hi")], { stop_sequences: ["X"] }), c);
  expect("stop" in b || "stop_sequences" in b).toBe(false); expect(c.report.dropped).toContain("stop_sequences");
});
test("ids and signatures round-trip", () => {
  for (const c of ["call_scrub0003", "call_" + "x".repeat(60)]) { expect(encodeToolId(c)).toMatch(/^toolu_oa_[A-Za-z0-9_-]+$/); expect(decodeToolId(encodeToolId(c))).toBe(c); }
  for (const t of ["toolu_01A09q90qw90lq917835lq9a", "toolu_gg_n3", "call_raw", "toolu_oa_", "toolu_oa_%%"]) expect(decodeToolId(t)).toBe(t);
  expect(decodeSignature(sig("rs_1", "ENC"))).toEqual({ id: "rs_1", encrypted_content: "ENC" });
  expect(sig("rs_1", "ENC")).toBe(SIGNATURE_PREFIX + Buffer.from('{"id":"rs_1","encrypted_content":"ENC"}').toString("base64"));
  expect(encodeSignature({ encrypted_content: "ENC", id: "rs_1" })).toBe(sig("rs_1", "ENC"));
  for (const s of ["", "meow1:openai:%%%", "meow1:google:e30=", null, "meow1:openai:" + Buffer.from('{"id":"rs_1"}').toString("base64"), "meow1:openai:" + Buffer.from("[1]").toString("base64")]) expect(decodeSignature(s)).toBeNull();
});
test("the same history gives the same bytes, and one more turn only appends", () => {   // Review Focus 4
  const a = encodeToolId("call_a");
  const h1 = [user("q"), { role: "assistant", content: [{ type: "thinking", thinking: "p", signature: sig("rs_1", "E") }, { type: "tool_use", id: a, name: "Read", input: { file_path: "/x", limit: 5 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: a, content: [{ type: "text", text: "A" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QQ" } }] }] }];
  const t = [{ name: "Read", description: "r", input_schema: { type: "object" } }];
  const b1 = buildRequest(req(h1, { tools: t }), ctx()).body;
  expect(buildRequest(req(structuredClone(h1), { tools: t }), ctx()).body).toBe(b1);
  const j1 = JSON.parse(b1), j2 = body(req([...h1, { role: "assistant", content: [{ type: "text", text: "done" }] }, user("more")], { tools: t }));
  expect(JSON.stringify(j2.input.slice(0, j1.input.length))).toBe(JSON.stringify(j1.input));
  for (const k of ["model", "instructions", "tools", "reasoning"]) expect(JSON.stringify(j2[k])).toBe(JSON.stringify(j1[k]));
});
test("the token and the report never change the body", () => {
  const r = req([user("hi")], { tools: [{ name: "Read", description: "r", input_schema: { type: "object" } }] });
  const one = buildRequest(r, ctx()), two = buildRequest(r, ctx({ token: "at-2", report: { keys: ["x"], blocks: [], unknown: ["y"], dropped: ["z"] } }));
  expect(two.body).toBe(one.body);
  expect(two.headers.authorization).toBe("Bearer at-2");
});
test("buildRequest never throws, and a null token is an empty bearer", () => {
  expect(buildRequest(req([user("hi")]), ctx({ token: null })).headers.authorization).toBe("Bearer ");
  const odd = [null, {}, { messages: "x", system: 5, tools: [null, 3] }, { messages: [null, 7, { role: "user" }, { role: "assistant", content: [null, { type: "tool_use" }, { type: "thinking", signature: 5 }] }, { role: "user", content: [{ type: "tool_result" }, { type: "image" }, { type: "document", source: null }] }] }];
  for (const r of odd) {
    const built = buildRequest(r, ctx({ report: undefined }));
    expect(Object.keys(JSON.parse(built.body)).slice(0, 3)).toEqual(["model", "instructions", "input"]);
  }
  expect(() => buildRequest(req([user("hi")]), {})).not.toThrow();
});
test("loopback overrides only", () => {
  expect(loopbackOverride("http://127.0.0.1:5/v1", API_BASE)).toBe("http://127.0.0.1:5/v1");
  expect(loopbackOverride("http://localhost:5/v1", API_BASE)).toBe("http://localhost:5/v1");
  for (const v of ["https://evil.example/v1", "http://127.0.0.2/v1", "not a url", undefined, "http://127.0.0.1.evil.example/v1", "file://localhost/etc"]) expect(loopbackOverride(v, API_BASE)).toBe(API_BASE);
  expect(apiBase()).toBe(API_BASE);
  process.env.MEOWCODE_OPENAI_API_BASE = "http://127.0.0.1:7/v1";
  expect([apiBase(), buildRequest(req([user("hi")]), ctx()).url]).toEqual(["http://127.0.0.1:7/v1", "http://127.0.0.1:7/v1/responses"]);
  process.env.MEOWCODE_OPENAI_API_BASE = "https://evil.example/v1";
  expect(buildRequest(req([user("hi")]), ctx()).url).toBe("https://api.openai.com/v1/responses");
});
test("the replay-rejection hook: the guessed codes, and what a rejection names", () => {   // ruling 10
  expect(REPLAY_REJECTION_CODES).toEqual(["invalid_encrypted_content"]);
  expect(isReplayRejection({ code: "invalid_encrypted_content" })).toBe(true);
  expect(isReplayRejection({ code: "invalid_value", param: "input[3].encrypted_content" })).toBe(true);
  expect(isReplayRejection({ code: "x", message: "The encrypted_content could not be verified." })).toBe(true);
  for (const e of [{ code: "context_length_exceeded" }, { message: "System messages are not allowed" }, {}, null]) expect(isReplayRejection(e)).toBe(false);
});
