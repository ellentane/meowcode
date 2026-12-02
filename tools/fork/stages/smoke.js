// smoke: `bun fork smoke providers [--model <id>] [--effort <level>] [--skip-codex]`, by hand.
//
// A live check of every signed-in provider (OpenAI now) through a recording relay on 127.0.0.1:
// the installed `meowcode` runs a tool turn, an image, a --resume and a /compact, then, unless
// --skip-codex, the same three-file task goes through Meowcode and through `codex` and the two
// cache shares are compared (spec section 6 (d)). Nothing here runs in the test suite except the
// offline parts: the relay (against local servers), the stream readers, the share arithmetic and
// the argument lists.
//
// The relay records what each request and reply carried and nothing else is kept: it prints no
// header and no body, and on a non-2xx only the status and the provider's `error.message`. The
// token file is read through the store's own reader (readStore/activeRecord) and never written;
// a Codex run gets the access token in its environment only, read after the Meowcode runs so
// that it is the one Meowcode refreshed (the smoke never refreshes a token itself).
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { CURRENT, HOME } from "../lib/store.js";
import { activeRecord, isSignedIn, readStore } from "../../../customize/added/src/meow-openai-auth.js";
import { MODELS_FILE_NAME, readModelCache } from "../../../customize/added/src/meow-openai-models.js";

// The config directory the installed `meowcode` reads (its launcher sets it): CLAUDE_CONFIG_DIR when
// set, else Meowcode's own, as repair.js resolves it. The sign-in is read from it and every Meowcode
// run gets it, so a plain shell checks the sign-in Meowcode really uses.
export const smokeConfigDir = (env = process.env) => env.CLAUDE_CONFIG_DIR || path.join(HOME, "config");

// The whole run's ceiling, Codex included.
export const SMOKE_CAPS = Object.freeze({ requests: 40, inputTokens: 600000 });
export const PARITY_TASK = "Read a.txt, then b.txt, then c.txt, one file at a time, and reply with the three words they hold, joined by spaces.";
export const PARITY_MARGIN = 0.05;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
// What upstream's compaction request starts its prompt with (the one line every variant shares).
const COMPACT_MARK = "CRITICAL: Respond with TEXT ONLY";

// ---- reading a reply --------------------------------------------------------------------------

function eventsOf(text) {
  const out = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    try { out.push(JSON.parse(data)); } catch {}
  }
  return out;
}

const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

// The usage of a stream's `response.completed` (or `response.incomplete`, which carries it too) as
// OpenAI reports it: input_tokens is the raw figure, cached tokens included. null when the stream
// ended any other way (a `response.failed`, no terminal event).
export function usageFromStream(text) {
  const done = eventsOf(text).findLast((e) => e?.type === "response.completed" || e?.type === "response.incomplete");
  const u = done?.response?.usage;
  if (!u || typeof u.input_tokens !== "number") return null;
  return { inputTokens: count(u.input_tokens), cachedTokens: count(u.input_tokens_details?.cached_tokens), cacheWriteTokens: count(u.input_tokens_details?.cache_write_tokens) };
}

// The assistant text of a stream: each finished text part, else the deltas.
export function textFromStream(text) {
  const events = eventsOf(text);
  const done = events.filter((e) => e?.type === "response.output_text.done" && typeof e.text === "string").map((e) => e.text);
  if (done.length) return done.join("");
  return events.filter((e) => e?.type === "response.output_text.delta" && typeof e.delta === "string").map((e) => e.delta).join("");
}

// ---- compaction ----------------------------------------------------------------------------------

export const isSummarizeRequest = (bodyText) => String(bodyText).includes(COMPACT_MARK);
export const hasSummaryTags = (text) => /<summary>[\s\S]*<\/summary>/.test(String(text));

// What the relay saw of a compaction: how many summarization requests were sent, and whether the
// first one's reply held the <summary> block upstream looks for (a reply without it makes upstream
// ask a second time, which the count shows). tags is null with no summarization request, or none
// that was answered.
export function compactionOf(records) {
  const sent = records.filter((r) => r.summarizes);
  const first = sent.find((r) => typeof r.summaryTagged === "boolean");
  return { requests: sent.length, tags: first ? (first.summaryTagged ? "present" : "absent") : null };
}

export function compactionLine(records) {
  const { requests, tags } = compactionOf(records);
  if (requests === 0) return "compaction: no summarization request seen";
  return `compaction: <summary> tags ${tags ?? "unknown"}, summarization requests ${requests}`;
}

// ---- the share -----------------------------------------------------------------------------------

// The requests that count towards a share: per session, every one from its second on. The first
// request of a session is paid in full by design, so it is left out.
export function shareParts(records) {
  const seen = new Set();
  let input = 0, cached = 0, requests = 0;
  for (const r of records) {
    const key = r.sessionId ?? null;
    if (!seen.has(key)) { seen.add(key); continue; }
    requests++; input += r.inputTokens; cached += r.cachedTokens;
  }
  return { requests, input, cached };
}

// Σcached / Σinput over those requests; null with none (or with no input at all).
export function cachedShare(records) {
  const { requests, input, cached } = shareParts(records);
  return requests > 0 && input > 0 ? cached / input : null;
}

// ---- argument lists ------------------------------------------------------------------------------

export function codexArgs({ baseUrl, model, effort, dir, task }) {
  return [
    "exec", "--skip-git-repo-check", "-s", "read-only", "-C", dir, "-m", model,
    "-c", `model_reasoning_effort="${effort}"`,
    "-c", 'model_provider="meowsiwc"',
    "-c", `model_providers.meowsiwc={ name = "SIWC", base_url = "${baseUrl}", env_key = "MEOW_SIWC_TOKEN", wire_api = "responses" }`,
    task,
  ];
}

// No MCP tools, so a run's first request is not the owner's tool list of tens of thousands of tokens.
export function meowcodeArgs(prompt, { model, extra = [] }) {
  return ["-p", prompt, "--model", model, "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--allowedTools", "Read", "--max-turns", "6", ...extra];
}

// ---- the relay -----------------------------------------------------------------------------------

const HOP = new Set(["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);
const hop = (name) => HOP.has(name) || name.startsWith("proxy-");
const dropRequest = (name) => name === "host" || name === "content-length" || hop(name);
const dropReply = (name) => name === "content-encoding" || name === "content-length" || hop(name);

const jsonOr = (text) => { try { return JSON.parse(text); } catch { return null; } };

// The provider's own message and nothing else of a failed reply.
function errorMessage(text) {
  const m = jsonOr(text)?.error?.message;
  return typeof m === "string" ? m.slice(0, 300) : "";
}

// A recording relay: `<url>/v1/<rest>` goes to `<upstream>/<rest>` with the method, the body and the
// headers as they came (minus host, content-length and hop-by-hop ones), and the reply streams back
// decoded. The POSTs are recorded in request order. Past the caps it answers 429 itself and
// forwards nothing.
export async function startRelay({ upstream = "https://api.openai.com/v1", port = 0, caps = SMOKE_CAPS } = {}) {
  const records = [];
  const base = upstream.replace(/\/+$/, "");
  let capped = false;

  const refuse = (res, status, error) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error }));
  };

  async function handle(req, res) {
    const rest = /^\/v1(\/.*)$/.exec(req.url ?? "")?.[1];
    if (!rest) return refuse(res, 404, { code: "smoke_path", message: "the relay serves /v1/ only" });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (records.length >= caps.requests || records.reduce((n, r) => n + r.inputTokens, 0) >= caps.inputTokens) {
      capped = true;
      return refuse(res, 429, { code: "smoke_cap", message: "the smoke check's cap was reached" });
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!dropRequest(k)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
    const post = req.method === "POST";
    let record = null;
    if (post) {
      const text = body.toString("utf8");
      const parsed = jsonOr(text);
      const header = req.headers["session-id"];
      record = {
        sessionId: typeof header === "string" ? header : null,
        cacheKey: typeof parsed?.prompt_cache_key === "string" ? parsed.prompt_cache_key : null,
        model: typeof parsed?.model === "string" ? parsed.model : null,
        effort: typeof parsed?.reasoning?.effort === "string" ? parsed.reasoning.effort : null,
        inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, status: 0,
        summarizes: isSummarizeRequest(text), summaryTagged: null,
      };
      records.push(record);
    }
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });
    let up;
    try {
      up = await fetch(`${base}${rest}`, { method: req.method, headers, body: post || body.length ? body : undefined, signal: abort.signal });
    } catch (e) {
      if (record) record.status = 502;
      console.error(`relay: the provider could not be reached: ${String(e?.message ?? e).slice(0, 200)}`);
      return refuse(res, 502, { code: "smoke_upstream", message: "the provider could not be reached" });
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
      console.error(`relay: OpenAI answered ${up.status}${message ? `: ${message}` : ""}`);
    } else if (record) {
      Object.assign(record, usageFromStream(text) ?? {});
      if (record.summarizes) record.summaryTagged = hasSummaryTags(textFromStream(text));
    }
    res.end();
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) refuse(res, 500, { code: "smoke_relay", message: "the relay failed" }); else res.destroy(); });
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(port, "127.0.0.1", ok); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    records,
    get capped() { return capped; },
    close() { server.close(); server.closeAllConnections?.(); },
  };
}

// ---- fixtures of the runs ------------------------------------------------------------------------

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };

// A size x size PNG of one colour (RGB, 8 bits).
export function solidPng(size, [r, g, b]) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, "latin1");
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x++) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const word = () => `${["amber", "birch", "cedar", "dune", "ember", "fjord"][crypto.randomInt(6)]}${crypto.randomBytes(3).toString("hex")}`;

// ---- running the binaries ----------------------------------------------------------------------

// The environment of a run: the caller's, without the markers of a Meowcode session this might be
// started from (they would make the child think it is nested) and without MEOW_SIWC_TOKEN (only
// Codex gets that), plus `extra`.
function envFor(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE") delete env[k];
  delete env.MEOW_SIWC_TOKEN;
  return { ...env, ...extra };
}

function runBinary(cmd, args, { cwd, env }) {
  return new Promise((done) => {
    let out = "", err = "", timedOut = false, settled = false;
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); done({ stdout: out, stderr: err, timedOut, ...r }); } };
    let child;
    try { child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { return done({ status: null, stdout: "", stderr: "", timedOut: false, spawnError: e }); }
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, RUN_TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => finish({ status: null, spawnError: e }));
    child.on("close", (status) => finish({ status }));
  });
}

// The result object of a `--output-format json` run (an object, or an array that ends with one).
function resultOf(stdout) {
  const j = jsonOr(stdout.trim());
  if (Array.isArray(j)) return j.findLast((e) => e?.type === "result") ?? null;
  return j && typeof j === "object" ? j : null;
}

const pct = (share) => (share === null ? "n/a" : `${(share * 100).toFixed(1)}%`);
const keysMatch = (rs) => rs.length > 0 && rs.every((r) => r.sessionId !== null && r.sessionId === r.cacheKey);

// ---- the check -----------------------------------------------------------------------------------

function parseArgs(args) {
  const o = { model: null, effort: "medium", skipCodex: false };
  const rest = args[0] === "providers" ? args.slice(1) : args;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--skip-codex") o.skipCodex = true;
    else if (a === "--model" || a === "--effort") {
      const v = rest[++i];
      if (!v || v.startsWith("--")) throw new Error(`${a} needs a value`);
      if (a === "--model") o.model = v; else o.effort = v;
    } else throw new Error(`unknown argument ${a}`);
  }
  if (!EFFORTS.includes(o.effort)) throw new Error(`--effort is one of ${EFFORTS.join(", ")}`);
  return o;
}

// `bin`, `codex`, `upstream` and `configDir` are the installed build, the Codex command, the
// provider's API base and the config directory (smokeConfigDir); the tests give them local stand-ins.
export async function smokeProviders(args = [], { bin = CURRENT, codex = "codex", upstream, configDir = smokeConfigDir() } = {}) {
  let opts;
  try { opts = parseArgs(args); } catch (e) { console.error(`fork: ${e.message}\nusage: bun fork smoke providers [--model <id>] [--effort <level>] [--skip-codex]`); return 2; }

  const tokenPath = path.join(configDir, "providers", "openai.json");
  console.log(`config: ${configDir}`);
  const store = readStore(tokenPath);
  if (!isSignedIn(store)) {
    console.log("OpenAI: not signed in, skipped");
    return 0;
  }
  const model = opts.model ?? readModelCache(store.active_client_id, path.join(configDir, "providers", MODELS_FILE_NAME))?.rows[0]?.id;
  if (!model) { console.error("fork: OpenAI: no model list is cached yet; pass --model <id>"); return 1; }
  if (!fs.existsSync(bin)) { console.error(`fork: no installed build at ${bin}; install one first (bun fork update <version> --force)`); return 1; }

  let dir, relay;
  let failed = false;
  const fail = (why) => { failed = true; console.log(`  FAILED: ${why}`); };
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-smoke-"));
    relay = await startRelay({ upstream });
    console.log(`OpenAI: model ${model}, effort ${opts.effort}, relay ${relay.url}`);
    const env = envFor({ CLAUDE_CONFIG_DIR: configDir, MEOWCODE_OPENAI_API_BASE: `${relay.url}/v1`, CLAUDE_CODE_EFFORT_LEVEL: opts.effort });
    const meow = async (prompt, extra = [], cwd = dir) => {
      const from = relay.records.length;
      const r = await runBinary(bin, meowcodeArgs(prompt, { model, extra: ["--output-format", "json", ...extra] }), { cwd, env });
      const res = resultOf(r.stdout);
      return { r, res, records: relay.records.slice(from) };
    };
    // a run passes when it ended well, its result holds `want`, and every request kept the cache key
    const judge = (name, run, want) => {
      const { r, res, records } = run;
      const text = typeof res?.result === "string" ? res.result : "";
      console.log(`run ${name}: ${records.length} request(s)`);
      if (r.spawnError) return fail(`could not start ${bin}`);
      if (r.timedOut) return fail("timed out");
      if (!res) return fail(`${r.status !== 0 ? `exit ${r.status}, ` : ""}no JSON result`);
      if (r.status !== 0 || res.is_error) return fail(`exit ${r.status}${text ? `, ${text.slice(0, 300)}` : ""}`);
      if (want && !text.toLowerCase().includes(want)) return fail(`the result did not hold "${want}": ${text.slice(0, 300)}`);
      if (!keysMatch(records)) return fail("a request's session-id header differed from its prompt_cache_key (or had none)");
      console.log("  ok");
    };

    const secret = word();
    fs.writeFileSync(path.join(dir, "note.txt"), `${secret}\n`);
    fs.writeFileSync(path.join(dir, "red.png"), solidPng(32, [255, 0, 0]));
    const one = await meow("Read note.txt and reply with the word it holds, and nothing else.");
    judge("1 (tool turn)", one, secret);
    const first = one.records[0];
    if (first) {
      console.log(`first request: input ${first.inputTokens}, cached ${first.cachedTokens}, cache_write ${first.cacheWriteTokens}`);
      if (first.cacheWriteTokens > 0 && first.inputTokens >= first.cachedTokens + first.cacheWriteTokens)
        console.log("  cache_write is above 0 and input >= cached + cache_write: input_tokens counts the cache writes, so mapUsage should report input_tokens = max(0, input - cached - write) (spec section 6)");
    }
    judge("2 (image)", await meow("Read red.png and name its colour in one word."), "red");
    const sessionId = one.res?.session_id;
    if (typeof sessionId !== "string") fail("run 1 gave no session id, so the resume and the compaction were not run");
    else {
      judge("3 (resume)", await meow("Without reading any file: what word did note.txt hold? Reply with the word only.", ["--resume", sessionId]), secret);
      // `-p` takes a slash command whose command supports non-interactive use, and /compact does
      const compact = await meow("/compact", ["--resume", sessionId]);
      judge("4 (compaction)", compact, null);
      console.log(compactionLine(compact.records));
      if (compactionOf(compact.records).requests === 0) fail("the /compact run sent no summarization request");
    }

    if (!opts.skipCodex) {
      for (const f of ["a", "b", "c"]) fs.writeFileSync(path.join(dir, `${f}.txt`), `${word()}\n`);
      const words = ["a", "b", "c"].map((f) => fs.readFileSync(path.join(dir, `${f}.txt`), "utf8").trim());
      const viaMeow = await meow(PARITY_TASK);
      judge("5 (parity, meowcode)", viaMeow, null);
      if (!words.every((w) => (viaMeow.res?.result ?? "").includes(w))) fail("the parity result did not hold the three words");
      // the token Meowcode left in the store, read through the store's reader; never refreshed here
      const token = activeRecord(readStore(tokenPath))?.access_token;
      const from = relay.records.length;
      let viaCodex = [];
      if (typeof token !== "string" || !token) fail("no access token in the store for Codex");
      else {
        const r = await runBinary(codex, codexArgs({ baseUrl: `${relay.url}/v1`, model, effort: opts.effort, dir, task: PARITY_TASK }), { cwd: dir, env: { ...process.env, MEOW_SIWC_TOKEN: token } });
        viaCodex = relay.records.slice(from);
        console.log(`run 6 (parity, codex): ${viaCodex.length} request(s)`);
        if (r.spawnError) fail("could not start codex (is it on PATH? --skip-codex leaves this check out)");
        else if (r.timedOut) fail("timed out");
        else if (r.status !== 0) fail(`codex exited ${r.status}`);
        else if (!words.every((w) => r.stdout.includes(w))) fail("codex's reply did not hold the three words");
        else console.log("  ok");
      }
      const mine = viaMeow.records;
      // requests, input and cached are those from each session's second request on: the share's own sums
      console.log("run       requests  input     cached    share");
      for (const [name, rs] of [["meowcode", mine], ["codex", viaCodex]]) {
        const p = shareParts(rs);
        console.log(`${name.padEnd(10)}${String(p.requests).padEnd(10)}${String(p.input).padEnd(10)}${String(p.cached).padEnd(10)}${pct(cachedShare(rs))}`);
      }
      const a = cachedShare(mine), b = cachedShare(viaCodex);
      console.log(`meowcode share ${pct(a)}, codex share ${pct(b)}`);
      if (a === null || b === null) fail("a cache share could not be worked out (a run had no second request)");
      else if (a < b - PARITY_MARGIN) fail(`Meowcode's cache share is below Codex's by ${((b - a) * 100).toFixed(1)} points (the margin is ${PARITY_MARGIN * 100})`);
      else if (a < b) console.log(`Meowcode's cache share is below Codex's by ${((b - a) * 100).toFixed(1)} points (within the margin)`);
    }
    if (relay.capped) fail(`the relay reached its cap (${SMOKE_CAPS.requests} requests, ${SMOKE_CAPS.inputTokens} input tokens)`);
  } finally {
    relay?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? "smoke: FAILED" : "smoke: passed");
  return failed ? 1 : 0;
}
