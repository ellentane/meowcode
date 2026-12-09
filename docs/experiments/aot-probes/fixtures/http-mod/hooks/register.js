/** @type {import('claude-code').Register} */
const seen = [];
const sse = (model, text) => [
  ["message_start", { type: "message_start", message: { id: "msg_probe", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
  ["message_stop", { type: "message_stop" }],
].map(([ev, d]) => `event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`).join("");
export const register = (on) => {
  on("http.fetch", async ($, e, next) => {
   try {
    let origin;
    try { origin = next.origin && next.origin.plugin; } catch (err) { origin = "ERR " + err.message; }
    if (origin !== "engine") { $.ui.status("http-mod: non-engine origin " + origin + " " + e.url); return next(e); }
    let body = {};
    try { body = JSON.parse(e.init?.body ?? e.body ?? "{}"); } catch {}
    const keys = Object.keys(e);
    seen.push({ url: e.url, keys, model: body.model, stream: body.stream, nmsg: (body.messages || []).length, auth: (e.init?.headers || e.headers || {})["authorization"] ?? (e.init?.headers || e.headers || {})["x-api-key"] });
    const text = "HTTP-HOOK-ANSWER " + JSON.stringify(seen);
    $.ui.status("http-mod: answering " + JSON.stringify(seen[seen.length - 1]));
    return { value: { status: 200, ok: true, headers: { "content-type": "text/event-stream" }, text: sse(body.model || "x", text) } };
   } catch (err) { $.ui.status("http-mod: hook error " + (err && err.stack || err)); throw err; }
  });
};
