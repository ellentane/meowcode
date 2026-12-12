// The fetch handed to the foreign SDK client. It reads only the inbound method, path, body and
// abort signal; applies the seam rules (meow-provider-seam.js); hands the allow-listed request
// to the provider's translator; calls the provider; and streams the translator's events back as
// Messages API SSE, or folds them into one Message for a non-streaming request. It never forwards
// an inbound header and never connects to the inbound URL. ASCII only.
//
// Per-request state lives in the call's closure, so concurrent requests through one fetch keep
// their own ids, blocks, stream and retry state. Only sticky replay modes (by cacheKey),
// disabled providers, the requests in flight (for abortProviderRequests) and the once-only logs
// are module-level.
//
// Cache discipline: every request of one fetch instance, retries and follow-ups included, hands
// the translator the same ctx.cacheKey, and nothing here adds bytes to the translated request.
// A follow-up's partial reply and its user "continue" exist only on the wire (followUp: true).
//
// Failures (spec section 11). "Emitted" means a content block has started on the stream to
// upstream (a tool_use block only once it is flushed whole). While nothing is emitted, a
// retryable failure gets the first request plus up to 3 retries; after the 200 those retries
// continue the same upstream stream with a fresh provider request. Once something is emitted,
// a transient failure is an unmarked error event and an open block stays open, so upstream
// grades the cut itself. A fold (non-streaming) reply emits nothing until its end, so every
// retry rule applies to it as if nothing were emitted.
//
// An overflow is a 400 while nothing has gone to upstream, and once the 200 has gone an `error`
// event carrying the overflow marker, which patch 78's stream row stops: upstream compacts at
// once, as on the 400, and never sends the overflowing request again without streaming.
//
// A fold has a deadline. Upstream sends a request without streaming only after a stream broke,
// and cuts it at its own API timeout (getApiTimeoutMs, which patch 78 hands over), counts the
// cut as a dropped connection and sends it again, up to ten more times: each one a whole
// provider reply thrown away. A fold therefore gives up FOLD_MARGIN before that cut, or before
// the SDK client's own timeout when that is shorter, with a marked terminal error upstream
// neither retries nor sends to a fallback model. The deadline runs from the fetch's entry, so a
// wait for the sign-in (a token refresh) counts against it.
//
// The sign-in (Plan 1b). The fetch waits on auth.token() racing the request's abort, and leaves a
// token (and any refresh behind it) to finish when the request is aborted: a refresh cut short
// could lose a rotated token. token() or refresh() may reject with a ProviderAuthError, whose
// `failure` is acted on as that failure (a retryable one with the retry budget above); any other
// rejection is a fault. A 401, or OpenAI's bare 400 on a token that has expired (expiredOnly),
// gets one refresh and one retry with the new token.
//
// An id the provider's list does not hold (ruling 68) is refused before any request, as a marked
// terminal failure upstream neither retries nor sends to a fallback model: signed out, the login
// line comes first; else the not-listed line, or with no list at all that none is fetched yet. No
// token is asked for, so nothing is refreshed for a request that cannot be sent.
//
// abortProviderRequests ends every request of a provider in flight (a sign-out): its provider
// connection is aborted, and upstream gets the marked failure, as a 422 before the 200 and as an
// error event after it.
import { contextWindowOf, learnContextWindow, providerInfo, registryEntry, unlistedRefusal } from "./meow-models.js";
import {
  estimateTokens, foldEvents, jsonResponse, localAnswer, markedErrorBody, overflowBody, resolveEffort, sanitizeInbound, sse,
  streamErrorBody, streamOverflowBody, syntheticIds,
} from "./meow-provider-seam.js";

export const PING_MS = 20000;
export const RETRY_DELAYS_MS = [2000, 4000, 8000];
export const MAX_STATED_DELAY_MS = 60000;
export const MAX_COUNTED_STOPS = 5;
export const MAX_FOLLOW_UPS = 20;
export const FOLD_MARGIN = 0.1;

// Upstream's cut for a request it sends without streaming: its own getApiTimeoutMs, read on
// every request (it reads the environment each time). Patch 78 registers it as the engine loads.
let upstreamApiTimeout = null;
export function useUpstreamApiTimeout(read) {
  upstreamApiTimeout = typeof read === "function" ? read : null;
}

// A fold's deadline in ms: the shorter of upstream's cut and the client's timeout, less
// FOLD_MARGIN; null when neither is known. A throwing or junk reading counts as unknown.
export function foldDeadlineMs(clientTimeoutMs) {
  const limits = [Number(clientTimeoutMs)];
  try {
    if (upstreamApiTimeout) limits.push(Number(upstreamApiTimeout()));
  } catch {}
  const known = limits.filter((n) => Number.isFinite(n) && n > 0);
  return known.length ? Math.floor(Math.min(...known) * (1 - FOLD_MARGIN)) : null;
}

// provider -> { translator, auth, monitor?, observe? }
const registrations = new Map();

// `observe`, when given, sees every provider reply as it arrives, 2xx or not: { status, headers }.
// It is called before the body is read, and nothing it does (a throw included) changes the request
// (patch 90 keeps OpenAI's rate-limit headers from it).
export function registerProvider(provider, { translator, auth, monitor, observe }) {
  const registration = monitor ? { translator, auth, monitor } : { translator, auth };
  if (typeof observe === "function") registration.observe = observe;
  registrations.set(provider, registration);
}

function observeReply(registration, response) {
  if (!registration.observe) return;
  try {
    registration.observe({ status: response.status, headers: response.headers });
  } catch {}
}

export function providerFor(provider) {
  return registrations.get(provider) ?? null;
}

// Process-wide failure state: cacheKey -> replay mode (sticky for the conversation), and
// provider -> the failure that disabled it for the rest of the process.
const replayModes = new Map();
const disabledProviders = new Map();

// provider -> the requests in flight, each { kill(failure) }.
const inFlight = new Map();

// Ends every request of `provider` in flight with `failure` (marked), aborting its provider
// connection; the other providers' requests go on, and so does one already ended (it is still
// unwinding). The number of requests this call ended.
export function abortProviderRequests(provider, failure) {
  checkFailure(failure);
  const live = [...(inFlight.get(provider) ?? [])].filter((request) => request.ended === null);
  for (const request of live) request.kill(failure);
  return live.length;
}

// Adds a request to its provider's set; the function returned removes it.
function track(provider, request) {
  if (!inFlight.has(provider)) inFlight.set(provider, new Set());
  inFlight.get(provider).add(request);
  return () => inFlight.get(provider)?.delete(request);
}

// Tests only.
export function _resetProviderState() {
  replayModes.clear();
  disabledProviders.clear();
  firstFailures.clear();
  inFlight.clear();
}

export const NO_REPLAY = Object.freeze({ dropReasoning: false, skipSignatures: false });
export const REPLAY = Object.freeze({ dropReasoning: true, skipSignatures: true });
const zeroUsage = () => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
const STOP_REASONS = { end_turn: "end_turn", tool_use: "tool_use", max_tokens: "max_tokens" };
const FAILURE_KINDS = new Set(["auth", "retryable", "terminal", "overflow", "replay_rejected", "disabled"]);
const ENDED_EARLY = "stream ended before the reply finished";
const COUNT_TOKENS_PATH = "/v1/messages/count_tokens";

const abortError = () => new DOMException("This operation was aborted", "AbortError");
const textOf = (err) => (err instanceof Error ? err.message : String(err));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const describe = (value) =>
  value === null ? "null" : Array.isArray(value) ? "an array" : isObject(value) ? (typeof value.kind === "string" ? `kind ${value.kind}` : "an object") : typeof value;

// A throw from a translator, an auth or the reply writer. It is never a fetch rejection (the
// SDK would retry that as a dropped connection): it becomes a marked terminal error, a 422
// before the 200 and an error event after it. The message names what failed, never a stack.
class SeamFault extends Error {
  constructor(code, what, cause) {
    super(`${what}: ${textOf(cause)}`);
    this.code = code;
  }
}

// A fault keeps the code and text of the first guard it went through.
function guard(code, what, run) {
  try {
    return run();
  } catch (err) {
    if (err instanceof SeamFault) throw err;
    throw new SeamFault(code, what, err);
  }
}

// Translator output of the wrong shape is a translator fault, never a retry or a silent end.
function checkBuilt(built) {
  if (!isObject(built) || typeof built.url !== "string") throw new TypeError(`buildRequest gave ${describe(built)}, not { url, headers, body }`);
  return built;
}

function checkFailure(failure) {
  if (!isObject(failure) || !FAILURE_KINDS.has(failure.kind)) throw new TypeError(`not a provider failure: ${describe(failure)}`);
  return failure;
}

function checkEvents(events) {
  if (!Array.isArray(events)) throw new TypeError(`the decoder gave ${describe(events)}, not a list of events`);
  for (const event of events) {
    if (!isObject(event) || typeof event.type !== "string") throw new TypeError(`not a provider event: ${describe(event)}`);
    if (event.type === "failure") checkFailure(event.failure);
    if (event.type === "finish" && !isObject(event.stop)) throw new TypeError(`a finish without a stop: ${describe(event.stop)}`);
  }
  return events;
}

const bodyText = (body) => (typeof body === "string" ? body : JSON.stringify(body ?? ""));
// A translated request's local token estimate: the translator's own when it gives one (a Gemini
// request that carries audio or video counts those at their tokens), else its body's length.
const builtEstimate = (built) => (Number.isFinite(built.estimate) ? built.estimate : estimateTokens(bodyText(built.body)));

function timeScaleOf(deps) {
  if (deps.timeScale !== undefined) return deps.timeScale;
  const scale = Number(process.env.MEOWCODE_PROVIDER_TIME_SCALE);
  return process.env.MEOWCODE_FAKE_PROVIDER && Number.isFinite(scale) && scale > 0 ? scale : 1;
}

// A wait that ends early, without a rejection, when the signal aborts.
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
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

// The first failure of a kind worth reading verbatim (controller ruling 10, spec section 14): a
// replay rejection, an overflow, and a terminal answer to a 400 (a code the translator does not
// name), each logged once per process with its status, code, type, param and message, before it
// is acted on. Never the request's body or headers.
const firstFailures = new Set();
const FIRST_FAILURE_TEXT_MAX = 500;
function logFirstFailure(log, provider, failure) {
  if (!log) return;
  const which = failure.kind === "replay_rejected" || failure.kind === "overflow" ? failure.kind
    : failure.kind === "terminal" && failure.status === 400 ? "terminal 400" : null;
  if (which === null || firstFailures.has(`${provider}:${which}`)) return;
  firstFailures.add(`${provider}:${which}`);
  const shown = (value) => (value === undefined || value === null ? "none" : String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, FIRST_FAILURE_TEXT_MAX));
  try {
    log(`[meow-provider] ${provider}: first ${which} failure: status ${shown(failure.status)}, code ${shown(failure.code)}, type ${shown(failure.type)}, param ${shown(failure.param)}, message ${shown(failure.message)}`);
  } catch {}
}

// A rejection from an auth: a ProviderAuthError (an Error whose `failure` is a provider failure)
// gives that failure; anything else gives null (a fault).
const authFailureOf = (err) => (isObject(err?.failure) && FAILURE_KINDS.has(err.failure.kind) ? err.failure : null);

// Waits on `run()`, or rejects with an AbortError as soon as `signal` aborts. What `run` started
// goes on: a token wait ended by Esc never cancels the refresh behind it.
function raceAbort(run, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  const work = Promise.resolve().then(run);
  if (!signal) return work;
  work.catch(() => {});
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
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
// the decoder or onEvent, or decoder output of the wrong shape, cancels the provider body first
// and is thrown as a SeamFault.
async function readEvents(response, decoder, onEvent) {
  const take = (events) => guard(...WRITE, () => events.some((event) => onEvent(event)));
  const decode = (run) => guard(...DECODE, run);
  if (!response.body) {
    take(decode(() => checkEvents(decoder.end())));
    return;
  }
  const reader = response.body.getReader();
  const utf8 = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    let stop;
    try {
      const events = decode(() => (done
        ? [...checkEvents(decoder.push(utf8.decode())), ...checkEvents(decoder.end())]
        : checkEvents(decoder.push(utf8.decode(value, { stream: true })))));
      stop = take(events);
    } catch (err) {
      if (!done) reader.cancel().catch(() => {});
      throw err;
    }
    if (stop && !done) reader.cancel().catch(() => {});
    if (stop || done) return;
  }
}

// A held tool call's input: complete when its JSON parses to an object (no JSON at all means
// the start block's input).
function heldInput(held) {
  const start = held[0].content_block;
  const json = held
    .filter((event) => event.type === "content_block_delta" && event.delta?.type === "input_json_delta")
    .map((event) => String(event.delta.partial_json ?? ""))
    .join("");
  if (!json.trim()) return { complete: true, input: isObject(start.input) ? start.input : {} };
  try {
    const input = JSON.parse(json);
    return { complete: isObject(input), input: isObject(input) ? input : {} };
  } catch {
    return { complete: false, input: {} };
  }
}

// A written block as a follow-up's assistant turn carries it (the allow-list's block shapes).
function recordOf(block) {
  if (block?.type === "text") return { type: "text", text: typeof block.text === "string" ? block.text : "" };
  if (block?.type === "thinking") return { type: "thinking", thinking: block.thinking ?? "", signature: block.signature ?? "" };
  return { ...block };
}

function applyDelta(record, delta) {
  if (delta?.type === "text_delta" && record.type === "text") record.text += delta.text ?? "";
  else if (delta?.type === "thinking_delta" && record.type === "thinking") record.thinking += delta.thinking ?? "";
  else if (delta?.type === "signature_delta" && record.type === "thinking") record.signature = delta.signature ?? "";
}

// The upstream-facing side of one reply: one message id, block indices rebased onto the reply's
// running index (a provider response's indices start at 0), and tool_use blocks held until
// their stop, then written whole. `content` records every written block, open ones included;
// a block counts as emitted once it is written.
function createReply({ messageId, model, write }) {
  let next = 0;
  let blocks = new Map(); // provider index -> { index, record } once written, { held: events } while held
  const content = [];
  const usage = zeroUsage();
  const flush = (held) => {
    const index = next++;
    for (const event of held) write({ ...event, index });
    write({ type: "content_block_stop", index });
    const start = held[0].content_block;
    content.push({ type: "tool_use", id: start.id, name: start.name, input: heldInput(held).input });
  };
  return {
    get emitted() { return content.length > 0; },
    get size() { return content.length; },
    get hasTool() { return content.some((block) => block.type === "tool_use"); },
    // Whether the blocks written since `size` continued the reply: some text, or a tool call.
    // Thinking alone (a Gemini signature carrier included) does not.
    continuedSince(size) {
      return content.slice(size).some((block) => (block.type === "text" && block.text !== "") || block.type === "tool_use");
    },
    start() {
      write({ type: "message_start", message: {
        id: messageId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: zeroUsage(),
      } });
    },
    // A provider response begins: its indices are its own, and nothing it left held survives.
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
        const record = recordOf(event.content_block);
        blocks.set(event.index, { index, record });
        content.push(record);
        write({ ...event, index });
      } else if (event.type === "content_block_delta" && block) {
        if (block.held) {
          block.held.push(event);
        } else {
          applyDelta(block.record, event.delta);
          write({ ...event, index: block.index });
        }
      } else if (event.type === "content_block_stop" && block) {
        if (block.held) flush(block.held);
        else write({ type: "content_block_stop", index: block.index });
        blocks.delete(event.index);
      }
    },
    // A finish ends every block the response left open: a written block gets its stop, a held
    // tool call is flushed when its input is complete and dropped when it is half-finished.
    // (Only an error event leaves a block open, for upstream to grade the cut.)
    closeOpen() {
      for (const block of blocks.values()) {
        if (!block.held) write({ type: "content_block_stop", index: block.index });
        else if (heldInput(block.held).complete) flush(block.held);
      }
      blocks = new Map();
    },
    emptyText() {
      const index = next++;
      content.push({ type: "text", text: "" });
      write({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      write({ type: "content_block_stop", index });
    },
    // The assistant turn of a follow-up: every block written so far, held tool calls excluded.
    followUpContent() {
      return JSON.parse(JSON.stringify(content));
    },
    // A fold reply's undo point, so a retried response leaves nothing behind.
    mark() {
      return { next, size: content.length };
    },
    rollback(mark) {
      next = mark.next;
      content.length = mark.size;
      blocks = new Map();
    },
    addUsage(more) {
      for (const key of Object.keys(usage)) usage[key] += Number.isFinite(more?.[key]) ? more[key] : 0;
    },
    // A reply whose tool call was dropped does not claim to stop for one.
    finish(stopReason) {
      const reason = stopReason === "tool_use" && !this.hasTool ? "end_turn" : stopReason;
      write({ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { ...usage } });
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
  const abort = () => {
    if (closed) return;
    stop();
    controller.error(abortError());
  };
  link.onAbort = abort;
  const response = new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "request-id": requestId } });
  Object.defineProperty(response, "_chunkTimes", { value: tracker });
  return { response, write, end, abort };
}

export function createProviderFetch(ctx, deps = {}) {
  const log = deps.log ?? null;
  const timeScale = timeScaleOf(deps);
  const pingMs = PING_MS * timeScale;
  const sleep = deps.sleep ?? abortableSleep;
  const transport = deps.transport ?? ((url, init) => fetch(url, { ...init, ...deps.fetchOptionsFor?.(url) }));
  const cacheKey = ctx.cacheKey ?? null;
  // The agent whose requests extend each other (the cache monitor's key, Plan 1b Task 8): a fork
  // that shares its parent's cacheKey keeps a stream of its own.
  const streamKey = ctx.streamKey ?? cacheKey;
  const provider = ctx.provider;

  const refuse = (requestId, failure) => jsonResponse(422, markedErrorBody(provider, failure), requestId);
  const faultFailure = (fault) => ({ kind: "terminal", code: fault.code, message: `${providerInfo(provider).name} ${fault.message}` });

  // Send one provider request: a failure, or a 2xx response with its decoder. A translator
  // throw is a terminal failure, with the provider body cancelled if one is open. `estimate`
  // is the local token estimate of the translated body, for an overflow without counts.
  async function open(registration, request, tctx, link) {
    const { translator } = registration;
    let estimate;
    try {
      const built = guard("translator_error", "translator failed to build the request", () => {
        const out = checkBuilt(translator.buildRequest(request, tctx));
        estimate = builtEstimate(out);
        return out;
      });
      logReport(log, provider, tctx.report); // what the translator itself left out
      let response;
      try {
        response = await transport(built.url, { method: "POST", headers: built.headers, body: built.body, signal: link.signal });
      } catch (err) {
        if (link.aborted) throw abortError();
        return { failure: { kind: "retryable", message: textOf(err) }, estimate };
      }
      observeReply(registration, response);
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        if (link.aborted) throw abortError();
        const classify = () => checkFailure(translator.classifyError({ status: response.status, headers: response.headers, text }));
        return { failure: guard("translator_error", "translator failed to read an error reply", classify), estimate };
      }
      try {
        const decoder = guard("translator_error", "translator failed to start a decoder", () => translator.decoder(tctx));
        return { response, decoder, estimate, body: built.body, followUp: tctx.followUp === true };
      } catch (err) {
        response.body?.cancel().catch(() => {});
        throw err;
      }
    } catch (err) {
      if (err instanceof SeamFault) return { failure: faultFailure(err), estimate };
      throw err;
    }
  }

  // The cache monitor's record of a finished provider request, made before onOutcome writes the
  // reply's message_delta and message_stop, so a warning it queues is there by the time the query
  // loop takes its rows. A follow-up is not recorded: its body ends in wire-only items. Nothing
  // the monitor does can break the request.
  function recordFinish(registration, opened, outcome) {
    if (!registration.monitor || opened.followUp) return;
    try {
      registration.monitor.record({ cacheKey, streamKey, body: opened.body, usage: outcome.usage });
    } catch {}
  }

  // One request in flight. A fold past its deadline (counted from `entered`, the fetch's entry)
  // and a request ended by abortProviderRequests both abort the provider request, so every wait
  // in serveOnce ends with an AbortError, which becomes the marked 422 here (a streamed reply
  // writes its error event itself). An abort from upstream stays an abort.
  async function serve(registration, body, entry, ids, link, entered) {
    const inflight = {
      ended: null, // the failure abortProviderRequests ended it with
      streaming: false,
      kill(failure) {
        if (inflight.ended) return;
        inflight.ended = failure;
        link.abort();
      },
    };
    inflight.untrack = track(provider, inflight);
    const deadline = body?.stream ? null : foldDeadlineMs(ctx.timeoutMs);
    let expired = false;
    // deadline is in unscaled ms; the timer, `entered` and performance.now() are real ms, so the
    // scaled deadline is converted to real ms before the real time already spent comes off it
    const realDeadlineMs = deadline === null ? null : deadline * timeScale;
    const timer = deadline === null ? null : setTimeout(() => {
      expired = true;
      link.abort();
    }, Math.max(0, realDeadlineMs - (performance.now() - entered)));
    try {
      return await serveOnce(registration, body, entry, ids, link, inflight);
    } catch (err) {
      if (inflight.ended) return refuse(ids.requestId, inflight.ended);
      if (!expired) throw err;
      const seconds = Math.round(deadline / 1000);
      const message = `${providerInfo(provider).name} took too long: the reply did not finish within ${seconds} s without streaming, so it was stopped and not sent again`;
      return refuse(ids.requestId, { kind: "terminal", code: "fold_timeout", message });
    } finally {
      clearTimeout(timer);
      if (!inflight.streaming) inflight.untrack();
    }
  }

  // One request to upstream, served by one or more provider requests: retries, re-auth,
  // replay recovery and follow-ups. Each step answers with an end ({ status, body }; body
  // null for a finished reply) or null to send the next provider request.
  async function serveOnce(registration, body, entry, ids, link, inflight) {
    const info = providerInfo(provider);
    const fold = !body?.stream;
    const events = [];
    let sink = (event) => events.push(event);
    const reply = createReply({ messageId: ids.messageId, model: entry?.id ?? ctx.model, write: (event) => sink(event) });
    const state = {
      retries: 0, authRetried: false, replayRetried: false, emptyRetried: false, retryOnceUsed: false,
      counted: 0, followUps: 0, token: null, replay: NO_REPLAY, estimate: 0,
    };
    let request = null; // the allow-listed request, once there is a token
    let tctx = null;
    const DONE = { status: 200, body: null };
    const marked = (failure) => ({ status: 422, body: markedErrorBody(provider, failure) });
    // Only after the 200, while something is emitted: upstream grades the cut and re-sends.
    // The text goes through the marked body's cleaning, never the marker.
    const unmarked = (message) => ({ status: 422, body: streamErrorBody(markedErrorBody(provider, { kind: "retryable", message }).error.message) });
    const faultEnd = (err) => marked(faultFailure(err instanceof SeamFault ? err : new SeamFault("seam_error", "reply could not be served", err)));

    // The provider request to send now: the original while nothing is emitted (byte for byte),
    // else a wire-only follow-up that carries the partial reply and a user "continue".
    const wire = () => {
      if (!reply.emitted) return { request, followUp: false };
      const messages = [
        ...(Array.isArray(request.messages) ? request.messages : []),
        { role: "assistant", content: reply.followUpContent() },
        { role: "user", content: [{ type: "text", text: "continue" }] },
      ];
      return { request: { ...request, messages }, followUp: true };
    };

    const checkpoint = () => ({ size: reply.size, mark: reply.mark(), events: events.length });
    const rollback = (cp) => {
      reply.rollback(cp.mark);
      events.length = cp.events;
    };

    async function backoff(failure) {
      const unavailable = { kind: "terminal", code: failure.code, message: `${info.name} is unavailable right now: ${failure.message}` };
      const stated = Number.isFinite(failure.retryAfterMs) && failure.retryAfterMs >= 0 ? failure.retryAfterMs : null;
      if (state.retries >= RETRY_DELAYS_MS.length || (stated !== null && stated > MAX_STATED_DELAY_MS)) return marked(unavailable);
      const delay = stated ?? RETRY_DELAYS_MS[state.retries];
      state.retries += 1;
      await sleep(delay * timeScale, link.signal);
      if (link.aborted) throw abortError();
      return null;
    }

    // A token() or refresh() that rejected: an end, or null to ask again once the backoff is
    // over. A ProviderAuthError's failure is acted on as itself (a retryable one draws on the
    // retry budget); any other rejection is a marked auth_error.
    async function authRejected(err, what) {
      if (link.aborted) throw abortError();
      const failure = authFailureOf(err);
      if (!failure) return faultEnd(new SeamFault("auth_error", what, err));
      if (failure.kind === "retryable") return backoff(failure);
      if (failure.kind === "disabled") disabledProviders.set(provider, failure);
      return marked(failure);
    }

    // auth.token(), raced against the abort, until it gives a token or null (signed out) or the
    // request ends: { token } or { end }.
    async function signIn(ask, what) {
      for (;;) {
        try {
          return { token: await raceAbort(ask, link.signal) };
        } catch (err) {
          const end = await authRejected(err, what);
          if (end) return { end };
        }
      }
    }

    // One refresh and one retry per request, outside the retry budget, with the token the
    // answered request carried. OpenAI's bare 400 (expiredOnly) is worth that only when the token
    // has expired; otherwise, and when it comes again, it is terminal with its own message.
    async function reauth(failure) {
      const used = state.token;
      const signedOut = { kind: "auth", code: failure.code, message: info.signedOutAfterRefresh };
      if (failure.expiredOnly) {
        let expired = false;
        try {
          expired = registration.auth.expired?.(used) === true;
        } catch {}
        if (state.authRetried || !expired) return marked({ kind: "terminal", code: failure.code, message: failure.message });
      } else if (state.authRetried) {
        return marked(signedOut);
      }
      state.authRetried = true;
      const got = await signIn(async () => ((await registration.auth.refresh(used)) ? registration.auth.token() : null), "sign-in could not be refreshed");
      if (got.end) return got.end;
      if (!got.token) return marked(signedOut);
      state.token = got.token;
      return null;
    }

    function overflow(failure) {
      const limit = Number.isFinite(failure.limit) && failure.limit > 0 ? Math.floor(failure.limit) : null;
      if (limit !== null) {
        try {
          learnContextWindow(tctx.model, limit);
        } catch {}
      }
      const max = limit ?? contextWindowOf(tctx.model) ?? tctx.entry.contextWindow;
      return { status: 400, body: overflowBody({ tokens: failure.tokens, limit: max, estimate: state.estimate }), overflow: true };
    }

    // inResponse: the current provider response wrote something to the stream, so resending
    // the same request could repeat it.
    async function onFailure(failure, inResponse) {
      logFirstFailure(log, provider, failure);
      switch (failure.kind) {
        case "terminal":
          return marked(failure);
        case "disabled":
          disabledProviders.set(provider, failure);
          return marked(failure);
        case "overflow":
          return overflow(failure);
        case "auth":
          return inResponse ? unmarked(failure.message) : reauth(failure);
        case "replay_rejected":
          // Sticky either way: after a rejection mid-stream upstream sends the request again,
          // and that one must go out in replay mode, or it draws a second rejection.
          if (cacheKey !== null) replayModes.set(cacheKey, REPLAY);
          if (inResponse) return unmarked(failure.message);
          if (state.replayRetried) return marked(failure);
          state.replayRetried = true;
          state.replay = REPLAY;
          return null;
        default:
          if (!fold && reply.emitted) return unmarked(failure.message);
          return backoff(failure);
      }
    }

    async function onOutcome(outcome, cp) {
      const inResponse = !fold && reply.size > cp.size;
      if (outcome.type !== "finish") {
        if (fold) rollback(cp);
        const failure = outcome.type === "failure" ? outcome.failure : { kind: "retryable", message: ENDED_EARLY };
        return onFailure(failure, inResponse);
      }
      reply.addUsage(outcome.usage);
      const stop = outcome.stop;
      if (stop.kind === "retry_once") {
        const message = `${info.name} ended the reply early: ${stop.reason ?? stop.kind}`;
        if (!fold && reply.emitted) return unmarked(message);
        // A second one is likely deterministic: an unmarked error would make upstream re-send.
        if (state.retryOnceUsed) return marked({ kind: "terminal", message });
        state.retryOnceUsed = true;
        if (fold) rollback(cp);
        return null;
      }
      reply.closeOpen();
      if (stop.kind === "skip") {
        // A finished tool call ends the reply as tool_use: a follow-up would carry a tool_use
        // with no tool_result, which providers reject, and upstream runs the tool anyway.
        if (reply.hasTool) {
          reply.finish("tool_use");
          return DONE;
        }
        // Only a response that continued the reply resets the count: one that stops again
        // having added nothing, or only thinking, counts toward the 5th in a row (owner's rule).
        state.counted = reply.continuedSince(cp.size) ? 0 : state.counted + 1;
        if (state.counted >= MAX_COUNTED_STOPS || state.followUps >= MAX_FOLLOW_UPS) {
          return marked({ kind: "terminal", message: `${info.name} stopped the reply: ${stop.reason ?? stop.kind}` });
        }
        state.followUps += 1;
        return null;
      }
      const reason = STOP_REASONS[stop.kind];
      if (!reason) return marked({ kind: "terminal", message: `${info.name} stopped the reply: ${stop.reason ?? stop.kind}` });
      // An empty reply. max_tokens is never repeated (it is the costliest request there is): it
      // ends as is, so upstream shows its output-limit message. An end_turn, or a tool_use with
      // no tool block, is retried once.
      if (!reply.emitted) {
        if (stop.kind === "max_tokens") {
          reply.emptyText();
          reply.finish("max_tokens");
          return DONE;
        }
        if (!state.emptyRetried) {
          state.emptyRetried = true;
          return null;
        }
        reply.emptyText();
        reply.finish("end_turn");
        return DONE;
      }
      reply.finish(reason);
      return DONE;
    }

    // Provider requests until one answers 2xx ({ opened }) or the request ends ({ end }).
    async function openNext() {
      for (;;) {
        const next = wire();
        const opened = await open(registration, next.request, { ...tctx, token: state.token, replay: state.replay, followUp: next.followUp }, link);
        if (opened.estimate !== undefined) state.estimate = opened.estimate;
        if (!opened.failure) return { opened };
        const end = await onFailure(opened.failure, false);
        if (end) return { end };
      }
    }

    async function readLoop(opened) {
      for (;;) {
        const cp = checkpoint();
        let outcome;
        try {
          outcome = await readResponse(opened, reply);
        } catch (err) {
          if (link.aborted) throw abortError();
          if (err instanceof SeamFault) return faultEnd(err);
          outcome = { type: "ended" };
        }
        if (outcome.type === "finish") recordFinish(registration, opened, outcome);
        const end = await onOutcome(outcome, cp);
        if (end) return end;
        const next = await openNext();
        if (next.end) return next.end;
        opened = next.opened;
      }
    }

    // The sign-in first: no token is no request. Then the request as the allow-list leaves it.
    let first;
    try {
      const got = await signIn(() => registration.auth.token(), "sign-in could not be read");
      if (got.end) first = got;
      else if (!got.token) first = { end: marked({ kind: "auth", message: info.signedOut }) };
      else if (!entry) first = { end: marked({ kind: "terminal", message: `${ctx.model} is not a ${info.name} model` }) };
      else {
        state.token = got.token;
        const sanitized = sanitizeInbound(body);
        request = sanitized.request;
        tctx = translateContext(registration, entry, body, state.token, sanitized.report);
        state.replay = tctx.replay;
        logReport(log, provider, sanitized.report);
        first = await openNext();
      }
    } catch (err) {
      link.detach();
      throw err;
    }
    if (first.end) {
      link.detach();
      return jsonResponse(first.end.status, first.end.body, ids.requestId);
    }
    // An abort that landed after the provider's 2xx and before any stream exists.
    if (link.aborted) {
      first.opened.response.body?.cancel().catch(() => {});
      link.detach();
      throw abortError();
    }

    if (fold) {
      reply.start();
      let end;
      try {
        end = await readLoop(first.opened);
      } catch (err) {
        if (link.aborted) throw abortError();
        end = faultEnd(err);
      } finally {
        link.detach();
      }
      if (end.body) return jsonResponse(end.status, end.body, ids.requestId);
      return jsonResponse(200, foldEvents(events), ids.requestId);
    }

    const out = openStream({ requestId: ids.requestId, pingMs, link });
    sink = out.write;
    inflight.streaming = true;
    reply.start();
    void (async () => {
      try {
        const end = await readLoop(first.opened);
        // An overflow after the 200 carries the overflow marker (meow-provider-seam.js), so upstream
        // compacts at once instead of sending the request again without streaming.
        if (end.body) out.write(end.overflow ? streamOverflowBody(end.body) : end.body);
      } catch (err) {
        if (inflight.ended) out.write(markedErrorBody(provider, inflight.ended));
        else if (!link.aborted) out.write(faultEnd(err).body);
      } finally {
        inflight.untrack();
        if (link.aborted && !inflight.ended) out.abort();
        else out.end();
      }
    })();
    return out.response;
  }

  // What the translator gets for one request (the TranslateContext). `wire` is the auth's wire
  // fields (Google's project, from the link record), read the same way for a request and for
  // count_tokens, which asks for no token.
  function translateContext(registration, entry, body, token, report) {
    return {
      model: entry.id,
      entry,
      effort: resolveEffort(body, entry),
      cacheKey,
      shape: body.stream ? "stream" : "fold",
      token,
      wire: wireOf(registration),
      replay: (cacheKey !== null && replayModes.get(cacheKey)) || NO_REPLAY,
      followUp: false,
      report,
    };
  }

  return async function providerFetch(input, init) {
    const entered = performance.now();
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
    // A provider that disabled the account answers the same 422 for the rest of the process.
    if (!countTokens && disabledProviders.has(provider)) return refuse(ids.requestId, disabledProviders.get(provider));

    const registration = providerFor(provider);
    if (!registration) return refuse(ids.requestId, { kind: "auth", message: providerInfo(provider).signedOut });
    const unlisted = unlistedFailure(registration, entry);
    if (unlisted) return refuse(ids.requestId, unlisted);
    if (countTokens) return countTokensAnswer(registration, body, entry, ids, signal);

    const link = linkAbort(signal);
    if (link.aborted) {
      link.detach();
      throw abortError();
    }
    return serve(registration, body, entry, ids, link, entered);
  };

  // The refusal of an unlisted entry, or null (see the header).
  function unlistedFailure(registration, entry) {
    const refusal = unlistedRefusal(entry);
    if (!refusal) return null;
    if (!signedInNow(registration)) return { kind: "auth", message: providerInfo(provider).signedOut };
    return { kind: "terminal", code: refusal.code, message: refusal.message };
  }

  // The auth's wire fields: an object, {} for an auth with no wire(), and {} when wire() throws or
  // gives anything else (the translator then leaves those fields out).
  function wireOf(registration) {
    try {
      const wire = typeof registration.auth.wire === "function" ? registration.auth.wire() : null;
      return isObject(wire) ? wire : {};
    } catch {
      return {};
    }
  }

  // Whether the provider is signed in, read without asking for a token: an auth with no
  // signedIn() (the fake's) counts as signed in, and one that throws as signed out.
  function signedInNow(registration) {
    try {
      return typeof registration.auth.signedIn !== "function" || registration.auth.signedIn() === true;
    } catch {
      return false;
    }
  }

  // count_tokens: a local estimate of the translated request, for a signed-in provider. It asks
  // for no token, so it never refreshes one (it is no GPT request); the translated request it
  // measures carries none.
  async function countTokensAnswer(registration, body, entry, ids, signal) {
    const info = providerInfo(provider);
    if (signal?.aborted) throw abortError();
    if (!signedInNow(registration)) return refuse(ids.requestId, { kind: "auth", message: info.signedOut });
    if (!entry) return refuse(ids.requestId, { kind: "terminal", message: `${ctx.model} is not a ${info.name} model` });
    const { request, report } = sanitizeInbound(body);
    logReport(log, provider, report);
    const tctx = translateContext(registration, entry, body, null, report);
    let built;
    try {
      built = guard("translator_error", "translator failed to build the request", () => checkBuilt(registration.translator.buildRequest(request, tctx)));
    } catch (err) {
      return refuse(ids.requestId, faultFailure(err));
    }
    logReport(log, provider, report);
    return jsonResponse(200, { input_tokens: builtEstimate(built) }, ids.requestId);
  }
}
