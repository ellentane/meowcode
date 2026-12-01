// The OpenAI live test's recordings, scrubbed and committed under test/fixtures/providers/openai
// (test/providers-fixtures.test.js keeps them free of account data). Each file holds `row`,
// `case`, the `request` as sent ({ method, url, body }) and the `response`: `status`, `headers`
// (only `content-type`, and only when OpenAI sent one) and either `stream` (the SSE text as it
// arrived) or `body` (an error reply's text). SIWC streams carry no Content-Type, so a reader
// treats `stream` as SSE because a stream was requested, never because of the header.
import fs from "node:fs";

export const FIXTURES = Object.freeze([
  "1-first-inference",
  "14-replay-no-item-id-tools",
  "15-parallel-true",
  "16-long-name-ref-anyof-format",
  "18-input-file-pdf",
  "18-input-image",
  "22-context-overflow",
  "22-invalid-token",
  "22-system-role-item",
  "23-gpt-6.2-sol-max",
  "23-gpt-6.2-sol-none",
  "37-claude-id",
]);

const DIR = new URL("../fixtures/providers/openai/", import.meta.url);

// A fresh copy on every call, so a test that changes what it loaded changes nothing else.
export function loadFixture(name) {
  if (!FIXTURES.includes(name)) throw new Error(`openai-stream: no fixture named ${name}`);
  const { request, response } = JSON.parse(fs.readFileSync(new URL(`${name}.json`, DIR), "utf8"));
  return { request, response };
}

// SIWC-framed SSE builders: each returns the text of one or more events, framed as the recordings
// are (`event: <type>\ndata: <json>\n\n`, no `\r`), with only the fields the decoder reads plus a
// few it must ignore. `oaStream` puts `response.created` first, as every recording has it.
export const oaEvent = (type, fields = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

const usageOf = ({ input = 100, cached = 0, cacheWrite = 0, output = 5 } = {}) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: cached, cache_write_tokens: cacheWrite, cache_write_tokens_details: { ttl_30m_tokens: cacheWrite, ttl_12h_tokens: 0 } },
  output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + output,
});

export const oaCreated = () => oaEvent("response.created", { safety_buffering: false, response: { id: "resp_test0001", object: "response", status: "in_progress", output: [] } });

export function oaText(text, { outputIndex = 0 } = {}) {
  const id = `msg_test${outputIndex}`, at = { item_id: id, output_index: outputIndex, content_index: 0 };
  const part = (t) => ({ type: "output_text", text: t, annotations: [], logprobs: [] });
  const item = (status, content) => ({ type: "message", id, role: "assistant", status, content, phase: "final_answer" });
  return oaEvent("response.output_item.added", { output_index: outputIndex, item: item("in_progress", []) })
    + oaEvent("response.content_part.added", { ...at, part: part("") })
    + oaEvent("response.output_text.delta", { ...at, delta: text, logprobs: [], safety_buffering: false, obfuscation: "x" })
    + oaEvent("response.output_text.done", { ...at, text, logprobs: [] })
    + oaEvent("response.content_part.done", { ...at, part: part(text) })
    + oaEvent("response.output_item.done", { output_index: outputIndex, item: item("completed", [part(text)]) });
}

export function oaReasoning({ id, summaries = [], encrypted = null, outputIndex = 0 }) {
  const cipher = encrypted === null ? {} : { encrypted_content: encrypted };
  let out = oaEvent("response.output_item.added", { output_index: outputIndex, item: { type: "reasoning", id, summary: [], content: [], ...cipher } });
  summaries.forEach((text, i) => {
    const at = { item_id: id, output_index: outputIndex, summary_index: i };
    out += oaEvent("response.reasoning_summary_part.added", { ...at, part: { type: "summary_text", text: "" } })
      + oaEvent("response.reasoning_summary_text.delta", { ...at, delta: text, obfuscation: "x" })
      + oaEvent("response.reasoning_summary_text.done", { ...at, text })
      + oaEvent("response.reasoning_summary_part.done", { ...at, part: { type: "summary_text", text } });
  });
  const summary = summaries.map((text) => ({ type: "summary_text", text }));
  return out + oaEvent("response.output_item.done", { output_index: outputIndex, item: { type: "reasoning", id, summary, content: [], ...cipher } });
}

export function oaCall({ callId, name, args, outputIndex = 0 }) {
  const id = `fc_test${outputIndex}`, text = typeof args === "string" ? args : JSON.stringify(args ?? {});
  const item = (status, argumentsText) => ({ type: "function_call", id, call_id: callId, namespace: "meowcode", name, arguments: argumentsText, status });
  return oaEvent("response.output_item.added", { output_index: outputIndex, item: item("in_progress", "") })
    + oaEvent("response.function_call_arguments.delta", { item_id: id, output_index: outputIndex, delta: text, obfuscation: "x" })
    + oaEvent("response.function_call_arguments.done", { item_id: id, output_index: outputIndex, arguments: text })
    + oaEvent("response.output_item.done", { output_index: outputIndex, item: item("completed", text) });
}

export const oaCompleted = (usage = {}) =>
  oaEvent("response.completed", { safety_buffering: false, response: { id: "resp_test0001", object: "response", status: "completed", usage: usageOf(usage) } });

export const oaIncomplete = (reason, usage = {}) =>
  oaEvent("response.incomplete", { response: { id: "resp_test0001", object: "response", status: "incomplete", incomplete_details: { reason }, usage: usageOf(usage) } });

// As SIWC sent it in the recording (22-context-overflow): an `error` event, then `response.failed`
// carrying the same error.
export function oaFailed(code, message) {
  const error = { message, type: "invalid_request_error", param: null, code };
  return oaEvent("error", { error })
    + oaEvent("response.failed", { response: { id: "resp_test0001", object: "response", status: "failed", error, incomplete_details: null, usage: null, output: [] } });
}

export const oaStream = (...parts) => oaCreated() + parts.join("");
