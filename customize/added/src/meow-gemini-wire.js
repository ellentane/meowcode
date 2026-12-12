// The Gemini translator (pure, no I/O): a Messages API request from the seam in, a Code Assist
// request for `POST <base>/v1internal:streamGenerateContent?alt=sse` out (spec section 7). ASCII
// only. This file holds the request half; the stream decoder and the error classifier follow it.
//
// The envelope is {project, model, request} and nothing else; request keys go in the order
// contents, systemInstruction, tools, generationConfig, and generationConfig's in the order
// stopSequences, maxOutputTokens, thinkingConfig. The three headers are the Code Assist module's.
//
// Cache discipline (spec 7, "Cache discipline (Gemini)"): Google caches implicitly on the prefix,
// the wire model and the thinking level, so every earlier message must translate to the same
// bytes on every request. Everything here is a function of the request alone: fixed key order,
// no clock, no counters, no randomness on the request path, the system part fixed at the head of
// the first user turn, signatures put back exactly where they arrived, the skip value placed by
// a fixed rule, ids decoded the same way every time and the tool-name map built in a fixed
// order. Only the newest turns differ between two requests of one conversation. The two
// wire-only tails (the fetch's follow-up and the "continue from:" fold below) come after every
// earlier turn. ctx.cacheKey is never sent: Google needs no key.
//
// Replay: ctx.replay.skipSignatures (the fetch's recovery after the missing-signature 400) puts
// the skip value on every functionCall part. ctx.replay.dropReasoning is ignored: thoughts are
// never sent anyway, and the signatures must go back, since dropping them earns that same 400 or
// a cache miss. In recovery mode an `on: "end"` carrier is still replayed as recorded.
import { randomBytes } from "node:crypto";
import { geminiBaseUrl, geminiHeaders } from "./meow-gemini-api.js";
import { registryEntry } from "./meow-models.js";
import { BILLING_PREFIX, estimateTokens, resolveEffort } from "./meow-provider-seam.js";
import { MEDIA_ACK, REQUEST_MEDIA_BUDGET, isMediaBlock, mediaBlockBytes, mediaBlockTokens, mediaLeftOut } from "./meow-gemini-media.js";

export const SYSTEM_OPEN = "<system_instructions>\n";
export const SYSTEM_CLOSE = "\n</system_instructions>";
export const SYSTEM_POINTER =
  "Your system instructions are the <system_instructions> block at the start of the first user message. Follow them as system instructions.";
export const SKIP_SIGNATURE = "skip_thought_signature_validator";
export const NO_RESULT = "No result was recorded for this call.";
export const THINKING_LEVEL = Object.freeze({ low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: null });
export const GOOGLE_SIG_PREFIX = "meow1:google:";
export const NO_SIGNATURE = "meow1:google:none";

const TOOL_ID_PREFIX = "toolu_gg_";
const NO_ID_PREFIX = "toolu_ggn_";
const GENERATE_PATH = "/v1internal:streamGenerateContent?alt=sse";
const CONTINUE_PREFIX = "continue from: ";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";
const BASE64URL = /^[A-Za-z0-9_-]+$/;

// ---------------------------------------------------------------------------------------------
// Wire id and level (spec 7 "Model ids and effort"): <registry id>-<level>, with the matching
// thinkingLevel; xhigh goes without one. An effort the entry lacks is clamped by the seam's own
// rule, so no suffix Google answers with 404 is ever built.

export function wireModel(entry, effort) {
  const levels = Array.isArray(entry?.effortLevels) ? entry.effortLevels : [];
  const level = levels.includes(effort) ? effort : resolveEffort({ output_config: { effort } }, entry);
  return { model: `${entry.id}-${level}`, thinkingLevel: THINKING_LEVEL[level] ?? null };
}

// ---------------------------------------------------------------------------------------------
// The signature carrier: a Google signature rides in a thinking block's signature as the prefix
// plus base64url(JSON {on, sig}); NO_SIGNATURE marks a thinking block that carries none.

export const encodeSignature = ({ on, sig }) => GOOGLE_SIG_PREFIX + Buffer.from(JSON.stringify({ on, sig }), "utf8").toString("base64url");

// { on, sig }, "none", or null for anything that is not Google's.
export function decodeSignature(signature) {
  if (signature === NO_SIGNATURE) return "none";
  if (!isString(signature) || !signature.startsWith(GOOGLE_SIG_PREFIX)) return null;
  const payload = signature.slice(GOOGLE_SIG_PREFIX.length);
  if (!BASE64URL.test(payload)) return null;
  let carried;
  try {
    carried = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isObject(carried) || (carried.on !== "call" && carried.on !== "end") || !isString(carried.sig) || !carried.sig) return null;
  return { on: carried.on, sig: carried.sig };
}

// ---------------------------------------------------------------------------------------------
// Tool ids (spec 7 "Tool ids"): Google's `call_<digits>` <-> toolu_gg_<base64url>; a call Google
// sent without an id gets toolu_ggn_<16 hex>. Every other id goes to Google unchanged.

export function toolIdFromGoogle(id) {
  if (isString(id) && id) return TOOL_ID_PREFIX + Buffer.from(id, "utf8").toString("base64url");
  return NO_ID_PREFIX + randomBytes(8).toString("hex");
}

export function toolIdToGoogle(id) {
  if (!isString(id) || !id.startsWith(TOOL_ID_PREFIX)) return id;
  const payload = id.slice(TOOL_ID_PREFIX.length);
  if (!BASE64URL.test(payload)) return id;
  const raw = Buffer.from(payload, "base64url").toString("utf8");
  // Only an exact round trip counts, so an id that merely looks encoded is never rewritten.
  return raw && toolIdFromGoogle(raw) === id ? raw : id;
}

// ---------------------------------------------------------------------------------------------
// Schemas go raw in parametersJsonSchema (#10). The one rejected form is `$id` beside a `#/$defs`
// `$ref`, so the `$id` keyword is removed from every schema object. Under the keywords whose keys
// are names (a property may be called `$id`) every value is a schema; the values of the data
// keywords are data and are copied as they are.

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const DATA_KEYWORDS = new Set(["const", "enum", "default", "examples"]);

// A JSON key named __proto__ stays an own key of the copy.
function put(target, key, value) {
  if (key === "__proto__") Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
}

function copyData(value) {
  if (Array.isArray(value)) return value.map(copyData);
  if (!isObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) put(out, key, copyData(value[key]));
  return out;
}

function copySchema(node) {
  if (Array.isArray(node)) return node.map(copySchema);
  if (!isObject(node)) return node;
  const out = {};
  for (const key of Object.keys(node)) {
    if (key === "$id") continue;
    const value = node[key];
    if (DATA_KEYWORDS.has(key)) put(out, key, copyData(value));
    else if (SCHEMA_MAPS.has(key) && isObject(value)) {
      const named = {};
      for (const name of Object.keys(value)) put(named, name, copySchema(value[name]));
      put(out, key, named);
    } else put(out, key, copySchema(value));
  }
  return out;
}

export const stripSchemaIds = (schema) => copySchema(schema);

// ---------------------------------------------------------------------------------------------
// Tool names (#10): Google allows [A-Za-z_][A-Za-z0-9_.:-]{0,127}. Valid names are kept and
// reserved first; any other is mapped (other characters become `_`, a `_` in front when the first
// character is not a letter or `_`, cut to 128, a collision numbered _2, _3, ...). The order of
// `names` fixes the map, so the same request always maps the same way. Upstream's names already
// fit, so the map is normally the identity.

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const NAME_MAX = 128;

export function googleToolNames(names) {
  const list = [];
  const seen = new Set();
  for (const raw of Array.isArray(names) ? names : []) {
    const name = String(raw ?? "");
    if (!seen.has(name)) { seen.add(name); list.push(name); }
  }
  const used = new Set(list.filter((name) => VALID_NAME.test(name)));
  const toGoogle = new Map(), fromGoogle = new Map();
  for (const name of list) {
    let mapped = name;
    if (!VALID_NAME.test(name)) {
      let base = name.replace(/[^A-Za-z0-9_.:-]/g, "_");
      if (!/^[A-Za-z_]/.test(base)) base = "_" + base;
      base = base.slice(0, NAME_MAX);
      mapped = base;
      for (let n = 2; used.has(mapped); n++) {
        const suffix = `_${n}`;
        mapped = base.slice(0, NAME_MAX - suffix.length) + suffix;
      }
      used.add(mapped);
    }
    toGoogle.set(name, mapped);
    fromGoogle.set(mapped, name);
  }
  return { toGoogle, fromGoogle };
}

// The fromGoogle map of the request built for a ctx, for the stream decoder of the same ctx (the
// fetch hands one ctx object to buildRequest and to decoder).
const nameMaps = new WeakMap();
export const nameMapFor = (ctx) => (isObject(ctx) ? nameMaps.get(ctx) : undefined);

// ---------------------------------------------------------------------------------------------
// History.

// What the translator itself leaves out, named once in ctx.report.dropped.
function reportDropped(report, name) {
  const dropped = report?.dropped;
  if (Array.isArray(dropped)) { if (!dropped.includes(name)) dropped.push(name); }
  else if (dropped instanceof Set) dropped.add(name);
}

const blocksOf = (content) => (isString(content) ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter(isObject) : []);
const textOf = (block) => (isString(block.text) ? block.text : "");
const base64Of = (block) => (isObject(block.source) && block.source.type === "base64" && isString(block.source.data) ? block.source : null);

// An image or PDF as inlineData (#32), or null when it can't go (flag off: reported; no base64
// source: the seam has already reported it).
function mediaPart(block, entry, report) {
  const image = block.type === "image";
  if (!(image ? entry.imageInput : entry.pdfInput)) { reportDropped(report, image ? "image:flag-off" : "document:flag-off"); return null; }
  const source = base64Of(block);
  if (!source) return null;
  const mimeType = isString(source.media_type) && source.media_type ? source.media_type : image ? null : "application/pdf";
  if (!mimeType) { reportDropped(report, "image:no-media-type"); return null; }
  return { inlineData: { mimeType, data: source.data } };
}

// Audio and video a Read returned (meow-gemini-media.js). gemini-cli sends read_file's audio and
// video on this route as a user turn of their own after the function responses, never inside one,
// and so does this: each one sent adds a label and its inlineData to `injected`, the turn that
// follows the results (toContents). One that is not sent leaves a note among the results instead:
// the model does not take its kind (carryMedia has normally turned it to text already), or newer
// media filled the request's budget (`sent`, from buildGeminiRequest).
function avParts(blocks, { entry, report, sent }, notes, injected) {
  for (const block of blocks.filter(isMediaBlock)) {
    const source = base64Of(block);
    if (!source || !isString(source.media_type)) { reportDropped(report, "meow_media:no-source"); continue; }
    if (!(block.kind === "video" ? entry.videoInput : block.kind === "audio" && entry.audioInput)) {
      reportDropped(report, "meow_media:flag-off");
      notes.push({ text: mediaLeftOut(block, "model") });
    } else if (!sent?.has(block)) {
      reportDropped(report, "meow_media:budget");
      notes.push({ text: mediaLeftOut(block, "budget") });
    } else {
      injected.push({ text: `${block.kind === "video" ? "Video" : "Audio"} file ${block.path}:` }, { inlineData: { mimeType: source.media_type, data: source.data } });
    }
  }
}

// A tool result's text: its text parts joined with "\n".
const resultText = (block) => (isString(block.content) ? block.content : blocksOf(block.content).filter((b) => b.type === "text").map(textOf).join("\n"));

// One assistant message's parts, in block order. Thinking is never sent as a thought part: a
// Google carrier puts its signature back where it arrived (on: "call" on the next functionCall,
// on: "end" as a trailing empty text part), and any other thinking is dropped. The first call of
// the message that still has no signature (history from another provider, or from before a
// compaction or model switch) gets the skip value. Each call is recorded in `calls` for the
// responses that follow.
function modelParts(content, { replay, nameOf, calls }) {
  const parts = [];
  let carried = null, first = true;
  for (const block of blocksOf(content)) {
    if (block.type === "thinking") {
      const carrier = decodeSignature(block.signature);
      if (!isObject(carrier)) continue;
      if (carrier.on === "call") carried = carrier.sig;
      else parts.push({ thoughtSignature: carrier.sig, text: "" });
    } else if (block.type === "text") {
      if (textOf(block)) parts.push({ text: textOf(block) });
    } else if (block.type === "tool_use") {
      const call = {};
      const id = isString(block.id) ? toolIdToGoogle(block.id) : "";
      if (id) call.id = id;
      call.name = nameOf(block.name);
      call.args = isObject(block.input) ? block.input : {};
      const signature = replay?.skipSignatures ? SKIP_SIGNATURE : carried ?? (first ? SKIP_SIGNATURE : null);
      carried = null;
      first = false;
      parts.push(signature === null ? { functionCall: call } : { thoughtSignature: signature, functionCall: call });
      calls.push({ useId: block.id, id: call.id, name: call.name });
    }
  }
  return parts;
}

const responsePart = (call, response) => {
  const functionResponse = {};
  if (call.id) functionResponse.id = call.id;
  functionResponse.name = call.name;
  functionResponse.response = response;
  return { functionResponse };
};

// The parts of a run of user messages that follows a model turn whose calls are `calls`: every
// function response of the run first (in message order, each message's in its order), then, per
// message, the results' images and the text of results whose call is not in that model turn,
// then the message's own parts. Live test #25 shows responses followed by text, never text
// between responses, so a run of several messages keeps that shape too. A call no message
// answers gets the fixed error in its place among the responses: before the first response to a
// later call.
function userRunParts(messages, calls, { entry, report, sent, injected = [] }) {
  const at = new Map();
  calls.forEach((call, i) => { if (!at.has(call.useId)) at.set(call.useId, i); });
  const answered = new Set();
  for (const message of messages) {
    for (const block of blocksOf(message.content)) {
      if (block.type === "tool_result" && at.has(block.tool_use_id)) answered.add(block.tool_use_id);
    }
  }
  const missing = calls.map((call, i) => ({ call, i })).filter(({ call, i }) => at.get(call.useId) === i && !answered.has(call.useId));

  const responses = [], rest = [];
  const consumed = new Set();
  for (const message of messages) {
    const after = [], own = [];
    for (const block of blocksOf(message.content)) {
      if (block.type === "tool_result") {
        const text = resultText(block);
        const media = blocksOf(block.content).filter((b) => b.type === "image").map((b) => mediaPart(b, entry, report)).filter(Boolean);
        const i = at.get(block.tool_use_id);
        if (i !== undefined && !consumed.has(block.tool_use_id)) {
          consumed.add(block.tool_use_id);
          responses.push({ i, part: responsePart(calls[i], block.is_error === true ? { error: text } : { output: text }) });
        } else {
          after.push({ text: `Tool result (${block.tool_use_id}): ${text}` });
        }
        after.push(...media);
        avParts(blocksOf(block.content), { entry, report, sent }, after, injected);
      } else if (block.type === "text") {
        if (textOf(block)) own.push({ text: textOf(block) });
      } else if (isMediaBlock(block)) {
        avParts([block], { entry, report, sent }, own, injected);
      } else if (block.type === "image" || block.type === "document") {
        const part = mediaPart(block, entry, report);
        if (part) own.push(part);
      }
    }
    rest.push(...after, ...own);
  }
  for (const { call, i } of missing) {
    const entryAt = { i, part: responsePart(call, { error: NO_RESULT }) };
    const before = responses.findIndex((r) => r.i > i);
    if (before < 0) responses.push(entryAt); else responses.splice(before, 0, entryAt);
  }
  return [...responses.map((r) => r.part), ...rest];
}

// Output-limit recovery resends a conversation that ends on the partial reply; Google would take
// that as a finished turn, so it becomes a user note. Only its text survives.
const continueNote = (message) => ({
  role: "user",
  content: [{ type: "text", text: CONTINUE_PREFIX + blocksOf(message.content).filter((b) => b.type === "text").map(textOf).join("\n") }],
});

// messages -> contents: roles user and model, consecutive same-role messages in one turn,
// contents ending on a user turn, every call answered.
function toContents(messages, { entry, replay, report, nameOf, sent }) {
  const list = messages.filter((m) => m.role === "user" || m.role === "assistant");
  if (list.length && list.at(-1).role === "assistant") list.push(continueNote(list.pop()));
  const runs = [];
  for (const message of list) {
    const role = message.role === "assistant" ? "model" : "user";
    if (runs.at(-1)?.role === role) runs.at(-1).messages.push(message);
    else runs.push({ role, messages: [message] });
  }
  const contents = [];
  let calls = [], lastModel = []; // the assistant messages of the last model turn
  for (const run of runs) {
    let parts;
    const injected = [];
    if (run.role === "model") {
      calls = [];
      parts = run.messages.flatMap((m) => modelParts(m.content, { replay, nameOf, calls }));
    } else {
      parts = userRunParts(run.messages, calls, { entry, report, sent, injected });
      calls = [];
    }
    // Media a Read returned: the results' turn, a fixed model turn, then a user turn of the media.
    if (injected.length) {
      const user = (more) => (contents.at(-1)?.role === "user" ? contents.at(-1).parts.push(...more) : contents.push({ role: "user", parts: more }));
      if (parts.length) {
        user(parts);
        contents.push({ role: "model", parts: [{ text: MEDIA_ACK }] });
      }
      user(injected);
      continue;
    }
    if (!parts.length) continue;
    // A run that gave no parts leaves its neighbours side by side: they make one turn.
    const merged = contents.at(-1)?.role === run.role;
    if (merged) contents.at(-1).parts.push(...parts);
    else contents.push({ role: run.role, parts });
    if (run.role === "model") lastModel = merged ? [...lastModel, ...run.messages] : [...run.messages];
  }
  // The user messages after the last model turn all gave nothing (only an image with the flag
  // off, only empty text): that turn is folded into a "continue from:" note like a trailing
  // assistant message, so contents still end on a user turn. Such a turn has no calls (an
  // unanswered call always gets its fixed error in the user turn after it). On this rare path the
  // fold costs one partial cache miss: the prefix up to the turn before the note is still read
  // from the cache, the folded turn and everything after it is not.
  if (contents.at(-1)?.role === "model") {
    contents.pop();
    const note = { text: CONTINUE_PREFIX + lastModel.flatMap((m) => blocksOf(m.content)).filter((b) => b.type === "text").map(textOf).join("\n") };
    if (contents.at(-1)?.role === "user") contents.at(-1).parts.push(note);
    else contents.push({ role: "user", parts: [note] });
  }
  return contents;
}

// ---------------------------------------------------------------------------------------------
// The request.

export function buildGeminiRequest(request, ctx) {
  const r = isObject(request) ? request : {};
  const c = isObject(ctx) ? ctx : {};
  const entry = isObject(c.entry) ? c.entry : registryEntry(c.model);
  // Without an entry there is no wire id and no output limit to send.
  if (!isObject(entry)) throw new Error(`meow-gemini-wire: no registry entry for "${String(c.model)}", so no request can be built for it`);
  const messages = (Array.isArray(r.messages) ? r.messages : []).filter(isObject);
  const tools = (Array.isArray(r.tools) ? r.tools : []).filter(isObject);

  // One map over the tools, then every name in history, in that order (spec 7: history names go
  // through the same map, a name missing from the current tools by the same rule).
  const historyNames = messages.filter((m) => m.role === "assistant").flatMap((m) => blocksOf(m.content).filter((b) => b.type === "tool_use").map((b) => b.name));
  const { toGoogle, fromGoogle } = googleToolNames([...tools.map((t) => t.name), ...historyNames]);
  nameMaps.set(c, fromGoogle);
  const nameOf = (name) => toGoogle.get(String(name ?? ""));

  const sent = sendableMedia(messages, entry);
  const contents = toContents(messages, { entry, replay: c.replay, report: c.report, nameOf, sent });

  // The system text goes first in the first user turn (owner decision, spec 7); the billing line
  // never goes, even if one got past the seam. With no system text, a history that starts on an
  // assistant message still starts on a model turn: upstream never sends one, and no user turn is
  // made up for it.
  const system = blocksOf(r.system).filter((b) => b.type === "text" && !textOf(b).startsWith(BILLING_PREFIX)).map(textOf).join("\n\n");
  if (system) {
    const part = { text: SYSTEM_OPEN + system + SYSTEM_CLOSE };
    if (contents[0]?.role === "user") contents[0].parts.unshift(part);
    else contents.unshift({ role: "user", parts: [part] });
  }

  const out = { contents };
  if (system) out.systemInstruction = { role: "user", parts: [{ text: SYSTEM_POINTER }] };
  // toolConfig is ignored by Google (#33), so it is never sent: `none` sends no tools.
  if (tools.length && r.tool_choice?.type !== "none") {
    out.tools = [{
      functionDeclarations: tools.map((tool) => {
        const declaration = { name: nameOf(tool.name) };
        if (isString(tool.description)) declaration.description = tool.description;
        if (tool.input_schema !== undefined) declaration.parametersJsonSchema = stripSchemaIds(tool.input_schema);
        return declaration;
      }),
    }];
  }
  // A request that will be sent (it has a token) needs the link's project; count_tokens, which
  // sends nothing and has no token, is measured without one (controller ruling 125).
  const project = isObject(c.wire) && isString(c.wire.project) && c.wire.project !== "" ? c.wire.project : undefined;
  if (isString(c.token) && c.token !== "" && project === undefined) {
    throw new Error("meow-gemini-wire: the Google link has no Code Assist project, so no request can be sent; run /gemini login");
  }
  const { model, thinkingLevel } = wireModel(entry, c.effort);
  const generationConfig = {};
  const stops = Array.isArray(r.stop_sequences) ? r.stop_sequences.filter(isString) : [];
  if (stops.length) generationConfig.stopSequences = stops;
  // Always the model's max output, never upstream's max_tokens: it counts thoughts too (#29).
  generationConfig.maxOutputTokens = entry.maxOutput;
  generationConfig.thinkingConfig = thinkingLevel ? { includeThoughts: true, thinkingLevel } : { includeThoughts: true };
  out.generationConfig = generationConfig;

  const body = JSON.stringify({ project, model, request: out });
  const built = { url: geminiBaseUrl() + GENERATE_PATH, headers: geminiHeaders(c.token ?? ""), body };
  // With media, the provider fetch's estimate counts each at its tokens, not its base64's length.
  if (sent.size) {
    const media = [...sent];
    built.estimate = estimateTokens(body.slice(0, Math.max(0, body.length - media.reduce((n, b) => n + b.source.data.length, 0)))) + media.reduce((n, b) => n + mediaBlockTokens(b), 0);
  }
  return built;
}

// The media blocks this request sends: the newest first, while their bytes stay within
// REQUEST_MEDIA_BUDGET (one that alone is over it is still sent when it is the newest). A fixed
// function of the messages, so the same history always sends the same media.
function sendableMedia(messages, entry) {
  const all = [];
  for (const message of messages) {
    for (const block of blocksOf(message.content)) {
      if (isMediaBlock(block)) all.push(block);
      else if (block.type === "tool_result") all.push(...blocksOf(block.content).filter(isMediaBlock));
    }
  }
  const sent = new Set();
  let bytes = 0;
  for (const block of all.reverse()) {
    if (!base64Of(block) || !(block.kind === "video" ? entry.videoInput : block.kind === "audio" && entry.audioInput)) continue;
    bytes += mediaBlockBytes(block);
    if (sent.size && bytes > REQUEST_MEDIA_BUDGET) break;
    sent.add(block);
  }
  return sent;
}

// =============================================================================================
// The response half (spec 7 "Stream", "Thought signatures", "Usage"; spec 11): Code Assist's SSE
// stream into the seam's provider events, and Google's error replies into provider failures.

// Safety, recitation and filter stops are skipped stops, never refusals (spec 11 "Skipped stops",
// the owner's rule: none is shown before the 5th in a row). A finish reason Google adds later
// that names one of them is skipped too, rather than retried and surfaced.
export const GEMINI_SKIP_REASONS = Object.freeze([
  "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION",
]);
const SKIP_LIKE = /SAFETY|RECITATION|PROHIBITED|BLOCKLIST|SPII/;

const count = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

// Usage (#27): promptTokenCount includes the cached tokens, and a field that is 0 is omitted.
function mapUsage(usage) {
  const u = isObject(usage) ? usage : {};
  const prompt = count(u.promptTokenCount), cached = count(u.cachedContentTokenCount);
  return {
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: count(u.candidatesTokenCount) + count(u.thoughtsTokenCount),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

const MAX_TEXT = 300;
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);
const OVERFLOW = /input token count \(?(\d+)\)? exceeds the maximum number of tokens allowed \(?(\d+)\)?/i;
const RPC = "type.googleapis.com/google.rpc.";
const NOT_FOUND_TEXT = "Google does not serve this model at this effort on this account (404). /gemini models --refresh updates the list.";
const EXHAUSTED_TEXT =
  "Google answered 429 RESOURCE_EXHAUSTED with no retry delay: the plan's quota is spent, or Google refused the request's content. /gemini status shows the quota.";
const SUBSCRIPTION_TEXT = "Google refused the Antigravity plan request (SUBSCRIPTION_REQUIRED): ";

function headerOf(headers, name) {
  try {
    if (headers && typeof headers.get === "function") return headers.get(name);
    if (isObject(headers)) return headers[name] ?? null;
  } catch {}
  return null;
}

// A stated delay: a RetryInfo detail ("3.5s") first, else Retry-After in seconds; else null.
function retryDelayMs(error, headers) {
  for (const detail of Array.isArray(error.details) ? error.details : []) {
    if (!isObject(detail) || detail["@type"] !== RPC + "RetryInfo" || !isString(detail.retryDelay)) continue;
    const m = /^\s*(\d+(?:\.\d+)?)s\s*$/.exec(detail.retryDelay);
    if (m) return Math.round(Number(m[1]) * 1000);
  }
  const value = headerOf(headers, "retry-after");
  if (isString(value) && /^\s*\d+(\.\d+)?\s*$/.test(value)) return Math.round(Number(value) * 1000);
  return null;
}

const errorInfoReason = (error) =>
  (Array.isArray(error.details) ? error.details : []).find((d) => isObject(d) && d["@type"] === RPC + "ErrorInfo" && isString(d.reason))?.reason ?? null;

// error: Google's { code, message, status, details }. status is the HTTP status, or the error's
// code inside a stream. Every failure keeps Google's status name as `type` (ruling 10: the fetch
// logs the first replay rejection, overflow and unnamed 400 with it).
function failureOf(error, { status, headers }) {
  const name = isString(error.status) && error.status ? error.status : null;
  const text = isString(error.message) && error.message.trim() ? error.message.trim() : Number.isInteger(status) ? `HTTP ${status}` : "Google ended the response with an error";
  const base = (kind, extra = {}) => {
    const failure = { kind };
    if (status !== undefined) failure.status = status;
    if (name) { failure.code = name; failure.type = name; }
    failure.message = text;
    return Object.assign(failure, extra);
  };

  if (status === 401) return base("auth");
  if (status === 403 && /terms of service/i.test(text) && /disabled/i.test(text)) return base("disabled");
  if (status === 403 && errorInfoReason(error) === "SUBSCRIPTION_REQUIRED") return base("terminal", { code: "SUBSCRIPTION_REQUIRED", message: SUBSCRIPTION_TEXT + text });
  if (status === 404) return base("terminal", { code: "NOT_FOUND", message: NOT_FOUND_TEXT });
  if (status === 429) {
    const delay = retryDelayMs(error, headers);
    if (delay !== null) return base("retryable", { retryAfterMs: delay });
    if (!name || name === "RESOURCE_EXHAUSTED") return base("terminal", { code: "RESOURCE_EXHAUSTED", message: EXHAUSTED_TEXT });
    return base("terminal");
  }
  if (status === 400 && text.includes("missing a thought_signature")) return base("replay_rejected", { code: "missing_thought_signature" });
  if (status === 400) {
    const m = OVERFLOW.exec(text);
    if (m) return base("overflow", { tokens: Number(m[1]), limit: Number(m[2]) });
  }
  if (RETRYABLE_STATUSES.has(status)) {
    const delay = retryDelayMs(error, headers);
    return base("retryable", delay === null ? {} : { retryAfterMs: delay });
  }
  return base("terminal");
}

// The error object of a parsed body: { error } or, as Google sometimes sends it, [{ error }].
function errorOf(body) {
  const one = Array.isArray(body) && body.length === 1 ? body[0] : body;
  return isObject(one) && isObject(one.error) ? one.error : null;
}

// An error reply before the stream (Code Assist sends it as text/event-stream with a JSON body).
export function classifyGeminiError({ status, headers, text } = {}) {
  const raw = isString(text) ? text : "";
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {}
  return failureOf(errorOf(body) ?? { message: raw.trim().slice(0, MAX_TEXT) }, { status, headers });
}

const UNREADABLE = "Google sent an unreadable stream chunk";

// The SSE framing: events end on a blank line; LF, CRLF or CR end a line; `data:` lines are
// joined with LF; comments and other fields are ignored.
function sseReader(onData) {
  let buffer = "", data = [];
  const dispatch = () => {
    const out = data.length ? onData(data.join("\n")) : [];
    data = [];
    return out;
  };
  const line = (text) => {
    if (text === "") return dispatch();
    const colon = text.indexOf(":");
    if (colon === 0) return [];
    const field = colon < 0 ? text : text.slice(0, colon);
    if (field === "data") data.push(colon < 0 ? "" : text.slice(colon + 1).replace(/^ /, ""));
    return [];
  };
  return {
    push(text) {
      buffer += text;
      const out = [], re = /\r\n|\r|\n/g;
      let pos = 0, m;
      while ((m = re.exec(buffer))) {
        // A CR at the very end may be the first half of a CRLF.
        if (m[0] === "\r" && m.index === buffer.length - 1) break;
        out.push(...line(buffer.slice(pos, m.index)));
        pos = re.lastIndex;
      }
      buffer = buffer.slice(pos);
      return out;
    },
    end() {
      const out = [];
      if (buffer !== "") out.push(...line(buffer.replace(/\r$/, "")));
      buffer = "";
      out.push(...dispatch());
      return out;
    },
  };
}

// Code Assist SSE -> provider events. Block indices are local to this response, counted from 0
// in the order the blocks start. Google sends each part whole, so the only state that spans
// chunks is the open thinking or text block, the held signature and the last usage. One
// signature per response goes out, and the first call owns it: its own signature, else the one
// held from an earlier part (dropped when the call brings its own). A response with no call puts
// the held one in an `on: "end"` carrier, so no carrier ever follows a tool_use. The finish goes out as soon as a
// finish reason arrives (the fetch reads no further); nothing is decoded after it or a failure.
export function geminiDecoder(ctx) {
  const names = nameMapFor(ctx);
  let next = 0, done = false, held = null, produced = false, hadCall = false, usage = null;
  let thinking = null, text = null; // the open block's index, or null

  const start = (block) => ({ type: "content_block_start", index: next++, content_block: block });
  const delta = (index, d) => ({ type: "content_block_delta", index, delta: d });
  const stop = (index) => ({ type: "content_block_stop", index });
  const thinkingBlock = () => ({ type: "thinking", thinking: "", signature: "" });

  const sigOf = (part) => (isString(part.thoughtSignature) && part.thoughtSignature ? part.thoughtSignature : null);
  // A signature on a part that is not a call: the first one is held until the first call or the
  // finish; any after it, and any once a call has come, is dropped.
  const hold = (part) => {
    const sig = sigOf(part);
    if (sig !== null && held === null && !hadCall) held = sig;
  };
  const closeThinking = (signature) => {
    if (thinking === null) return [];
    const index = thinking;
    thinking = null;
    return [delta(index, { type: "signature_delta", signature }), stop(index)];
  };
  const closeText = () => {
    if (text === null) return [];
    const index = text;
    text = null;
    return [stop(index)];
  };

  function onThought(part) {
    hold(part);
    if (!isString(part.text) || !part.text) return [];
    const out = closeText();
    if (thinking === null) {
      out.push(start(thinkingBlock()));
      thinking = out.at(-1).index;
    }
    out.push(delta(thinking, { type: "thinking_delta", thinking: part.text }));
    return out;
  }

  function onCall(part) {
    const call = part.functionCall;
    // Only the first call carries a signature (in a parallel pair Google signs only the first).
    const sig = hadCall ? null : sigOf(part) ?? held;
    held = null;
    const out = closeText();
    if (sig !== null) {
      const carrier = encodeSignature({ on: "call", sig });
      if (thinking === null) {
        const opened = start(thinkingBlock());
        out.push(opened, delta(opened.index, { type: "signature_delta", signature: carrier }), stop(opened.index));
      } else {
        out.push(...closeThinking(carrier));
      }
    } else {
      out.push(...closeThinking(NO_SIGNATURE));
    }
    const name = isString(call.name) ? call.name : "";
    const opened = start({ type: "tool_use", id: toolIdFromGoogle(call.id), name: names?.get(name) ?? name, input: {} });
    out.push(opened, delta(opened.index, { type: "input_json_delta", partial_json: JSON.stringify(isObject(call.args) ? call.args : {}) }), stop(opened.index));
    produced = hadCall = true;
    return out;
  }

  function onText(part) {
    hold(part);
    if (!isString(part.text) || !part.text) return [];
    const out = closeThinking(NO_SIGNATURE);
    if (text === null) {
      out.push(start({ type: "text", text: "" }));
      text = out.at(-1).index;
    }
    out.push(delta(text, { type: "text_delta", text: part.text }));
    produced = true;
    return out;
  }

  function stopOf(reason) {
    if (reason === "STOP") return { kind: hadCall ? "tool_use" : "end_turn" };
    if (reason === "MAX_TOKENS") return { kind: "max_tokens" };
    if (GEMINI_SKIP_REASONS.includes(reason) || SKIP_LIKE.test(reason)) return { kind: "skip", reason };
    return { kind: "retry_once", reason };
  }

  function finish(stopped) {
    done = true;
    const out = [...closeThinking(NO_SIGNATURE), ...closeText()];
    if (held !== null && produced && !hadCall) {
      const opened = start(thinkingBlock());
      out.push(opened, delta(opened.index, { type: "signature_delta", signature: encodeSignature({ on: "end", sig: held }) }), stop(opened.index));
    }
    out.push({ type: "finish", stop: stopped, usage: mapUsage(usage) });
    return out;
  }

  const fail = (failure) => {
    done = true;
    return [{ type: "failure", failure }];
  };

  function onData(data) {
    if (done) return [];
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return fail({ kind: "retryable", message: UNREADABLE });
    }
    if (!isObject(event)) return fail({ kind: "retryable", message: UNREADABLE });
    const error = isObject(event.error) ? event.error : isObject(event.response) && isObject(event.response.error) ? event.response.error : null;
    if (error) return fail(failureOf(error, { status: Number.isInteger(error.code) ? error.code : undefined }));
    const response = isObject(event.response) ? event.response : event;
    if (isObject(response.usageMetadata)) usage = response.usageMetadata;

    const out = [];
    const candidates = Array.isArray(response.candidates) ? response.candidates.filter(isObject) : [];
    const candidate = candidates[0];
    const parts = isObject(candidate?.content) && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      if (!isObject(part)) continue;
      if (part.thought === true) out.push(...onThought(part));
      else if (isObject(part.functionCall)) out.push(...onCall(part));
      else if (isString(part.text) || isString(part.thoughtSignature)) out.push(...onText(part));
    }

    // A candidate's finish reason, else a blocked prompt: no candidate finished (there are usually
    // none) and a blockReason came.
    const reason = candidates.map((c) => c.finishReason).filter((r) => isString(r) && r).at(-1);
    if (reason) out.push(...finish(stopOf(reason)));
    else if (isObject(response.promptFeedback) && isString(response.promptFeedback.blockReason) && response.promptFeedback.blockReason) {
      out.push(...finish({ kind: "skip", reason: `blockReason: ${response.promptFeedback.blockReason}` }));
    }
    return out;
  }

  const reader = sseReader(onData);
  return { push: (chunk) => reader.push(isString(chunk) ? chunk : ""), end: () => reader.end() };
}

export const geminiTranslator = Object.freeze({ buildRequest: buildGeminiRequest, decoder: geminiDecoder, classifyError: classifyGeminiError });
