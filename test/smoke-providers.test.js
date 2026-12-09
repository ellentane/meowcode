// The offline parts of `bun fork smoke providers` (tools/fork/stages/smoke.js): the stream readers,
// the cache share, the compaction verdict, the argument lists, the test image and the recording
// relay, all against local servers. The live check itself (the installed binary, the real account,
// Codex) is run by hand and is not here; the orchestration is driven here with stand-ins for the
// binary, for Codex and for OpenAI, all local. No test reads the owner's config or token file.
import "./support/openai-env.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { ROWS, seedOpenAI } from "./support/openai-env.js";
import { loadFixture, oaCompleted, oaStream, oaText } from "./support/openai-stream.js";
import {
  PARITY_MARGIN, PARITY_TASK, SMOKE_CAPS, cachedShare, codexArgs, compactionLine, compactionOf, hasSummaryTags, isSummarizeRequest,
  meowcodeArgs, smokeConfigDir, smokeProviders, solidPng, startRelay, textFromStream, usageFromStream,
} from "../tools/fork/stages/smoke.js";

const listen = (server) => new Promise((ok) => server.listen(0, "127.0.0.1", ok));

test("usageFromStream reads response.completed, cached tokens included", () => {
  expect(usageFromStream(loadFixture("1-first-inference").response.stream)).toEqual({ inputTokens: 33, cachedTokens: 0, cacheWriteTokens: 0 });
  expect(usageFromStream(oaStream(oaText("x"), oaCompleted({ input: 13552, cached: 13312, cacheWrite: 200 })))).toEqual({ inputTokens: 13552, cachedTokens: 13312, cacheWriteTokens: 200 });
  expect(usageFromStream(loadFixture("22-context-overflow").response.stream)).toBeNull();
});

test("cachedShare counts each session's requests from the second on", () => {
  const r = (sessionId, inputTokens, cachedTokens) => ({ sessionId, inputTokens, cachedTokens });
  expect(cachedShare([r("a", 10000, 0), r("a", 12000, 9000), r("b", 5000, 0), r("b", 6000, 3000)])).toBe(12000 / 18000);
  expect(cachedShare([r("a", 10000, 0)])).toBeNull();
});

test("codexArgs names the relay as a custom provider and nothing Codex-internal; meowcodeArgs bounds the run", () => {
  const a = codexArgs({ baseUrl: "http://127.0.0.1:9/v1", model: "gpt-6.2-sol", effort: "medium", dir: "/tmp/x", task: "t" });
  expect(a.slice(0, 4)).toEqual(["exec", "--skip-git-repo-check", "-s", "read-only"]);
  expect(a).toContain('model_providers.meowsiwc={ name = "SIWC", base_url = "http://127.0.0.1:9/v1", env_key = "MEOW_SIWC_TOKEN", wire_api = "responses" }');
  expect(a.at(-1)).toBe("t");
  expect(meowcodeArgs("hi", { model: "gpt-6.2-sol" })).toEqual(["-p", "hi", "--model", "gpt-6.2-sol", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--allowedTools", "Read", "--max-turns", "6"]);
});

test("the relay maps paths, drops hop headers both ways and records", async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); res.writeHead(200, { "content-encoding": "identity", "x-kept": "1" }); res.end(loadFixture("1-first-inference").response.stream); });
  await new Promise((ok) => upstream.listen(0, "127.0.0.1", ok));
  let relay;
  try {
    relay = await startRelay({ upstream: `http://127.0.0.1:${upstream.address().port}/v1` });
    const res = await fetch(`${relay.url}/v1/responses`, { method: "POST", headers: { "session-id": "s1", "content-type": "application/json", connection: "keep-alive" }, body: JSON.stringify({ model: "m", reasoning: { effort: "low" }, prompt_cache_key: "s1" }) });
    expect(await res.text()).toBe(loadFixture("1-first-inference").response.stream);
    expect(res.headers.get("content-encoding")).toBeNull(); expect(res.headers.get("x-kept")).toBe("1");
    expect(seen[0].url).toBe("/v1/responses"); expect(seen[0].headers.host).toBe(`127.0.0.1:${upstream.address().port}`); expect(seen[0].headers["session-id"]).toBe("s1");
    // cacheKey, summarizes and summaryTagged extend the brief's record (the compaction check and the key check read them)
    expect(relay.records).toEqual([{ sessionId: "s1", cacheKey: "s1", model: "m", effort: "low", inputTokens: 33, cachedTokens: 0, cacheWriteTokens: 0, status: 200, summarizes: false, summaryTagged: null }]);
  } finally { relay?.close(); upstream.close(); }
});

test("the relay stops at its cap and forwards nothing more", async () => {
  let hits = 0;
  const upstream = http.createServer((req, res) => { hits++; res.end(oaStream(oaText("x"), oaCompleted({ input: 10, cached: 0 }))); });
  await new Promise((ok) => upstream.listen(0, "127.0.0.1", ok));
  let relay;
  try {
    relay = await startRelay({ upstream: `http://127.0.0.1:${upstream.address().port}/v1`, caps: { requests: 2, inputTokens: 1e9 } });
    const post = () => fetch(`${relay.url}/v1/responses`, { method: "POST", headers: { "session-id": "s" }, body: "{}" });
    for (const want of [200, 200, 429, 429]) { const res = await post(); expect(res.status).toBe(want); await res.text(); }
    expect(hits).toBe(2); expect(relay.capped).toBe(true);
  } finally { relay?.close(); upstream.close(); }
});

describe("the relay's other duties", () => {
  const closers = [];
  afterEach(() => { for (const c of closers.splice(0)) c(); });
  const serve = async (handler, caps) => {
    const upstream = http.createServer(handler);
    await listen(upstream);
    const relay = await startRelay({ upstream: `http://127.0.0.1:${upstream.address().port}/v1`, ...(caps ? { caps } : {}) });
    closers.push(() => { relay.close(); upstream.close(); });
    return relay;
  };
  const post = (relay, body, headers = {}) => fetch(`${relay.url}/v1/responses`, { method: "POST", headers: { "session-id": "s", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  test("a gzip reply arrives decoded, and the body goes upstream byte for byte", async () => {
    let got = "";
    const stream = oaStream(oaText("x"), oaCompleted({ input: 7, cached: 3 }));
    const relay = await serve((req, res) => {
      const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => { got = Buffer.concat(chunks).toString("utf8"); res.writeHead(200, { "content-encoding": "gzip" }); res.end(zlib.gzipSync(stream)); });
    });
    const sent = '{"model":"m",  "odd" : "spacing\\u00e9"}';
    const res = await post(relay, sent, { "accept-encoding": "gzip" });
    expect(await res.text()).toBe(stream);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(got).toBe(sent);
    expect(relay.records[0]).toMatchObject({ inputTokens: 7, cachedTokens: 3 });
  });

  test("a non-2xx is relayed, recorded without usage, and only its status and message are printed", async () => {
    const relay = await serve((req, res) => { res.writeHead(400, { "content-type": "application/json", "x-secret-header": "HEADERSECRET" }); res.end(JSON.stringify({ error: { message: "bad thing", code: "x" }, echo: "BODYSECRET" })); });
    const lines = [], real = console.error;
    console.error = (...a) => lines.push(a.join(" "));
    // read to the end: the relay prints and records after the last chunk, which fetch's status does not wait for
    try { const res = await post(relay, { model: "m" }); expect(res.status).toBe(400); await res.text(); } finally { console.error = real; }
    expect(lines).toEqual(["relay: OpenAI answered 400: bad thing"]);
    expect(relay.records[0]).toMatchObject({ status: 400, inputTokens: 0 });
  });

  test("the input-token cap also stops the relay", async () => {
    let hits = 0;
    const relay = await serve((req, res) => { hits++; res.end(oaStream(oaText("x"), oaCompleted({ input: 600 }))); }, { requests: 99, inputTokens: 1000 });
    for (const want of [200, 200, 429]) { const res = await post(relay, {}); expect(res.status).toBe(want); await res.text(); }
    expect(hits).toBe(2); expect(relay.capped).toBe(true);
    expect(SMOKE_CAPS).toEqual({ requests: 40, inputTokens: 600000 });
  });

  test("it serves /v1 only, and a request that is not a POST is not recorded", async () => {
    const relay = await serve((req, res) => res.end("{}"));
    expect((await fetch(`${relay.url}/other`)).status).toBe(404);
    expect((await fetch(`${relay.url}/v1/models`)).status).toBe(200);
    expect(relay.records).toEqual([]);
  });

  test("hop-by-hop request headers and a reply's content-length are dropped", async () => {
    let seen;
    const stream = oaStream(oaText("x"), oaCompleted({ input: 7 }));
    const gz = zlib.gzipSync(stream);
    const relay = await serve((req, res) => {
      seen = req.headers;
      req.resume(); req.on("end", () => { res.writeHead(200, { "content-encoding": "gzip", "content-length": gz.length, "proxy-authenticate": "Basic", "x-kept": "1" }); res.end(gz); });
    });
    const body = '{"model":"m","note":"\u00e9"}';
    const reply = await new Promise((ok, fail) => {
      const req = http.request(`${relay.url}/v1/responses`, { method: "POST", headers: { "session-id": "s", "keep-alive": "timeout=5", "proxy-authorization": "Basic x", te: "trailers", "content-length": Buffer.byteLength(body) } }, (res) => {
        let text = ""; res.setEncoding("utf8"); res.on("data", (c) => { text += c; }); res.on("end", () => ok({ headers: res.headers, text }));
      });
      req.on("error", fail); req.end(body);
    });
    for (const name of ["keep-alive", "proxy-authorization", "te"]) expect(seen[name]).toBeUndefined();
    expect(seen["content-length"]).toBe(String(Buffer.byteLength(body)));
    expect(seen["session-id"]).toBe("s");
    expect(reply.text).toBe(stream);
    expect(reply.headers["content-length"]).toBeUndefined(); expect(reply.headers["content-encoding"]).toBeUndefined();
    expect(reply.headers["proxy-authenticate"]).toBeUndefined(); expect(reply.headers["x-kept"]).toBe("1");
  });

  test("only the session-id header is the session; session_id alone leaves it null", async () => {
    const relay = await serve((req, res) => { req.resume(); req.on("end", () => res.end(oaStream(oaText("x"), oaCompleted({ input: 5 })))); });
    await (await fetch(`${relay.url}/v1/responses`, { method: "POST", headers: { session_id: "s" }, body: JSON.stringify({ prompt_cache_key: "s" }) })).text();
    expect(relay.records[0]).toMatchObject({ sessionId: null, cacheKey: "s" });
  });

  test("a compaction request and its reply are told apart from the rest", async () => {
    const summary = "<analysis>a</analysis><summary>s</summary>";
    const relay = await serve((req, res) => {
      const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => {
        const asked = Buffer.concat(chunks).toString().includes("TEXT ONLY");
        res.end(oaStream(oaText(asked ? summary : "plain"), oaCompleted({ input: 5 })));
      });
    });
    await (await post(relay, { input: "hello" })).text();
    await (await post(relay, { input: "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools." })).text();
    expect(relay.records.map((r) => [r.summarizes, r.summaryTagged])).toEqual([[false, null], [true, true]]);
  });
});

describe("compaction", () => {
  test("hasSummaryTags and isSummarizeRequest", () => {
    expect(hasSummaryTags("<analysis>x</analysis>\n<summary>\n1. y\n</summary>")).toBe(true);
    expect(hasSummaryTags("<analysis>x</analysis> only prose")).toBe(false);
    expect(hasSummaryTags("<summary>unclosed")).toBe(false);
    expect(isSummarizeRequest('{"input":"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools."}')).toBe(true);
    expect(isSummarizeRequest('{"input":"read note.txt"}')).toBe(false);
  });
  test("textFromStream gives the reply text, from the finished parts or else the deltas", () => {
    expect(textFromStream(oaStream(oaText("a <summary>b</summary>")))).toBe("a <summary>b</summary>");
    expect(textFromStream('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"he"}\n\nevent: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"llo"}\n\n')).toBe("hello");
  });
  test("compactionOf counts the summarization requests and judges the first reply's tags", () => {
    const r = (summarizes, summaryTagged) => ({ summarizes, summaryTagged });
    expect(compactionOf([r(false, null), r(true, true)])).toEqual({ requests: 1, tags: "present" });
    expect(compactionOf([r(true, false), r(true, true), r(false, null)])).toEqual({ requests: 2, tags: "absent" });
    expect(compactionOf([r(false, null)])).toEqual({ requests: 0, tags: null });
    expect(compactionOf([r(true, null)])).toEqual({ requests: 1, tags: null });
    expect(compactionOf([])).toEqual({ requests: 0, tags: null });
  });
  test("compactionLine prints the verdict as the smoke reports it", () => {
    const r = (summarizes, summaryTagged) => ({ summarizes, summaryTagged });
    expect(compactionLine([r(true, true)])).toBe("compaction: <summary> tags present, summarization requests 1");
    expect(compactionLine([r(true, false), r(true, true)])).toBe("compaction: <summary> tags absent, summarization requests 2");
    expect(compactionLine([r(false, null)])).toBe("compaction: no summarization request seen");
  });
});

// CRC-32 (the PNG one), written out here so the check does not lean on the code it checks
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
  return (c ^ 0xffffffff) >>> 0;
};

test("solidPng is a valid 32x32 red PNG", () => {
  const png = solidPng(32, [255, 0, 0]);
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [];
  for (let at = 8; at < png.length;) {
    const len = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    expect(png.readUInt32BE(at + 8 + len)).toBe(crc32(png.subarray(at + 4, at + 8 + len)));
    chunks.push([type, data]); at += 12 + len;
  }
  expect(chunks.map(([t]) => t)).toEqual(["IHDR", "IDAT", "IEND"]);
  expect(png.readUInt32BE(png.length - 4)).toBe(0xae426082); // every PNG's IEND chunk ends with this CRC
  expect([chunks[0][1].readUInt32BE(0), chunks[0][1].readUInt32BE(4), chunks[0][1][8], chunks[0][1][9]]).toEqual([32, 32, 8, 2]);
  const raw = zlib.inflateSync(chunks[1][1]);
  expect(raw.length).toBe(32 * (1 + 96));
  expect([...raw.subarray(0, 4)]).toEqual([0, 255, 0, 0]);
  expect(PARITY_MARGIN).toBe(0.05); expect(PARITY_TASK).toContain("a.txt");
});

describe("smokeProviders without a sign-in", () => {
  let dir, saved;
  beforeEach(() => { saved = process.env.CLAUDE_CONFIG_DIR; dir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-smoke-test-")); process.env.CLAUDE_CONFIG_DIR = dir; });
  afterEach(() => { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved; fs.rmSync(dir, { recursive: true, force: true }); });

  test("says OpenAI is skipped and exits 0, starting no relay", async () => {
    const lines = [], real = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    let code;
    try { code = await smokeProviders(["providers", "--skip-codex"]); } finally { console.log = real; }
    expect(code).toBe(0);
    expect(lines).toEqual([`config: ${dir}`, "OpenAI: not signed in, skipped", "Google: not linked, skipped"]);
  });
  // finding 2: from a plain shell (no CLAUDE_CONFIG_DIR) the smoke reads Meowcode's own config, as
  // the installed launcher does, not ~/.claude. Pure: nothing is read from that directory here.
  test("the config dir is CLAUDE_CONFIG_DIR when set, else Meowcode's own", () => {
    expect(smokeConfigDir({})).toBe(path.join(os.homedir(), ".local/share/meowcode/config"));
    expect(smokeConfigDir({ CLAUDE_CONFIG_DIR: "" })).toBe(path.join(os.homedir(), ".local/share/meowcode/config"));
    expect(smokeConfigDir({ CLAUDE_CONFIG_DIR: "/tmp/x" })).toBe("/tmp/x");
    expect(smokeConfigDir()).toBe(dir);
  });
  test("a bad argument is refused with exit 2", async () => {
    const real = console.error; console.error = () => {};
    try { expect(await smokeProviders(["providers", "--bogus"])).toBe(2); expect(await smokeProviders(["providers", "--effort", "wild"])).toBe(2); expect(await smokeProviders(["providers", "--model"])).toBe(2); }
    finally { console.error = real; }
  });
});

// The whole check with stand-ins: a fake `meowcode` and a fake `codex` (bun scripts that post to the
// relay as the real ones would) and a fake OpenAI behind it.
describe("smokeProviders, signed in, against local stand-ins", () => {
  const FAKE_MEOWCODE = `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1];
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ who: "meowcode", args, effort: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? null, nested: process.env.CLAUDECODE ?? null, siwc: process.env.MEOW_SIWC_TOKEN ?? null, config: process.env.CLAUDE_CONFIG_DIR ?? null }) + "\\n");
const session = resume ?? crypto.randomUUID();
const send = async (n, text) => {
  for (let i = 0; i < n; i++) {
    const res = await fetch(process.env.MEOWCODE_OPENAI_API_BASE + "/responses", { method: "POST", headers: process.env.FAKE_UNDERSCORE ? { session_id: session } : { "session-id": process.env.FAKE_BAD_KEY ? "other" : session }, body: JSON.stringify({ model: args[args.indexOf("--model") + 1], prompt_cache_key: session, reasoning: { effort: "medium" }, input: text }) });
    await res.text();
  }
};
const read = (f) => fs.readFileSync(f, "utf8").trim();
let result;
if (prompt === "/compact") { await send(1, "CRITICAL: Respond with TEXT ONLY. summarize"); result = ""; }
else if (prompt.includes("red.png")) { await send(2, "image"); result = "It is red."; }
else if (prompt.startsWith("Read a.txt")) { await send(4, "parity"); result = ["a", "b", "c"].map((f) => read(f + ".txt")).join(" "); }
else { await send(2, "note"); result = read("note.txt"); }
console.log(process.env.FAKE_NO_JSON ? "not json" : JSON.stringify({ type: "result", is_error: false, result, session_id: session }));
`;
  const FAKE_CODEX = `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ who: "codex", args: args.slice(0, 8), tokenOk: process.env.MEOW_SIWC_TOKEN === "at-1" }) + "\\n");
if (process.env.MEOW_SIWC_TOKEN !== "at-1") process.exit(3);
const base = /base_url = "([^"]+)"/.exec(args.join(" "))[1];
const dir = args[args.indexOf("-C") + 1];
for (let i = 0; i < 4; i++) {
  const res = await fetch(base + "/responses", { method: "POST", headers: { session_id: "codex-1", authorization: "Bearer " + process.env.MEOW_SIWC_TOKEN }, body: JSON.stringify({ model: "m", prompt_cache_key: "codex-1", input: "codex" + i + (process.env.FAKE_CODEX_CACHED ?? "") }) });
  await res.text();
}
console.log(["a", "b", "c"].map((f) => fs.readFileSync(dir + "/" + f + ".txt", "utf8").trim()).join(" "));
`;
  let tmp, openai, hits, saved;
  const env = (k, v) => { saved.push([k, process.env[k]]); process.env[k] = v; };
  beforeEach(async () => {
    saved = []; hits = [];
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-smoke-test-"));
    const cfg = path.join(tmp, "config");
    seedOpenAI(cfg);
    env("CLAUDE_CONFIG_DIR", cfg); env("FAKE_LOG", path.join(tmp, "log.jsonl")); env("CLAUDECODE", "1");
    for (const [name, body] of [["meowcode", FAKE_MEOWCODE], ["codex", FAKE_CODEX]]) fs.writeFileSync(path.join(tmp, name), body, { mode: 0o755 });
    // a session's first request is a cold read, the next ones are hits; Codex's hit rate is FAKE_CODEX_RATE
    openai = http.createServer((req, res) => {
      const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        const key = JSON.parse(body).prompt_cache_key;
        const n = hits.filter((k) => k === key).length; hits.push(key);
        const rate = key === "codex-1" ? Number(process.env.FAKE_CODEX_RATE ?? 0.9) : 0.9;
        const reply = body.includes("TEXT ONLY") ? "<analysis>a</analysis><summary>s</summary>" : "ok";
        res.end(oaStream(oaText(reply), oaCompleted({ input: 1000, cached: n === 0 ? 0 : Math.round(1000 * rate) })));
      });
    });
    await listen(openai);
  });
  afterEach(() => {
    openai.close();
    for (const [k, v] of saved.reverse()) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const run = async (args, more = {}) => {
    const lines = [], real = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    let code;
    // the OpenAI section only: with no --provider the Google section would run beside it
    const openaiOnly = [args[0], "--provider", "openai", ...args.slice(1)];
    try { code = await smokeProviders(openaiOnly, { bin: path.join(tmp, "meowcode"), codex: path.join(tmp, "codex"), upstream: `http://127.0.0.1:${openai.address().port}/v1`, ...more }); } finally { console.log = real; }
    return { code, out: lines.join("\n") };
  };
  const logged = () => fs.readFileSync(process.env.FAKE_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));

  test("passes: five Meowcode runs, the first-request line, the compaction line, the table and both shares", async () => {
    const { code, out } = await run(["providers", "--effort", "high"]);
    expect(out).toContain("first request: input 1000, cached 0, cache_write 0");
    expect(out).toContain("compaction: <summary> tags present, summarization requests 1");
    expect(out).toMatch(/run {7}requests {2}input {5}cached {4}share\nmeowcode {2}3 {9}3000 {6}2700 {6}90\.0%\ncodex {5}3 {9}3000 {6}2700 {6}90\.0%/);
    expect(out).toContain("meowcode share 90.0%, codex share 90.0%");
    expect(out).toContain("smoke: passed");
    expect(out).not.toContain("FAILED"); expect(out).not.toContain("at-1");
    expect(code).toBe(0);
    const calls = logged();
    expect(calls.map((c) => c.who)).toEqual(["meowcode", "meowcode", "meowcode", "meowcode", "meowcode", "codex"]);
    // the first model on the account's list, the bounds of every run, the effort, and no nesting marker
    expect(calls[0].args).toContain(ROWS[0].id);
    expect(calls[0].args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--max-turns", "6", "--output-format", "json"]));
    expect(calls.slice(0, 5).every((c) => c.effort === "high" && c.nested === null)).toBe(true);
    expect(calls.slice(0, 5).every((c) => c.config === process.env.CLAUDE_CONFIG_DIR)).toBe(true);   // each run gets the config the sign-in was read from
    expect(out.split("\n")[0]).toBe(`config: ${process.env.CLAUDE_CONFIG_DIR}`);
    expect(calls[2].args).toContain("--resume"); expect(calls[3].args).toContain("--resume"); expect(calls[3].args[1]).toBe("/compact");
    expect(calls[5].tokenOk).toBe(true);
  });

  // finding 2: the sign-in is read from the config dir the smoke resolved, and every run gets that dir,
  // whatever CLAUDE_CONFIG_DIR the smoke itself was started with
  test("the sign-in and every Meowcode run use the resolved config dir", async () => {
    const resolved = process.env.CLAUDE_CONFIG_DIR;
    env("CLAUDE_CONFIG_DIR", path.join(tmp, "elsewhere"));                     // no sign-in there
    const { code, out } = await run(["providers", "--skip-codex"], { configDir: resolved });
    expect(code).toBe(0); expect(out.split("\n")[0]).toBe(`config: ${resolved}`);
    expect(logged().map((c) => c.config)).toEqual([resolved, resolved, resolved, resolved]);
  });

  test("--skip-codex leaves the parity check out", async () => {
    const { code, out } = await run(["providers", "--skip-codex", "--model", "gpt-x"]);
    expect(code).toBe(0);
    expect(out).not.toContain("meowcode share");
    expect(logged().map((c) => c.who)).toEqual(["meowcode", "meowcode", "meowcode", "meowcode"]);
    expect(logged()[0].args).toContain("gpt-x");
  });

  test("a share below Codex's by more than the margin fails; a smaller shortfall passes with a note", async () => {
    env("FAKE_CODEX_RATE", "0.97");
    let r = await run(["providers"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAILED: Meowcode's cache share is below Codex's by 7.0 points");
    env("FAKE_CODEX_RATE", "0.93");
    r = await run(["providers"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Meowcode's cache share is below Codex's by 3.0 points (within the margin)");
  });

  test("a request whose session-id differs from its prompt_cache_key fails the run", async () => {
    env("FAKE_BAD_KEY", "1");
    const { code, out } = await run(["providers", "--skip-codex"]);
    expect(code).toBe(1);
    expect(out).toContain("session-id header differed from its prompt_cache_key");
  });

  test("a request that names the session in a session_id header only fails the key check", async () => {
    env("FAKE_UNDERSCORE", "1");
    const { code, out } = await run(["providers", "--skip-codex"]);
    expect(code).toBe(1);
    expect(out).toContain("session-id header differed from its prompt_cache_key (or had none)");
  });

  test("a run with no JSON result says so", async () => {
    env("FAKE_NO_JSON", "1");
    const { code, out } = await run(["providers", "--skip-codex"]);
    expect(code).toBe(1);
    expect(out).toContain("FAILED: no JSON result");
  });

  test("a MEOW_SIWC_TOKEN exported in the shell never reaches Meowcode, only Codex", async () => {
    env("MEOW_SIWC_TOKEN", "shell-token");
    const { code } = await run(["providers"]);
    expect(code).toBe(0);
    const calls = logged();
    expect(calls.filter((c) => c.who === "meowcode").every((c) => c.siwc === null)).toBe(true);
  });
});
