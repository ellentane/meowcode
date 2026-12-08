// A local fake provider for the provider tests: one HTTP server at 127.0.0.1 with three faces.
//   /fake/...       the fake provider's wire (meow-fake-wire.js): POST /fake/v1/turn
//   /anthropic/...  a stand-in for Anthropic's API, for upstream's Claude calls in binary tests
//   /google/...     a stand-in for Code Assist: POST /google/v1internal:<method>. Generation
//                   (streamGenerateContent) takes the scripted replies, else geminiReply's "ok"
//                   turn; loadCodeAssist, fetchAvailableModels and retrieveUserQuotaSummary
//                   answer the recorded fixture bodies (test/fixtures/providers/gemini).
// Replies are scripted per face and taken in order: a request takes the first queued reply whose
// filters it satisfies (`match`: a substring of the last user message's text; `model`: a
// substring of body.model); a reply without filters fits any request. The google face is FIFO
// only: `match` reads body.messages, which a Code Assist body (request.contents) does not have,
// so script() refuses a `match` there. Every request is recorded as { path, headers
// (lowercased), body, closed }, where closed means the client went away before the reply ended.
//
// Reply shapes:
//   { events: [record | { sleep: ms } | { drop: true }] }   fake wire SSE, 200, no Content-Type
//   { status, json, headers? }                                a JSON reply with that status
//   { raw: string[], headers? }                               chunks written verbatim, 200
//   claudeReply({ thinking?, text?, tool? })                  an Anthropic reply, SSE when the
//                                                             request streams, else a Message
//
// node:http rather than Bun.serve: Bun.serve holds the status line until the first body byte
// (so a reply that starts with { sleep } would delay the 200) and has no way to drop a socket
// without printing the error; node:http flushes headers at once and can destroy the socket.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fakeHeaders } from "../../customize/added/src/meow-fake-wire.js";

export const MSG_URL = "http://meowcode-provider.invalid/v1/messages?beta=true";

export const user = (text) => ({ role: "user", content: text });
export const post = (body, headers = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
export const usage = (input, output, cacheRead = 0) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0,
});

// Fake wire step builders.
export const text = (s) => [
  { t: "start", block: { type: "text", text: "" } },
  { t: "delta", delta: { type: "text_delta", text: s } },
  { t: "stop" },
];
export const open = (s) => text(s).slice(0, 2);
export const thinking = (s, signature) => [
  { t: "start", block: { type: "thinking", thinking: "", signature: "" } },
  { t: "delta", delta: { type: "thinking_delta", thinking: s } },
  { t: "delta", delta: { type: "signature_delta", signature } },
  { t: "stop" },
];
export const tool = (id, name, input) => [
  { t: "start", block: { type: "tool_use", id, name, input: {} } },
  { t: "delta", delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { t: "stop" },
];
export const finish = (stop, usage, reason) => ({
  t: "finish", stop, ...(usage === undefined ? {} : { usage }), ...(reason === undefined ? {} : { reason }),
});
export const fail = (kind, message, extra = {}) => ({ t: "fail", kind, message, ...extra });
export const claudeReply = ({ thinking, text, tool } = {}) => ({ claude: { thinking, text, tool } });

// Every SSE event of a Response, pings included.
export async function sseEvents(res) {
  const events = [];
  for (const chunk of (await res.text()).split(/\r?\n\r?\n/)) {
    const data = chunk.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
    if (data.length) events.push(JSON.parse(data.join("\n")));
  }
  return events;
}

// The header names a plain fetch of `headers` (default: fakeHeaders()) with a body arrives with:
// that list plus what the transport adds. Not recorded as a request.
export async function controlHeaderNames(fake, headers = fakeHeaders("control")) {
  const res = await fetch(`${fake.fakeUrl}/control`, { method: "POST", headers, body: "{}" });
  return (await res.json()).headers;
}

// A Code Assist generation reply as the live test recorded its envelope: one `data:` event per
// part, CRLF-framed, with the finish reason and usage on the last.
export function geminiReply(parts, { finish = "STOP", usage = { promptTokenCount: 100, candidatesTokenCount: 5 } } = {}) {
  const raw = parts.map((part, i) => {
    const last = i === parts.length - 1;
    const candidate = { content: { role: "model", parts: [part] }, ...(last ? { finishReason: finish } : {}) };
    const response = { candidates: [candidate], ...(last ? { usageMetadata: usage } : {}), modelVersion: "gemini-fake", responseId: "<RESPONSE_ID>" };
    return `data: ${JSON.stringify({ response, traceId: "<TRACE_ID>", metadata: {} })}\r\n\r\n`;
  });
  return { raw };
}

// The recorded bodies the google face answers its calls other than generation with.
const GEMINI_FIXTURES = path.join(import.meta.dir, "..", "fixtures", "providers", "gemini");
const geminiFixture = (name) => JSON.parse(fs.readFileSync(path.join(GEMINI_FIXTURES, name), "utf8"));
const GOOGLE_CALLS = {
  loadCodeAssist: () => geminiFixture("load-code-assist.json").response.body,
  fetchAvailableModels: () => geminiFixture("fetchAvailableModels.json"),
  retrieveUserQuotaSummary: () => geminiFixture("quota-summary.json").response.body,
};
const GENERATE = "streamGenerateContent";

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.findLast((m) => m?.role === "user");
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  return (Array.isArray(last.content) ? last.content : []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
}

const fits = (entry, body) =>
  (entry.match === undefined || lastUserText(body).includes(entry.match)) &&
  (entry.model === undefined || String(body?.model ?? "").includes(entry.model));

function parseBody(buffer, encoding) {
  try {
    const bytes = encoding === "gzip" ? zlib.gunzipSync(buffer) : buffer;
    const parsed = bytes.length ? JSON.parse(bytes.toString("utf8")) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let claudeIds = 0;
function claudeBlocks({ thinking, text, tool }) {
  const blocks = [];
  if (thinking !== undefined) blocks.push({ type: "thinking", thinking, signature: "fake-claude-signature" });
  if (text !== undefined) blocks.push({ type: "text", text });
  if (tool) blocks.push({ type: "tool_use", id: tool.id, name: tool.name, input: tool.input ?? {} });
  return blocks;
}

function claudeSse(blocks, message) {
  const events = [{ type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 1 } } }];
  blocks.forEach((block, index) => {
    if (block.type === "thinking") {
      events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
    } else if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: message.usage.output_tokens } });
  events.push({ type: "message_stop" });
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export async function startFakeProvider() {
  const queues = { fake: [], anthropic: [], google: [] };
  const logs = { fake: [], anthropic: [], google: [] };
  const sockets = new Set();

  const sendJson = (res, status, json, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(json));
  };
  const notFound = (res, path) => sendJson(res, 404, { type: "error", error: { type: "not_found_error", message: `fake provider: no ${path}` } });

  // Write steps as they come: a string verbatim, { sleep } waits, { drop } destroys the socket,
  // any other step is one fake wire record.
  async function stream(req, res, record, steps, headers) {
    res.writeHead(200, headers);
    res.flushHeaders();
    let timer = null;
    let wake = null;
    let gone = false;
    let dropped = false;
    let flushed = Promise.resolve();
    res.on("close", () => {
      if (res.writableEnded || dropped) return;
      gone = true;
      record.closed = true;
      clearTimeout(timer);
      wake?.();
    });
    for (const step of steps) {
      if (gone) return;
      if (step && typeof step === "object" && step.sleep !== undefined) {
        await new Promise((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, step.sleep);
        });
      } else if (step && typeof step === "object" && step.drop) {
        // Let what was written reach the client first; a destroy discards unflushed writes.
        dropped = true;
        await flushed;
        await new Promise((resolve) => setTimeout(resolve, 20));
        req.socket.destroy();
        return;
      } else {
        flushed = new Promise((resolve) => res.write(typeof step === "string" ? step : `data: ${JSON.stringify(step)}\n\n`, () => resolve()));
      }
    }
    if (!gone) res.end();
  }

  function reply(req, res, face, record, scripted) {
    const body = record.body;
    if (scripted.events) return stream(req, res, record, scripted.events, scripted.headers ?? {});
    if (scripted.raw) {
      const headers = scripted.headers ?? (face === "anthropic" || face === "google" ? { "content-type": "text/event-stream" } : {});
      return stream(req, res, record, scripted.raw, headers);
    }
    if (scripted.claude) {
      claudeIds += 1;
      const blocks = claudeBlocks(scripted.claude);
      const message = {
        id: `msg_fake${claudeIds}`, type: "message", role: "assistant", model: body.model ?? "claude-fake", content: blocks,
        stop_reason: blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      };
      const headers = { "request-id": `req_fake${claudeIds}` };
      if (!body.stream) return sendJson(res, 200, message, headers);
      return stream(req, res, record, claudeSse(blocks, message), { "content-type": "text/event-stream", ...headers });
    }
    return sendJson(res, scripted.status ?? 200, scripted.json ?? {}, scripted.headers);
  }

  function take(face, body) {
    const at = queues[face].findIndex((entry) => fits(entry, body));
    return at < 0 ? null : queues[face].splice(at, 1)[0].reply;
  }

  function handle(req, res, buffer) {
    const path = new URL(req.url, "http://fake.invalid").pathname;
    const face = ["fake", "anthropic", "google"].find((name) => path.startsWith(`/${name}/`)) ?? null;
    if (!face) return notFound(res, path);
    const sub = path.slice(face.length + 1);
    if (face === "fake" && sub === "/control") return sendJson(res, 200, { headers: Object.keys(req.headers).sort() });
    const record = { path, headers: { ...req.headers }, body: parseBody(buffer, req.headers["content-encoding"]), closed: false };
    logs[face].push(record);
    if (req.method !== "POST") return notFound(res, path);
    if (face === "fake") {
      if (sub !== "/v1/turn") return notFound(res, path);
      return reply(req, res, face, record, take(face, record.body) ?? { events: [...text("ok"), finish({ kind: "end_turn" })] });
    }
    if (face === "google") {
      const method = sub.startsWith("/v1internal:") ? sub.slice("/v1internal:".length) : null;
      if (method === GENERATE) return reply(req, res, face, record, take(face, record.body) ?? geminiReply([{ text: "ok" }, { text: "", thoughtSignature: "SIG-OK" }]));
      if (method && Object.hasOwn(GOOGLE_CALLS, method)) return sendJson(res, 200, GOOGLE_CALLS[method]());
      return notFound(res, path);
    }
    if (sub === "/v1/messages/count_tokens") return sendJson(res, 200, { input_tokens: 1 });
    if (sub !== "/v1/messages") return notFound(res, path);
    return reply(req, res, face, record, take(face, record.body) ?? claudeReply({ text: "ok" }));
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      Promise.resolve()
        .then(() => handle(req, res, Buffer.concat(chunks)))
        .catch((err) => {
          if (!res.headersSent) sendJson(res, 500, { error: { kind: "terminal", message: `fake provider: ${err.message}` } });
          else req.socket.destroy();
        });
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    fakeUrl: `${url}/fake`,
    anthropicUrl: `${url}/anthropic`,
    googleUrl: `${url}/google`,
    script(face, scripted, { match, model } = {}) {
      if (face === "google" && match !== undefined) throw new Error("fake provider: the google face is FIFO only (a Code Assist body has no messages to match)");
      queues[face].push({ reply: scripted, match, model });
    },
    requests: (face) => logs[face],
    reset() {
      for (const face of Object.keys(queues)) {
        queues[face].length = 0;
        logs[face].length = 0;
      }
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
