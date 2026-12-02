// The fake provider's translator and auth (tests only). It speaks a small wire of its own that
// test/support/fake-provider.js serves, so every rule of the provider fetch can be exercised
// with no network and no sign-in. Enabled by MEOWCODE_FAKE_PROVIDER=<base url>. ASCII only.
//
// Outbound: POST <base>/v1/turn with exactly fakeHeaders(ctx.cacheKey) and a JSON body that
// always has the same eleven keys (null where the request has none).
// Reply 200: SSE `data: <record>\n\n`, records {t:"start", block}, {t:"delta", delta},
// {t:"stop"}, {t:"finish", stop, reason?, usage?}, {t:"fail", kind, message, ...}; indices
// count the start records. Reply non-2xx: JSON { error: { kind, message, code?, ... } }.

export const FAKE_HEADERS = Object.freeze({
  "content-type": "application/json",
  accept: "text/event-stream",
  authorization: "Bearer fake-token",
  "user-agent": "meowcode-fake/1",
});

// session-id models OpenAI's cache rule (one stable id per conversation); "none" marks a
// request that had no id.
export const fakeHeaders = (cacheKey) => ({ ...FAKE_HEADERS, "session-id": cacheKey ?? "none" });

export function fakeBaseUrl() {
  const url = process.env.MEOWCODE_FAKE_PROVIDER;
  return url ? url.replace(/\/+$/, "") : null;
}

const count = (n) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
const fullUsage = (usage) => ({
  input_tokens: count(usage?.input_tokens),
  output_tokens: count(usage?.output_tokens),
  cache_read_input_tokens: count(usage?.cache_read_input_tokens),
  cache_creation_input_tokens: count(usage?.cache_creation_input_tokens),
});

// The wire's error fields as a ProviderFailure; fields the wire leaves out stay out.
function failureOf(error, status) {
  const failure = { kind: error.kind === "replay" ? "replay_rejected" : error.kind, message: String(error.message ?? "") };
  if (error.code !== undefined) failure.code = error.code;
  if (status !== undefined) failure.status = status;
  if (error.retry_after_ms !== undefined) failure.retryAfterMs = error.retry_after_ms;
  if (error.tokens !== undefined) failure.tokens = error.tokens;
  if (error.limit !== undefined) failure.limit = error.limit;
  return failure;
}

function eventsOf(record, state) {
  switch (record?.t) {
    case "start":
      state.index += 1;
      return [{ type: "content_block_start", index: state.index, content_block: record.block }];
    case "delta":
      return state.index < 0 ? [] : [{ type: "content_block_delta", index: state.index, delta: record.delta }];
    case "stop":
      return state.index < 0 ? [] : [{ type: "content_block_stop", index: state.index }];
    case "finish": {
      const stop = record.stop ?? { kind: "end_turn" };
      return [{ type: "finish", stop: record.reason === undefined ? stop : { ...stop, reason: record.reason }, usage: fullUsage(record.usage) }];
    }
    case "fail":
      return typeof record.kind === "string" ? [{ type: "failure", failure: failureOf(record) }] : [];
    default:
      return [];
  }
}

// One SSE event's data lines as a record, or null when it has none or is not JSON.
function recordOf(chunk) {
  const data = chunk.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
  if (!data.length) return null;
  try {
    return JSON.parse(data.join("\n"));
  } catch {
    return null;
  }
}

export const fakeTranslator = {
  buildRequest(request, ctx) {
    const base = fakeBaseUrl();
    if (!base) throw new Error("meow-fake-wire: MEOWCODE_FAKE_PROVIDER is not set");
    const body = {
      model: ctx.model,
      effort: ctx.effort,
      shape: ctx.shape,
      followUp: ctx.followUp,
      replay: ctx.replay,
      system: request.system ?? null,
      messages: request.messages ?? null,
      tools: request.tools ?? null,
      tool_choice: request.tool_choice ?? null,
      stop_sequences: request.stop_sequences ?? null,
      inbound: ctx.report,
    };
    return { url: `${base}/v1/turn`, headers: fakeHeaders(ctx.cacheKey), body: JSON.stringify(body) };
  },

  decoder() {
    let buffer = "";
    const state = { index: -1 };
    const take = (chunk) => eventsOf(recordOf(chunk), state);
    return {
      push(text) {
        buffer += text;
        const chunks = buffer.split(/\r?\n\r?\n/);
        buffer = chunks.pop();
        return chunks.flatMap(take);
      },
      end() {
        const rest = buffer;
        buffer = "";
        return rest.trim() ? take(rest) : [];
      },
    };
  },

  classifyError({ status, text }) {
    let error = null;
    try {
      error = JSON.parse(text)?.error;
    } catch {}
    if (error && typeof error === "object" && typeof error.kind === "string") return failureOf(error, status);
    const kind = status === 401 ? "auth" : status === 429 || status >= 500 ? "retryable" : "terminal";
    return { kind, message: String(text ?? "").trim().slice(0, 500) || `HTTP ${status}`, status };
  },
};

// No sign-in: the token exists exactly while the fake is enabled, so a fetch without it answers
// the fake's signed-out line ("Fake models need MEOWCODE_FAKE_PROVIDER").
export const fakeAuth = {
  token: async () => (fakeBaseUrl() ? "fake-token" : null),
  signedIn: () => !!fakeBaseUrl(),
  refresh: async () => true,
};
