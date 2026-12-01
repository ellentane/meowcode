// The fetch handed to the foreign SDK client. It reads only the inbound method, path, body and
// abort signal; applies the seam rules (meow-provider-seam.js); hands the allow-listed request
// to the provider's translator; calls the provider; and streams the translator's events back as
// Anthropic SSE, or folds them into one Message for a non-streaming request. It never forwards
// an inbound header and never connects to the inbound URL. ASCII only.
//
// Per-request state lives in the call's closure, so concurrent requests through one fetch keep
// their own ids, blocks and stream. Only sticky replay modes (by cacheKey) and disabled
// providers are module-level.
//
// Cache discipline: every request of one fetch instance hands the translator the same
// ctx.cacheKey, and nothing here adds bytes to the translated request.
import { providerInfo, registryEntry } from "./meow-models.js";
import {
  estimateTokens, foldEvents, jsonResponse, localAnswer, markedErrorBody, resolveEffort, sanitizeInbound, sse, streamErrorBody,
  syntheticIds,
} from "./meow-provider-seam.js";

export const PING_MS = 20000;
export const RETRY_DELAYS_MS = [2000, 4000, 8000];
export const MAX_STATED_DELAY_MS = 60000;
export const MAX_COUNTED_STOPS = 5;
export const MAX_FOLLOW_UPS = 20;

// provider -> { translator, auth }
const registrations = new Map();

export function registerProvider(provider, { translator, auth }) {
  registrations.set(provider, { translator, auth });
}

export function providerFor(provider) {
  return registrations.get(provider) ?? null;
}

// Process-wide failure state: cacheKey -> replay mode (sticky for the conversation), and
// provider -> the failure that disabled it for the rest of the process.
const replayModes = new Map();
const disabledProviders = new Map();

// Tests only.
export function _resetProviderState() {
  replayModes.clear();
  disabledProviders.clear();
}

const NO_REPLAY = Object.freeze({ dropReasoning: false, skipSignatures: false });
const zeroUsage = () => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
const STOP_REASONS = { end_turn: "end_turn", tool_use: "tool_use", max_tokens: "max_tokens" };
const ENDED_EARLY = "stream ended before the reply finished";
const COUNT_TOKENS_PATH = "/v1/messages/count_tokens";

const abortError = () => new DOMException("This operation was aborted", "AbortError");
const textOf = (err) => (err instanceof Error ? err.message : String(err));

// A throw from a translator, an auth or the reply writer. It is never a fetch rejection (the
// SDK would retry that as a dropped connection): it becomes a marked terminal error, a 422
// before the 200 and an error event after it. The message names what failed, never a stack.
class SeamFault extends Error {
  constructor(code, what, cause) {
    super(`${what}: ${textOf(cause)}`);
    this.code = code;
  }
}

function guard(code, what, run) {
  try {
    return run();
  } catch (err) {
    throw new SeamFault(code, what, err);
  }
}

function timeScaleOf(deps) {
  if (deps.timeScale !== undefined) return deps.timeScale;
  const scale = Number(process.env.MEOWCODE_PROVIDER_TIME_SCALE);
  return process.env.MEOWCODE_FAKE_PROVIDER && Number.isFinite(scale) && scale > 0 ? scale : 1;
}

// What the allow-list left out, named once per process per name (only where a log is given).
const loggedNames = new Set();
function logReport(log, provider, report) {
  if (!log) return;
  for (const [kind, names] of [["unknown", report.unknown], ["dropped", report.dropped]]) {
    for (const name of names) {
      const key = `${kind}:${name}`;
      if (loggedNames.has(key)) continue;
      loggedNames.add(key);
      try {
        log(`[meow-provider] ${provider}: ${kind} request name not sent: ${name}`);
      } catch {}
    }
  }
}

// The four things the fetch reads. The body may be a string, bytes or anything a Response
// can read; JSON that does not parse is no body.
async function readInbound(input, init) {
  const request = input instanceof Request ? input : null;
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : request?.url ?? String(input);
  const method = String(init?.method ?? request?.method ?? "GET").toUpperCase();
  const signal = init?.signal ?? request?.signal ?? null;
  const raw = init?.body !== undefined ? init.body : request?.body ?? null;
  const text = raw === null ? "" : typeof raw === "string" ? raw : await new Response(raw).text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {}
  return { url, method, signal, body };
}

// The provider request's own AbortController, linked to the inbound signal. onAbort is set
// once a streamed Response exists.
function linkAbort(signal) {
  const provider = new AbortController();
  const state = {
    signal: provider.signal,
    onAbort: null,
    get aborted() { return provider.signal.aborted; },
    abort() { provider.abort(); },
    detach() { signal?.removeEventListener("abort", listener); },
  };
  const listener = () => {
    provider.abort();
    state.onAbort?.();
  };
  signal?.addEventListener("abort", listener, { once: true });
  if (signal?.aborted) provider.abort();
  return state;
}

const DECODE = ["translator_error", "translator failed to decode the reply"];
const WRITE = ["seam_error", "reply could not be written"];

// Feed one provider response's events to onEvent until the body ends or onEvent returns true.
// A read error (an abort, a dropped connection) is thrown to the caller as it is; a throw from
// the decoder or onEvent cancels the provider body first and is thrown as a SeamFault.
async function readEvents(response, decoder, onEvent) {
  const take = (events) => events.some((event) => guard(...WRITE, () => onEvent(event)));
  if (!response.body) {
    take(guard(...DECODE, () => decoder.end()));
    return;
  }
  const reader = response.body.getReader();
  const utf8 = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    let stop;
    try {
      const events = guard(...DECODE, () =>
        done ? [...decoder.push(utf8.decode()), ...decoder.end()] : decoder.push(utf8.decode(value, { stream: true })));
      stop = take(events);
    } catch (err) {
      if (!done) reader.cancel().catch(() => {});
      throw err;
    }
    if (stop && !done) reader.cancel().catch(() => {});
    if (stop || done) return;
  }
}

// The Anthropic side of one reply: one message id, block indices rebased onto the reply's
// running index (a provider response's indices start at 0), and tool_use blocks held until
// their stop, then written whole. A block counts as emitted once it is written.
function createReply({ messageId, model, write }) {
  let next = 0;
  let blocks = new Map(); // provider index -> { index } once written, { held: events } while held
  let emitted = false;
  const usage = zeroUsage();
  return {
    get emitted() { return emitted; },
    start() {
      write({ type: "message_start", message: {
        id: messageId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: zeroUsage(),
      } });
    },
    // A provider response begins: its indices are its own.
    beginResponse() {
      blocks = new Map();
    },
    take(event) {
      const block = blocks.get(event.index);
      if (event.type === "content_block_start") {
        if (event.content_block?.type === "tool_use") {
          blocks.set(event.index, { held: [event] });
          return;
        }
        const index = next++;
        blocks.set(event.index, { index });
        emitted = true;
        write({ ...event, index });
      } else if (event.type === "content_block_delta" && block) {
        if (block.held) block.held.push(event);
        else write({ ...event, index: block.index });
      } else if (event.type === "content_block_stop" && block) {
        if (block.held) {
          const index = next++;
          for (const held of block.held) write({ ...held, index });
          emitted = true;
          write({ type: "content_block_stop", index });
        } else {
          write({ type: "content_block_stop", index: block.index });
        }
        blocks.delete(event.index);
      }
    },
    addUsage(more) {
      for (const key of Object.keys(usage)) usage[key] += Number.isFinite(more?.[key]) ? more[key] : 0;
    },
    finish(stopReason) {
      write({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { ...usage } });
      write({ type: "message_stop" });
    },
  };
}

// Read one provider response into the reply. The outcome is how it ended: a finish, a failure
// event, or the end of the body with neither.
async function readResponse(opened, reply) {
  reply.beginResponse();
  let outcome = { type: "ended" };
  await readEvents(opened.response, opened.decoder, (event) => {
    if (event.type === "finish") outcome = { type: "finish", stop: event.stop, usage: event.usage };
    else if (event.type === "failure") outcome = { type: "failure", failure: event.failure };
    else {
      reply.take(event);
      return false;
    }
    return true;
  });
  return outcome;
}

// The streamed Response: message_start goes out at once, a ping after every PING_MS of
// silence, and _chunkTimes.lastAt moves on every write, as upstream's byte watchdog does it.
function openStream({ requestId, pingMs, link }) {
  const encoder = new TextEncoder();
  const tracker = { lastAt: 0 };
  let controller = null;
  let pingTimer = null;
  let closed = false;
  const stop = () => {
    closed = true;
    clearTimeout(pingTimer);
    link.detach();
  };
  const body = new ReadableStream({
    start(c) {
      controller = c;
    },
    cancel() {
      stop();
      link.abort();
    },
  });
  const write = (event) => {
    if (closed) return;
    controller.enqueue(encoder.encode(sse(event)));
    tracker.lastAt = performance.now();
    clearTimeout(pingTimer);
    pingTimer = setTimeout(() => write({ type: "ping" }), pingMs);
  };
  const end = () => {
    if (closed) return;
    stop();
    controller.close();
  };
  link.onAbort = () => {
    if (closed) return;
    stop();
    controller.error(abortError());
  };
  const response = new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "request-id": requestId } });
  Object.defineProperty(response, "_chunkTimes", { value: tracker });
  return { response, write, end };
}

export function createProviderFetch(ctx, deps = {}) {
  const log = deps.log ?? null;
  const pingMs = PING_MS * timeScaleOf(deps);
  const transport = deps.transport ?? ((url, init) => fetch(url, { ...init, ...deps.fetchOptionsFor?.(url) }));
  const cacheKey = ctx.cacheKey ?? null;
  const provider = ctx.provider;

  // A failure answered before any Response exists. Task 4 adds overflow and the retry rules.
  const refuse = (requestId, failure) => jsonResponse(422, markedErrorBody(provider, failure), requestId);
  const faultFailure = (fault) => ({ kind: "terminal", code: fault.code, message: `${providerInfo(provider).name} ${fault.message}` });

  // Send one provider request: a failure, or a 2xx response with its decoder. A translator
  // throw is a terminal failure, with the provider body cancelled if one is open.
  async function open({ translator }, request, tctx, link) {
    try {
      const built = guard("translator_error", "translator failed to build the request", () => translator.buildRequest(request, tctx));
      let response;
      try {
        response = await transport(built.url, { method: "POST", headers: built.headers, body: built.body, signal: link.signal });
      } catch (err) {
        if (link.aborted) throw abortError();
        return { failure: { kind: "retryable", message: textOf(err) } };
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        if (link.aborted) throw abortError();
        const classify = () => translator.classifyError({ status: response.status, headers: response.headers, text });
        return { failure: guard("translator_error", "translator failed to read an error reply", classify) };
      }
      try {
        return { response, decoder: guard("translator_error", "translator failed to start a decoder", () => translator.decoder(tctx)) };
      } catch (err) {
        response.body?.cancel().catch(() => {});
        throw err;
      }
    } catch (err) {
      if (err instanceof SeamFault) return { failure: faultFailure(err) };
      throw err;
    }
  }

  // Write how a provider response ended. Task 4 turns this into the retry and follow-up loop.
  function settle(outcome, reply, write) {
    if (outcome.type === "finish") {
      reply.addUsage(outcome.usage);
      const reason = STOP_REASONS[outcome.stop?.kind];
      if (reason) return reply.finish(reason);
      const name = providerInfo(provider).name;
      return write(markedErrorBody(provider, { kind: "terminal", message: `${name} stopped the reply: ${outcome.stop?.reason ?? outcome.stop?.kind}` }));
    }
    if (outcome.type === "failure") return write(markedErrorBody(provider, outcome.failure));
    return write(streamErrorBody(ENDED_EARLY));
  }

  async function serve(registration, request, tctx, ids, link) {
    const model = tctx.model;
    let first;
    try {
      first = await open(registration, request, tctx, link);
    } catch (err) {
      link.detach();
      throw err;
    }
    if (first.failure) {
      link.detach();
      return refuse(ids.requestId, first.failure);
    }

    if (tctx.shape === "fold") {
      const events = [];
      const reply = createReply({ messageId: ids.messageId, model, write: (event) => events.push(event) });
      reply.start();
      let outcome;
      try {
        outcome = await readResponse(first, reply);
      } catch (err) {
        if (link.aborted) throw abortError();
        outcome = err instanceof SeamFault ? { type: "failure", failure: faultFailure(err) } : { type: "ended" };
      } finally {
        link.detach();
      }
      if (outcome.type === "ended") return refuse(ids.requestId, { kind: "retryable", message: ENDED_EARLY });
      if (outcome.type === "failure") return refuse(ids.requestId, outcome.failure);
      let marked = null;
      settle(outcome, reply, (body) => (marked = body));
      if (marked) return jsonResponse(422, marked, ids.requestId);
      return jsonResponse(200, foldEvents(events), ids.requestId);
    }

    const out = openStream({ requestId: ids.requestId, pingMs, link });
    const reply = createReply({ messageId: ids.messageId, model, write: out.write });
    reply.start();
    void (async () => {
      try {
        settle(await readResponse(first, reply), reply, out.write);
      } catch (err) {
        if (err instanceof SeamFault) out.write(markedErrorBody(provider, faultFailure(err)));
        else if (!link.aborted) out.write(streamErrorBody(`${ENDED_EARLY}: ${textOf(err)}`));
      } finally {
        out.end();
      }
    })();
    return out.response;
  }

  return async function providerFetch(input, init) {
    const { url, method, signal, body } = await readInbound(input, init);
    if (signal?.aborted) throw abortError();
    const entry = registryEntry(ctx.model);
    const local = localAnswer({ method, url, body, provider, model: entry?.id ?? ctx.model });
    if (local) return local;
    const ids = syntheticIds(provider);
    const countTokens = new URL(url).pathname === COUNT_TOKENS_PATH;
    if (countTokens && !(Array.isArray(body?.messages) && body.messages.length)) {
      return jsonResponse(400, { type: "error", error: { type: "invalid_request_error", message: "messages: at least one message is required" } }, ids.requestId);
    }

    const registration = providerFor(provider);
    let token = null;
    try {
      token = registration ? await registration.auth.token() : null;
    } catch (err) {
      return refuse(ids.requestId, faultFailure(new SeamFault("auth_error", "sign-in could not be read", err)));
    }
    if (!token) return refuse(ids.requestId, { kind: "auth", message: providerInfo(provider).signedOut });
    if (!entry) return refuse(ids.requestId, { kind: "terminal", message: `${ctx.model} is not a ${providerInfo(provider).name} model` });

    const { request, report } = sanitizeInbound(body);
    logReport(log, provider, report);
    const tctx = {
      model: entry.id,
      entry,
      effort: resolveEffort(body, entry),
      cacheKey,
      shape: body.stream ? "stream" : "fold",
      token,
      replay: (cacheKey !== null && replayModes.get(cacheKey)) || NO_REPLAY,
      followUp: false,
      report,
    };

    if (countTokens) {
      let built;
      try {
        built = guard("translator_error", "translator failed to build the request", () => registration.translator.buildRequest(request, tctx));
      } catch (err) {
        return refuse(ids.requestId, faultFailure(err));
      }
      const text = typeof built.body === "string" ? built.body : JSON.stringify(built.body);
      return jsonResponse(200, { input_tokens: estimateTokens(text) }, ids.requestId);
    }

    const link = linkAbort(signal);
    if (link.aborted) {
      link.detach();
      throw abortError();
    }
    return serve(registration, request, tctx, ids, link);
  };
}
