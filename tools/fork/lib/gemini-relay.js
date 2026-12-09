// A capped, logging relay between a binary and Google's Code Assist (spec section 16): the smoke
// check (tools/fork/stages/smoke.js) points the built `meowcode` and `agy acp` at it, so the usage
// both report can be compared and the section's own cost has a ceiling.
//
// It forwards every request unchanged (the method, the path, the body and the headers as they came,
// minus host, content-length and the hop-by-hop ones) to `upstream`, and streams the reply back
// decoded. For each `streamGenerateContent` request whose body `requestType` is absent or "agent"
// it records the current label, the body's `model` and the last usageMetadata's promptTokenCount
// and cachedContentTokenCount (a missing one is 0). Side calls (agy's checkpoint requests, on
// another model) are forwarded and counted towards the caps but not recorded.
//
// The caps cover every forwarded generation request, side calls included: `requests` is how many,
// `promptTokens` is the UNCACHED part of their prompts (promptTokenCount - cachedContentTokenCount),
// because that is what the plan pays for (a cached read costs little). Once either is reached the
// relay answers every further request itself with 429 SMOKE_CAP and forwards nothing. `reached` is
// set as soon as a reply is counted that brings either total to its cap, so a caller can stop before
// it sends one more request; `capped` is set when a request was in fact refused.
//
// It keeps nothing but those numbers, and it logs only a non-2xx status and Google's own
// `error.message`: no header, no body, no token, no project.
import http from "node:http";
import zlib from "node:zlib";
import { GEMINI_HOST } from "../../../customize/added/src/meow-gemini-api.js";

export const GEMINI_SMOKE_CAPS = Object.freeze({ requests: 30, promptTokens: 400000 });

// What upstream's compaction request starts its prompt with (the one line every variant shares);
// the same mark smoke.js reads for OpenAI.
const COMPACT_MARK = "CRITICAL: Respond with TEXT ONLY";

const HOP = new Set(["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);
const hop = (name) => HOP.has(name) || name.startsWith("proxy-");
const dropRequest = (name) => name === "host" || name === "content-length" || hop(name);
const dropReply = (name) => name === "content-encoding" || name === "content-length" || hop(name);

const jsonOr = (text) => { try { return JSON.parse(text); } catch { return null; } };
const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

// A request body as text, the way it was sent (the relay forwards the bytes untouched; this is only
// for reading it).
function decodeBody(buf, encoding) {
  try {
    if (encoding === "gzip") return zlib.gunzipSync(buf).toString("utf8");
    if (encoding === "br") return zlib.brotliDecompressSync(buf).toString("utf8");
    if (encoding === "deflate") return zlib.inflateSync(buf).toString("utf8");
  } catch {}
  return buf.toString("utf8");
}

// The `data:` events of an SSE reply, parsed; each is the chunk itself or `{ response: chunk }`.
function chunksOf(text) {
  const out = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    const j = jsonOr(data);
    if (j && typeof j === "object") out.push(j.response && typeof j.response === "object" ? j.response : j);
  }
  return out;
}

// The last usageMetadata of a reply: { prompt, cached }, both 0 when there is none.
export function usageOf(text) {
  const u = chunksOf(text).findLast((c) => c?.usageMetadata)?.usageMetadata;
  return { prompt: count(u?.promptTokenCount), cached: count(u?.cachedContentTokenCount) };
}

// The visible reply text (thought parts left out).
function replyText(text) {
  return chunksOf(text).flatMap((c) => (c.candidates ?? []).flatMap((cand) => cand?.content?.parts ?? []))
    .filter((p) => typeof p?.text === "string" && !p.thought).map((p) => p.text).join("");
}

// Google's own message of a failed reply (an object, or an array of one), and nothing else of it.
function errorMessage(text) {
  const j = jsonOr(text);
  const m = (Array.isArray(j) ? j[0] : j)?.error?.message;
  return typeof m === "string" ? m.slice(0, 300) : "";
}

const isGenerate = (url) => /^\/[^?]*:streamGenerateContent(\?|$)/.test(url ?? "");

// startGeminiRelay({ upstream, port, caps }) -> { url, label(name), records, compactions, reached, capped, close() }.
// `records` is { label, model, prompt, cached, status }[] in request order. `compactions` is one
// { label, summarizes: true, summaryTagged } per summarization request seen (smoke.js's
// compactionLine reads it): summaryTagged is whether the reply held a closed <summary> block, or
// null until it was answered.
export async function startGeminiRelay({ upstream = GEMINI_HOST, port = 0, caps = GEMINI_SMOKE_CAPS } = {}) {
  const records = [];
  const compactions = [];
  const base = upstream.replace(/\/+$/, "");
  let current = "";
  let capped = false;
  let reached = false;
  let forwarded = 0;
  let uncached = 0;

  const refuse = (res, status, error) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error }));
  };

  async function handle(req, res) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (forwarded >= caps.requests || uncached >= caps.promptTokens) {
      capped = true;
      reached = true;
      return refuse(res, 429, { code: 429, status: "SMOKE_CAP", message: "the smoke check's cap was reached" });
    }
    const generate = req.method === "POST" && isGenerate(req.url);
    let record = null, compaction = null;
    if (generate) {
      forwarded++;
      const text = decodeBody(body, req.headers["content-encoding"]);
      const parsed = jsonOr(text);
      if (parsed?.requestType === undefined || parsed.requestType === "agent") {
        record = { label: current, model: typeof parsed?.model === "string" ? parsed.model : null, prompt: 0, cached: 0, status: 0 };
        records.push(record);
        if (text.includes(COMPACT_MARK)) { compaction = { label: current, summarizes: true, summaryTagged: null }; compactions.push(compaction); }
      }
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!dropRequest(k)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });
    let up;
    try {
      up = await fetch(`${base}${req.url}`, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" || !body.length ? undefined : body, signal: abort.signal });
    } catch (e) {
      if (record) record.status = 502;
      console.error(`relay: Google could not be reached: ${String(e?.message ?? e).slice(0, 200)}`);
      return refuse(res, 502, { code: 502, status: "SMOKE_UPSTREAM", message: "Google could not be reached" });
    }
    if (record) record.status = up.status;
    const out = {};
    up.headers.forEach((v, k) => { if (!dropReply(k)) out[k] = v; });
    res.writeHead(up.status, out);
    const decoder = new TextDecoder();
    let text = "";
    try {
      const reader = up.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        res.write(value);
      }
    } catch {
      res.destroy();
      return;
    }
    if (up.status < 200 || up.status >= 300) {
      const message = errorMessage(text);
      console.error(`relay: Google answered ${up.status}${message ? `: ${message}` : ""}`);
    } else if (generate) {
      const usage = usageOf(text);
      uncached += Math.max(0, usage.prompt - usage.cached);
      if (record) Object.assign(record, usage);
      if (compaction) compaction.summaryTagged = /<summary>[\s\S]*<\/summary>/.test(replyText(text));
    }
    // counted before the reply ends, so a caller that has read the whole reply sees the flag
    if (forwarded >= caps.requests || uncached >= caps.promptTokens) reached = true;
    res.end();
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) refuse(res, 500, { code: 500, status: "SMOKE_RELAY", message: "the relay failed" }); else res.destroy(); });
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(port, "127.0.0.1", ok); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    label(name) { current = String(name); },
    records,
    compactions,
    get reached() { return reached; },
    get capped() { return capped; },
    close() { server.close(); server.closeAllConnections?.(); },
  };
}
