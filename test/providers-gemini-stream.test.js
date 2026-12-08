import { windowsFile } from "./support/provider-env.js";
// The Gemini translator's response half (spec sections 7 "Stream", "Thought signatures", "Usage"
// and 11; plan 2 Task 6): Code Assist's SSE stream in, the seam's provider events out, and
// Google's error replies as provider failures. Pure: nothing here reaches Google, the keyring or
// agy; the streams and error bodies are the live test's recordings.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  GEMINI_SKIP_REASONS, NO_SIGNATURE, buildGeminiRequest, classifyGeminiError, decodeSignature, encodeSignature, geminiDecoder,
  geminiTranslator, toolIdFromGoogle,
} from "../customize/added/src/meow-gemini-wire.js";
import { _resetRegistry } from "../customize/added/src/meow-models.js";
import { _resetProviderState, createProviderFetch, registerProvider } from "../customize/added/src/meow-provider-fetch.js";
import { fakeAuth, fakeTranslator } from "../customize/added/src/meow-fake-wire.js";
import { MSG_URL, post, sseEvents, startFakeProvider, user as fakeUser } from "./support/fake-provider.js";

const FIXTURES = path.join(import.meta.dir, "fixtures", "providers", "gemini");
const fixture = (name) => {
  const text = fs.readFileSync(path.join(FIXTURES, name), "utf8");
  return name.endsWith(".sse") ? text : JSON.parse(text);
};

const NEON = { id: "gemini-4-neon", provider: "google", maxOutput: 262144, effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "high", imageInput: true, pdfInput: true };
const CTX = { model: "gemini-4-neon", entry: NEON, effort: "high", cacheKey: "s-1", shape: "stream", token: "gg-access-1", wire: { project: "proj-test" },
  replay: { dropReasoning: false, skipSignatures: false }, followUp: false, report: { keys: [], blocks: [], unknown: [], dropped: [] } };
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });

const sseOf = (events) => events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join("");
const streamOf = (name) => sseOf(fixture(name).response.events);
const turn = (parts, extra = {}) => ({ response: { candidates: [{ content: { role: "model", parts }, ...extra }] } });

// One run of the decoder over `text` cut into pieces of `size` characters.
function run(text, ctx, size) {
  const d = geminiDecoder(ctx), out = [];
  for (let i = 0; i < text.length; i += size) out.push(...d.push(text.slice(i, i + size)));
  out.push(...d.end());
  return out;
}
// A call without an id gets a random id, so the runs are compared with those ids masked.
const masked = (events) => JSON.stringify(events).replace(/toolu_ggn_[0-9a-f]{16}/g, "toolu_ggn_X");
function decodeAll(text, ctx = CTX) {
  const runs = [1, 7, 4096].map((size) => run(text, ctx, size));
  expect(masked(runs[1])).toBe(masked(runs[0]));
  expect(masked(runs[2])).toBe(masked(runs[0]));
  return runs[2];
}

// content_block_* folded into finished blocks; a block that never stops is a test failure.
function blocks(events) {
  const open = new Map(), done = [];
  for (const e of events) {
    if (e.type === "content_block_start") {
      expect(open.has(e.index)).toBe(false);
      const b = { ...e.content_block };
      if (b.type === "tool_use") b.json = "";
      open.set(e.index, b);
    } else if (e.type === "content_block_delta") {
      const b = open.get(e.index);
      expect(b).toBeDefined();
      const d = e.delta;
      if (d.type === "thinking_delta") b.thinking += d.thinking;
      else if (d.type === "signature_delta") b.signature += d.signature;
      else if (d.type === "text_delta") b.text += d.text;
      else if (d.type === "input_json_delta") b.json += d.partial_json;
    } else if (e.type === "content_block_stop") {
      const b = open.get(e.index);
      expect(b).toBeDefined();
      open.delete(e.index);
      if (b.type === "tool_use") { b.input = JSON.parse(b.json); delete b.json; }
      done.push(b);
    }
  }
  expect([...open.keys()]).toEqual([]);
  return done;
}
const finish = (events) => events.find((e) => e.type === "finish");
const failures = (events) => events.filter((e) => e.type === "failure").map((e) => e.failure);
// Block indices count from 0 in start order, and no event follows the finish.
function wellFormed(events) {
  const starts = events.filter((e) => e.type === "content_block_start").map((e) => e.index);
  expect(starts).toEqual(starts.map((_, i) => i));
  const at = events.findIndex((e) => e.type === "finish" || e.type === "failure");
  if (at >= 0) expect(at).toBe(events.length - 1);
}

// ---------------------------------------------------------------------------------------------
// The recorded streams.

test("a parallel call turn: a carrier before the first tool_use, both calls whole, tool_use", () => {
  const ev = decodeAll(streamOf("stream-call-parallel.json"));
  wellFormed(ev);
  expect(blocks(ev)).toEqual([
    { type: "thinking", thinking: "", signature: encodeSignature({ on: "call", sig: "<SIG len=532>" }) },
    { type: "tool_use", id: toolIdFromGoogle("call_910530993227797409"), name: "get_weather", input: { city: "Paris" } },
    { type: "tool_use", id: toolIdFromGoogle("call_910530993227798700"), name: "get_weather", input: { city: "Tokyo" } }]);
  expect(finish(ev)).toEqual({ type: "finish", stop: { kind: "tool_use" }, usage: { input_tokens: 156, output_tokens: 87, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
test("a single call turn carries its signature the same way", () => {
  const ev = decodeAll(streamOf("stream-call-single.json"));
  wellFormed(ev);
  expect(blocks(ev)).toEqual([
    { type: "thinking", thinking: "", signature: encodeSignature({ on: "call", sig: "<SIG len=420>" }) },
    { type: "tool_use", id: toolIdFromGoogle("call_10109662914121643011"), name: "get_weather", input: { city: "Paris" } }]);
  expect(finish(ev)).toEqual({ type: "finish", stop: { kind: "tool_use" }, usage: { input_tokens: 139, output_tokens: 47, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
test("a call is one input_json_delta holding the whole input", () => {
  const ev = decodeAll(streamOf("stream-call-single.json"));
  expect(ev.filter((e) => e.delta?.type === "input_json_delta").map((e) => e.delta.partial_json)).toEqual([JSON.stringify({ city: "Paris" })]);
  expect(ev.find((e) => e.content_block?.type === "tool_use").content_block.input).toEqual({});
});
test("a text turn with a thought: the summary signed none, the text, a carrier after the text", () => {
  const ev = decodeAll(streamOf("stream-text-thought.json")), b = blocks(ev);
  wellFormed(ev);
  expect(b.map((x) => x.type)).toEqual(["thinking", "text", "thinking"]);
  expect(b[0].signature).toBe(NO_SIGNATURE); expect(b[0].thinking.length).toBeGreaterThan(300);
  expect(b[1].text).toBe("21");
  expect(b[2].thinking).toBe(""); expect(decodeSignature(b[2].signature)).toEqual({ on: "end", sig: expect.stringMatching(/^<SIG len=\d+>$/) });
  expect(finish(ev)).toEqual({ type: "finish", stop: { kind: "end_turn" }, usage: { input_tokens: 88, output_tokens: 1101, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
test("several thought parts make one thinking block", () => {
  const events = fixture("stream-text-thoughts.json").response.events;
  const thoughts = events.flatMap((e) => e.response.candidates[0].content.parts).filter((p) => p.thought).map((p) => p.text);
  expect(thoughts.length).toBe(4);
  const ev = decodeAll(sseOf(events)), b = blocks(ev);
  expect(b).toEqual([
    { type: "thinking", thinking: thoughts.join(""), signature: NO_SIGNATURE },
    { type: "text", text: "44" },
    { type: "thinking", thinking: "", signature: encodeSignature({ on: "end", sig: "<SIG len=9892>" }) }]);
  expect(finish(ev).stop).toEqual({ kind: "end_turn" });
});
test("agy's raw SSE: the text turn with cached usage", () => {
  const ev = decodeAll(fixture("agy-text-turn-cached.sse"));
  expect(blocks(ev)).toEqual([{ type: "text", text: "quick" }, { type: "thinking", thinking: "", signature: encodeSignature({ on: "end", sig: "<SIG len=360>" }) }]);
  expect(finish(ev).usage).toEqual({ input_tokens: 2304, output_tokens: 20, cache_read_input_tokens: 9388, cache_creation_input_tokens: 0 });
});
test("agy's raw SSE: the call turn", () => {
  const ev = decodeAll(fixture("agy-call-turn.sse"));
  expect(blocks(ev)).toEqual([
    { type: "thinking", thinking: "", signature: encodeSignature({ on: "call", sig: "<SIG len=552>" }) },
    { type: "tool_use", id: toolIdFromGoogle("call_11723725610079026660"), name: "read_file", input: { Path: "/tmp/agyws/hello.txt" } }]);
  expect(finish(ev)).toEqual({ type: "finish", stop: { kind: "tool_use" }, usage: { input_tokens: 11437, output_tokens: 158, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
test("MAX_TOKENS during the thoughts: a thinking block signed none, no carrier, max_tokens", () => {
  const ev = decodeAll(streamOf("stream-max-tokens.json"));
  expect(blocks(ev).map((b) => [b.type, b.signature])).toEqual([["thinking", NO_SIGNATURE]]);
  expect(finish(ev)).toEqual({ type: "finish", stop: { kind: "max_tokens" }, usage: { input_tokens: 47, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});

// ---------------------------------------------------------------------------------------------
// The carrier across chunk boundaries and part orders the recordings don't show.

// Bytes, decoded as the fetch decodes them (TextDecoder with stream: true).
function runBytes(text, ctx = CTX) {
  const bytes = new TextEncoder().encode(text), utf8 = new TextDecoder(), d = geminiDecoder(ctx), out = [];
  for (const byte of bytes) out.push(...d.push(utf8.decode(Uint8Array.of(byte), { stream: true })));
  out.push(...d.push(utf8.decode()), ...d.end());
  return out;
}
test("every recorded stream decodes the same fed one byte at a time as fed whole", () => {
  const streams = ["stream-call-parallel.json", "stream-call-single.json", "stream-text-thought.json", "stream-text-thoughts.json", "stream-max-tokens.json"].map(streamOf)
    .concat([fixture("agy-text-turn-cached.sse"), fixture("agy-call-turn.sse")]);
  for (const text of streams) expect(runBytes(text)).toEqual(run(text, CTX, text.length));
});
test("a long signature and multi-byte text split anywhere decode the same", () => {
  const sig = "Cr" + "x/9+".repeat(2000) + "==";
  const text = sseOf([turn([{ thought: true, text: "déjà vu 🐱 " }]), turn([{ text: "naïve → " }]), turn([{ text: "café" }]),
    turn([{ text: "", thoughtSignature: sig }], { finishReason: "STOP" })]);
  const whole = run(text, CTX, text.length);
  expect(runBytes(text)).toEqual(whole);
  expect(blocks(whole)).toEqual([
    { type: "thinking", thinking: "déjà vu 🐱 ", signature: NO_SIGNATURE },
    { type: "text", text: "naïve → café" },
    { type: "thinking", thinking: "", signature: encodeSignature({ on: "end", sig }) }]);
});
test("LF, CRLF and CR framing, a comment line and a data line split in two all read the same", () => {
  const events = [turn([{ text: "a" }]), turn([{ text: "b", thoughtSignature: "S" }], { finishReason: "STOP" })];
  const want = run(sseOf(events), CTX, 4096);
  for (const nl of ["\n", "\r\n", "\r"]) expect(decodeAll(events.map((e) => `: keepalive${nl}data: ${JSON.stringify(e)}${nl}${nl}`).join(""))).toEqual(want);
  // Two data lines of one event are joined with a newline, which JSON reads as whitespace.
  const json = JSON.stringify(events[0]), cut = json.indexOf(":") + 1; // between two tokens
  const [head, tail] = [json.slice(0, cut), json.slice(cut)];
  expect(decodeAll(`data: ${head}\ndata: ${tail}\n\n` + sseOf([events[1]]))).toEqual(want);
});
test("a last event without its blank line is still read at the end", () => {
  const ev = decodeAll(`data: ${JSON.stringify(turn([{ text: "x" }], { finishReason: "STOP" }))}`);
  expect(blocks(ev)).toEqual([{ type: "text", text: "x" }]);
  expect(finish(ev).stop).toEqual({ kind: "end_turn" });
});
test("thoughts then a signed call in the same chunk: the thinking block carries it", () => {
  const ev = decodeAll(sseOf([turn([{ thought: true, text: "plan" }, { thoughtSignature: "S1", functionCall: { id: "call_1", name: "Read", args: { file_path: "/f" } } }], { finishReason: "STOP" })]));
  wellFormed(ev);
  expect(blocks(ev)).toEqual([
    { type: "thinking", thinking: "plan", signature: encodeSignature({ on: "call", sig: "S1" }) },
    { type: "tool_use", id: toolIdFromGoogle("call_1"), name: "Read", input: { file_path: "/f" } }]);
  expect(finish(ev).stop).toEqual({ kind: "tool_use" });
});
test("thoughts then an unsigned call: the thinking block is signed none and no carrier is made", () => {
  const ev = decodeAll(sseOf([turn([{ thought: true, text: "plan" }]), turn([{ functionCall: { id: "call_1", name: "Read" } }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([
    { type: "thinking", thinking: "plan", signature: NO_SIGNATURE },
    { type: "tool_use", id: toolIdFromGoogle("call_1"), name: "Read", input: {} }]);
});
test("text then a signed call: the text closes, the carrier sits right before the tool_use", () => {
  const ev = decodeAll(sseOf([turn([{ text: "Let me look." }]), turn([{ thoughtSignature: "S1", functionCall: { id: "call_1", name: "Read", args: {} } }], { finishReason: "STOP" })]));
  wellFormed(ev);
  expect(blocks(ev)).toEqual([
    { type: "text", text: "Let me look." },
    { type: "thinking", thinking: "", signature: encodeSignature({ on: "call", sig: "S1" }) },
    { type: "tool_use", id: toolIdFromGoogle("call_1"), name: "Read", input: {} }]);
});
test("thoughts, text, a call: the summary signed none, the text, then a carrier for the call", () => {
  const ev = decodeAll(sseOf([turn([{ thought: true, text: "t" }, { text: "x" }, { thoughtSignature: "S1", functionCall: { name: "Read", id: "call_1", args: {} } }], { finishReason: "STOP" })]));
  expect(blocks(ev).map((b) => [b.type, b.signature])).toEqual([["thinking", NO_SIGNATURE], ["text", undefined], ["thinking", encodeSignature({ on: "call", sig: "S1" })], ["tool_use", undefined]]);
});
test("a thought after text opens a new thinking block, signed none at the finish", () => {
  const ev = decodeAll(sseOf([turn([{ text: "a" }]), turn([{ thought: true, text: "hmm" }]), turn([{ text: "b" }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([
    { type: "text", text: "a" }, { type: "thinking", thinking: "hmm", signature: NO_SIGNATURE }, { type: "text", text: "b" }]);
});
test("empty thought and text parts add nothing and close nothing", () => {
  const ev = decodeAll(sseOf([turn([{ thought: true, text: "a" }, { thought: true, text: "" }, { text: "" }, { thought: true, text: "b" }]), turn([{ text: "" }]), turn([{ text: "x" }, { text: "" }, { text: "y" }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([{ type: "thinking", thinking: "ab", signature: NO_SIGNATURE }, { type: "text", text: "xy" }]);
  expect(ev.filter((e) => e.type === "content_block_delta" && (e.delta.text === "" || e.delta.thinking === ""))).toEqual([]);
});
test("a signature on a thought part is held like a text part's and goes out after the text", () => {
  const ev = decodeAll(sseOf([turn([{ thought: true, text: "t", thoughtSignature: "S1" }]), turn([{ text: "x" }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([
    { type: "thinking", thinking: "t", signature: NO_SIGNATURE }, { type: "text", text: "x" },
    { type: "thinking", thinking: "", signature: encodeSignature({ on: "end", sig: "S1" }) }]);
});
test("a signature on a non-empty text part is held to the finish too", () => {
  const ev = decodeAll(sseOf([turn([{ text: "x", thoughtSignature: "S1" }]), turn([{ text: "y" }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([{ type: "text", text: "xy" }, { type: "thinking", thinking: "", signature: encodeSignature({ on: "end", sig: "S1" }) }]);
});
test("a reply with no text and no call carries no signature and no block", () => {
  const ev = decodeAll(sseOf([turn([{ text: "", thoughtSignature: "S" }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([]); expect(finish(ev).stop).toEqual({ kind: "end_turn" });
});
test("thoughts only with a trailing signature: the thinking block alone, no carrier", () => {
  const ev = decodeAll(sseOf([turn([{ thought: true, text: "t" }]), turn([{ text: "", thoughtSignature: "S" }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([{ type: "thinking", thinking: "t", signature: NO_SIGNATURE }]);
  expect(finish(ev).stop).toEqual({ kind: "end_turn" });
});
test("one signature per response: the first call's own, and every later one is dropped", () => {
  const ev = decodeAll(sseOf([turn([{ thoughtSignature: "A", functionCall: { id: "call_1", name: "Read", args: {} } }, { thoughtSignature: "B", functionCall: { id: "call_2", name: "Read", args: {} } }]),
    turn([{ text: "", thoughtSignature: "C" }], { finishReason: "STOP" })]));
  expect(blocks(ev).map((b) => [b.type, b.signature])).toEqual([["thinking", encodeSignature({ on: "call", sig: "A" })], ["tool_use", undefined], ["tool_use", undefined]]);
});
test("a call's own signature wins over one held from text; no carrier follows a tool_use", () => {   // ruling 123 m1
  const held = decodeAll(sseOf([turn([{ text: "x", thoughtSignature: "A" }]), turn([{ thoughtSignature: "B", functionCall: { id: "call_1", name: "Read", args: {} } }], { finishReason: "STOP" })]));
  expect(blocks(held).map((b) => [b.type, b.signature])).toEqual([["text", undefined], ["thinking", encodeSignature({ on: "call", sig: "B" })], ["tool_use", undefined]]);
  // The probe: a thought, text signed A, a call signed B.
  const probe = decodeAll(sseOf([turn([{ thought: true, text: "t" }]), turn([{ text: "x", thoughtSignature: "A" }]),
    turn([{ thoughtSignature: "B", functionCall: { id: "call_1", name: "Read", args: {} } }], { finishReason: "STOP" })]));
  const b = blocks(probe);
  expect(b.map((x) => [x.type, x.signature])).toEqual([["thinking", NO_SIGNATURE], ["text", undefined], ["thinking", encodeSignature({ on: "call", sig: "B" })], ["tool_use", undefined]]);
  expect(b.findIndex((x) => x.type === "tool_use")).toBe(b.length - 1);
});
test("a call without its own signature takes the held one as its carrier", () => {   // ruling 123 m1
  const fromText = decodeAll(sseOf([turn([{ text: "x", thoughtSignature: "A" }]), turn([{ functionCall: { id: "call_1", name: "Read", args: {} } }], { finishReason: "STOP" })]));
  expect(blocks(fromText).map((b) => [b.type, b.signature])).toEqual([["text", undefined], ["thinking", encodeSignature({ on: "call", sig: "A" })], ["tool_use", undefined]]);
  // Held from a thought part: the open thinking block carries it.
  const fromThought = decodeAll(sseOf([turn([{ thought: true, text: "t", thoughtSignature: "A" }]), turn([{ functionCall: { id: "call_1", name: "Read" } }, { text: "", thoughtSignature: "C" }], { finishReason: "STOP" })]));
  expect(blocks(fromThought).map((b) => [b.type, b.signature])).toEqual([["thinking", encodeSignature({ on: "call", sig: "A" })], ["tool_use", undefined]]);
});
test("a call with no args gets {} and any part that is neither text nor call is passed over", () => {
  const ev = decodeAll(sseOf([turn([{ functionCall: { id: "call_1", name: "Read" } }, { executableCode: { code: "1" } }, { inlineData: { mimeType: "image/png", data: "AA" } }], { finishReason: "STOP" })]));
  expect(blocks(ev)).toEqual([{ type: "tool_use", id: toolIdFromGoogle("call_1"), name: "Read", input: {} }]);
});
test("the bare response, without the Code Assist envelope, reads the same; unknown fields are ignored", () => {
  const ev = decodeAll(sseOf([{ ...turn([{ text: "x", brandNew: 1 }], { finishReason: "STOP", brandNew: 2 }).response, usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 }, brandNew: 3 }]));
  expect(blocks(ev)).toEqual([{ type: "text", text: "x" }]);
  expect(finish(ev)).toEqual({ type: "finish", stop: { kind: "end_turn" }, usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
test("nothing is decoded after the finish", () => {
  const ev = decodeAll(sseOf([turn([{ text: "x" }], { finishReason: "STOP" }), turn([{ text: "late" }], { finishReason: "SAFETY" })]) + "data: {oops\n\n");
  expect(blocks(ev)).toEqual([{ type: "text", text: "x" }]);
  expect(ev.filter((e) => e.type === "finish" || e.type === "failure").length).toBe(1);
  wellFormed(ev);
});

// ---------------------------------------------------------------------------------------------
// Finish reasons, usage and failures.

test("finish reasons", () => {
  const stop = (r) => finish(decodeAll(sseOf([{ response: { candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: r }] } }]))).stop;
  expect(stop("STOP")).toEqual({ kind: "end_turn" });
  expect(stop("MAX_TOKENS")).toEqual({ kind: "max_tokens" });
  for (const r of GEMINI_SKIP_REASONS) expect(stop(r)).toEqual({ kind: "skip", reason: r });
  for (const r of ["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "OTHER", "LANGUAGE", "FINISH_REASON_UNSPECIFIED", "BRAND_NEW"]) expect(stop(r)).toEqual({ kind: "retry_once", reason: r });
  expect(finish(decodeAll(sseOf([{ response: { promptFeedback: { blockReason: "OTHER" } } }]))).stop).toEqual({ kind: "skip", reason: "blockReason: OTHER" });
});
test("safety, recitation and filter stops are skipped stops, never refusals", () => {
  expect(GEMINI_SKIP_REASONS).toEqual(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION"]);
  const reasons = [...GEMINI_SKIP_REASONS.map((r) => [{ response: { candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: r }] } }]),
    ...["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "OTHER", "BLOCK_REASON_UNSPECIFIED"].map((r) => [{ response: { promptFeedback: { blockReason: r }, usageMetadata: { promptTokenCount: 9 } } }])];
  for (const events of reasons) {
    const ev = decodeAll(sseOf(events));
    expect(finish(ev).stop.kind).toBe("skip");
    expect(JSON.stringify(ev)).not.toContain("refusal");
  }
  // A blocked prompt has no candidates; its usage still counts.
  expect(finish(decodeAll(sseOf([{ response: { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 9 } } }]))))
    .toEqual({ type: "finish", stop: { kind: "skip", reason: "blockReason: SAFETY" }, usage: { input_tokens: 9, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
test("a blockReason is a skipped stop whenever no candidate has a finish reason", () => {   // ruling 123 m2
  const blocked = (candidates) => finish(decodeAll(sseOf([{ response: { candidates, promptFeedback: { blockReason: "SAFETY" } } }])));
  expect(blocked([]).stop).toEqual({ kind: "skip", reason: "blockReason: SAFETY" });
  expect(blocked([{ content: { parts: [] } }]).stop).toEqual({ kind: "skip", reason: "blockReason: SAFETY" });
  expect(blocked([{ content: { parts: [{ text: "" }] } }, { index: 1 }]).stop).toEqual({ kind: "skip", reason: "blockReason: SAFETY" });
  // A candidate's own finish reason comes first.
  expect(blocked([{ content: { parts: [{ text: "x" }] }, finishReason: "STOP" }]).stop).toEqual({ kind: "end_turn" });
});
test("image safety reasons and unknown reasons that name a safety stop are skipped, not retried", () => {   // ruling 123 m3
  const stop = (r) => finish(decodeAll(sseOf([turn([{ text: "x" }], { finishReason: r })]))).stop;
  for (const r of ["IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "AUDIO_SAFETY", "NEW_BLOCKLIST_HIT", "SPII_V2", "PROHIBITED_TOPIC", "CITATION_RECITATION"])
    expect(stop(r)).toEqual({ kind: "skip", reason: r });
  for (const r of ["IMAGE_OTHER", "NO_IMAGE", "TOO_MANY_TOOL_CALLS"]) expect(stop(r)).toEqual({ kind: "retry_once", reason: r });
});
test("a skipped stop after a call still finishes its blocks", () => {
  const ev = decodeAll(sseOf([turn([{ thoughtSignature: "S", functionCall: { id: "call_1", name: "Read", args: {} } }]), turn([{ text: "" }], { finishReason: "SAFETY" })]));
  expect(blocks(ev).map((b) => b.type)).toEqual(["thinking", "tool_use"]);
  expect(finish(ev).stop).toEqual({ kind: "skip", reason: "SAFETY" });
});
test("missing usage fields read as 0, and no finish reason means no finish event", () => {
  expect(finish(decodeAll(sseOf([{ response: { candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5 } } }]))).usage)
    .toEqual({ input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  expect(finish(decodeAll(sseOf([turn([{ text: "x" }], { finishReason: "STOP" })]))).usage).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  const cut = decodeAll(sseOf([turn([{ thought: true, text: "t" }]), turn([{ text: "x" }])]));
  expect(cut.some((e) => e.type === "finish" || e.type === "failure")).toBe(false);
  // The stream is cut: the blocks stay open for the fetch to grade.
  expect(cut.filter((e) => e.type === "content_block_stop").length).toBe(1);
  expect(decodeAll("")).toEqual([]);
});
test("the last usageMetadata counts, even when the finish chunk carries none", () => {
  const ev = decodeAll(sseOf([{ response: { candidates: [{ content: { parts: [{ text: "x" }] } }], usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 3 } } },
    turn([{ text: "" }], { finishReason: "STOP" })]));
  expect(finish(ev).usage).toEqual({ input_tokens: 6, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 });
});
test("an error object or an unreadable chunk in the stream is a failure", () => {
  const busy = decodeAll(sseOf([turn([{ text: "x" }]), { error: { code: 503, message: "The service is currently unavailable.", status: "UNAVAILABLE" } }]));
  expect(failures(busy)).toEqual([{ kind: "retryable", status: 503, code: "UNAVAILABLE", type: "UNAVAILABLE", message: "The service is currently unavailable." }]);
  wellFormed(busy);
  // A failure leaves the open block open: the fetch never closes a cut block.
  expect(busy.some((e) => e.type === "content_block_stop")).toBe(false);
  const bad = decodeAll(sseOf([turn([{ text: "x" }])]) + "data: {oops\r\n\r\n" + sseOf([turn([{ text: "y" }], { finishReason: "STOP" })]));
  expect(failures(bad)).toEqual([{ kind: "retryable", message: "Google sent an unreadable stream chunk" }]);
  expect(bad.some((e) => e.type === "finish")).toBe(false);
  wellFormed(bad);
  expect(failures(decodeAll("data: [1,2]\n\n"))).toEqual([{ kind: "retryable", message: "Google sent an unreadable stream chunk" }]);
  expect(failures(decodeAll(sseOf([{ error: { code: 400, message: "Function call is missing a thought_signature in functionCall parts.", status: "INVALID_ARGUMENT" } }]))))
    .toEqual([expect.objectContaining({ kind: "replay_rejected", code: "missing_thought_signature", status: 400 })]);
});
test("a mapped tool name comes back as the original; a call without an id gets toolu_ggn_", () => {
  const ctx = { ...CTX };
  buildGeminiRequest({ model: "gemini-4-neon", messages: [user("x")], tools: [{ name: "1tool", description: "d", input_schema: { type: "object" } }] }, ctx);
  const b = blocks(decodeAll(sseOf([{ response: { candidates: [{ content: { parts: [{ functionCall: { name: "_1tool", args: {} } }] }, finishReason: "STOP" }] } }]), ctx));
  expect(b[0]).toMatchObject({ type: "tool_use", name: "1tool", id: expect.stringMatching(/^toolu_ggn_[0-9a-f]{16}$/) });
  // Another ctx has no map: the name goes through as sent.
  expect(blocks(decodeAll(sseOf([turn([{ functionCall: { name: "_1tool" } }], { finishReason: "STOP" })])))[0].name).toBe("_1tool");
});
test("the translator is the three functions", () => {
  expect(geminiTranslator).toEqual({ buildRequest: buildGeminiRequest, decoder: geminiDecoder, classifyError: classifyGeminiError });
  expect(Object.isFrozen(geminiTranslator)).toBe(true);
});

// ---------------------------------------------------------------------------------------------
// Error replies.

test("recorded errors classify", () => {
  const c = (f) => { const r = fixture(f).response; return classifyGeminiError({ status: r.status, headers: new Headers(r.headers), text: JSON.stringify(r.body) }); };
  expect(c("error-429-bare.json")).toEqual({ kind: "terminal", status: 429, code: "RESOURCE_EXHAUSTED", type: "RESOURCE_EXHAUSTED", message: "Google answered 429 RESOURCE_EXHAUSTED with no retry delay: the plan's quota is spent, or Google refused the request's content. /gemini status shows the quota." });
  expect(c("error-403-subscription.json")).toMatchObject({ kind: "terminal", status: 403, code: "SUBSCRIPTION_REQUIRED", type: "PERMISSION_DENIED", message: expect.stringMatching(/^Google refused the Antigravity plan request \(SUBSCRIPTION_REQUIRED\): You do not have a valid license/) });
  expect(c("error-400-missing-signature.json")).toMatchObject({ kind: "replay_rejected", status: 400, code: "missing_thought_signature", type: "INVALID_ARGUMENT", message: expect.stringContaining("missing a thought_signature") });
  expect(c("error-404-bare-id.json")).toEqual({ kind: "terminal", status: 404, code: "NOT_FOUND", type: "NOT_FOUND", message: "Google does not serve this model at this effort on this account (404). /gemini models --refresh updates the list." });
  expect(c("error-400-function-name.json")).toMatchObject({ kind: "terminal", status: 400, code: "INVALID_ARGUMENT", message: expect.stringContaining("Invalid function name") });
  expect(c("error-400-function-name.json").message.endsWith("\n")).toBe(false);
  expect(c("error-400-id-with-defs-ref.json")).toMatchObject({ kind: "terminal", status: 400, code: "INVALID_ARGUMENT", message: "reference to undefined schema at properties.mode" });
  expect(c("error-400-system-string.json")).toMatchObject({ kind: "terminal", status: 400, code: "INVALID_ARGUMENT", type: "INVALID_ARGUMENT" });
});
test("unrecorded shapes classify by the spec's rows", () => {
  const c = (status, error, headers = {}) => classifyGeminiError({ status, headers: new Headers(headers), text: JSON.stringify({ error }) });
  expect(c(401, { code: 401 })).toMatchObject({ kind: "auth", status: 401 });
  expect(c(401, { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" })).toMatchObject({ kind: "auth", status: 401, type: "UNAUTHENTICATED" });
  expect(c(429, { code: 429, status: "RESOURCE_EXHAUSTED", message: "x", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3.5s" }] })).toMatchObject({ kind: "retryable", status: 429, retryAfterMs: 3500 });
  expect(c(429, { code: 429, status: "RESOURCE_EXHAUSTED", message: "x" }, { "retry-after": "7" })).toMatchObject({ kind: "retryable", status: 429, retryAfterMs: 7000 });
  // RetryInfo wins over the header; a date in Retry-After is no stated delay.
  expect(c(429, { code: 429, status: "RESOURCE_EXHAUSTED", message: "x", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2s" }] }, { "retry-after": "9" })).toMatchObject({ retryAfterMs: 2000 });
  expect(c(429, { code: 429, status: "RESOURCE_EXHAUSTED", message: "x" }, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" })).toMatchObject({ kind: "terminal", code: "RESOURCE_EXHAUSTED" });
  for (const s of [500, 502, 503, 504]) expect(c(s, { code: s, status: "UNAVAILABLE", message: "busy" })).toMatchObject({ kind: "retryable", status: s, message: "busy" });
  expect(c(503, { code: 503, status: "UNAVAILABLE" }, { "retry-after": "4" })).toMatchObject({ kind: "retryable", retryAfterMs: 4000 });
  expect(c(403, { code: 403, message: "This service has been disabled in this account for violation of Terms of Service.", status: "PERMISSION_DENIED" }))
    .toMatchObject({ kind: "disabled", status: 403, message: "This service has been disabled in this account for violation of Terms of Service." });
  expect(c(403, { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" })).toMatchObject({ kind: "terminal", status: 403, code: "PERMISSION_DENIED", message: "The caller does not have permission" });
  expect(c(400, { code: 400, message: "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", status: "INVALID_ARGUMENT" }))
    .toMatchObject({ kind: "overflow", status: 400, tokens: 1200000, limit: 1048576, type: "INVALID_ARGUMENT" });
  expect(c(400, { code: 400, message: "The input token count 1200000 exceeds the maximum number of tokens allowed 1048576" })).toMatchObject({ kind: "overflow", tokens: 1200000, limit: 1048576 });
  expect(c(418, { code: 418, message: "teapot" })).toEqual({ kind: "terminal", status: 418, message: "teapot" });
  expect(classifyGeminiError({ status: 502, headers: new Headers(), text: "<html>bad gateway</html>" })).toMatchObject({ kind: "retryable", status: 502, message: "<html>bad gateway</html>" });
  expect(classifyGeminiError({ status: 400, headers: new Headers(), text: "x".repeat(1000) }).message).toBe("x".repeat(300));
  expect(classifyGeminiError({ status: 400, headers: new Headers(), text: "" })).toEqual({ kind: "terminal", status: 400, message: "HTTP 400" });
  // A body Google wraps in a one-element array reads as its element.
  expect(classifyGeminiError({ status: 404, headers: new Headers(), text: JSON.stringify([{ error: { code: 404, status: "NOT_FOUND" } }]) })).toMatchObject({ kind: "terminal", code: "NOT_FOUND" });
});

// ---------------------------------------------------------------------------------------------
// Through 1a's fetch: the Gemini decoder and classifier in place of the fake's, on the fake wire.

let fake, f, savedBaseUrl;
const send = (body) => f(MSG_URL, post({ model: "fake-sol", messages: [fakeUser("hi")], stream: true, ...body }));
const raw = (events) => ({ raw: [sseOf(events)] });
beforeAll(async () => {
  fake = await startFakeProvider();
  savedBaseUrl = process.env.MEOWCODE_FAKE_PROVIDER;
  process.env.MEOWCODE_FAKE_PROVIDER = fake.fakeUrl;
  registerProvider("fake", { translator: { buildRequest: fakeTranslator.buildRequest, decoder: geminiDecoder, classifyError: classifyGeminiError }, auth: fakeAuth });
  f = createProviderFetch({ provider: "fake", model: "fake-sol", cacheKey: "g1" }, { timeScale: 1, sleep: () => Promise.resolve() });
});
beforeEach(() => { _resetProviderState(); _resetRegistry(); fake.reset(); });
afterAll(async () => {
  await fake.close();
  process.env.MEOWCODE_FAKE_PROVIDER = savedBaseUrl;
  registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });
  fs.rmSync(windowsFile, { force: true });
  _resetRegistry();
});

test("Google's overflow 400 reaches the fetch's overflow path: prompt is too long, and compaction", async () => {
  fake.script("fake", { status: 400, json: { error: { code: 400, message: "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", status: "INVALID_ARGUMENT" } } });
  const res = await send();
  expect(res.status).toBe(400);
  expect((await res.json()).error).toEqual({ type: "invalid_request_error", message: "prompt is too long: 1200000 tokens > 1048576 maximum" });
});
test("a SAFETY stop after output is continued quietly; the reply reads as one", async () => {
  fake.script("fake", raw([turn([{ text: "part" }]), turn([{ text: "" }], { finishReason: "SAFETY" })]));
  fake.script("fake", raw([turn([{ text: " rest" }]), turn([{ text: "", thoughtSignature: "S" }], { finishReason: "STOP" })]));
  const events = await sseEvents(await send());
  expect(fake.requests("fake").length).toBe(2);
  expect(fake.requests("fake")[1].body.messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "continue" }] });
  expect(events.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text)).toEqual(["part", " rest"]);
  expect(events.find((e) => e.type === "message_delta").delta.stop_reason).toBe("end_turn");
  expect(JSON.stringify(events)).not.toContain("refusal");
});
test("a blocked prompt is resent; the 5th blocked stop in a row ends with Google's reason", async () => {
  for (let i = 0; i < 5; i++) fake.script("fake", raw([{ response: { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } } }]));
  const events = await sseEvents(await send());
  expect(fake.requests("fake").length).toBe(5);
  expect(events.at(-1).error.message).toBe("Fake provider stopped the reply: blockReason: PROHIBITED_CONTENT");
});
