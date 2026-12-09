import "./support/gemini-env.js";
// The offline parts of the Google section of `bun fork smoke providers` (spec section 16): the
// parity verdict, the capped logging relay, the ACP driver and the whole section driven with local
// stand-ins (a fake `meowcode`, a fake `agy`, a fake Code Assist behind the relay). The live check
// itself is run by hand. Nothing here runs the real secret-tool or agy, reads the owner's keyring,
// agy login or config directory, or reaches Google; the config dirs are temp dirs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { GOOGLE_ROWS, seedGoogle } from "./support/gemini-env.js";
import { GEMINI_HOST } from "../customize/added/src/meow-gemini-api.js";
import { driveAgy, parityVerdict } from "../tools/fork/lib/acp-drive.js";
import { GEMINI_SMOKE_CAPS, startGeminiRelay } from "../tools/fork/lib/gemini-relay.js";
import { quotaLineOf, smokeProviders, treeOfBuild } from "../tools/fork/stages/smoke.js";
import { STORE } from "../tools/fork/lib/store.js";

const FIXTURE = fs.readFileSync(path.join(import.meta.dir, "fixtures/providers/gemini/agy-text-turn-cached.sse"), "utf8");
const GENERATE = "/v1internal:streamGenerateContent?alt=sse";
const listen = (server) => new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const sse = (prompt, cached, text = "ok") => `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: prompt, cachedContentTokenCount: cached } } })}\n\n`;

describe("parityVerdict", () => {
  test("agy's own live-test numbers pass, and an identical Meowcode run passes", () => {
    const agy = [{ prompt: 11448, cached: 0 }, { prompt: 11999, cached: 9399 }, { prompt: 12119, cached: 9950 }];
    expect(parityVerdict({ meow: agy, agy }).ok).toBe(true);
    expect(parityVerdict({ meow: [{ prompt: 62661, cached: 0 }, { prompt: 63100, cached: 60612 }], agy }).ok).toBe(true);
  });
  test("a Meowcode request that reads back less than the rule fails, naming it", () => {
    const v = parityVerdict({ meow: [{ prompt: 62661, cached: 0 }, { prompt: 63100, cached: 0 }], agy: [{ prompt: 11448, cached: 0 }, { prompt: 11999, cached: 9399 }] });
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toContain("request 2 read back 0 of the previous 62661; agy's gap is 2049");
  });
  test("agy's gaps disagreeing means Google changed the rule", () => {
    const v = parityVerdict({ meow: [], agy: [{ prompt: 11448, cached: 0 }, { prompt: 11999, cached: 9399 }, { prompt: 12119, cached: 9000 }] });
    expect(v.ok).toBe(false);
    expect(v.lines.join("\n")).toContain("Google's read-back rule changed: agy's gaps were 2049, 2999");
  });
  test("a Meowcode gap that is smaller than agy's fails too, and a smaller cached share is its own failure", () => {
    const agy = [{ prompt: 11448, cached: 0 }, { prompt: 11999, cached: 9399 }];
    // gap 1000 against 2049: a different rule
    expect(parityVerdict({ meow: [{ prompt: 62661, cached: 0 }, { prompt: 63100, cached: 61661 }], agy }).lines.join("\n")).toContain("request 2 read back 61661 of the previous 62661; agy's gap is 2049");
    // the same gap on a small prompt: share 0.5 against agy's 0.78
    const small = parityVerdict({ meow: [{ prompt: 4098, cached: 0 }, { prompt: 4200, cached: 2049 }], agy });
    expect(small.ok).toBe(false);
    expect(small.lines.join("\n")).toContain("cached share is below agy's");
  });
  test("fewer than two requests of either run cannot be compared", () => {
    const agy = [{ prompt: 11448, cached: 0 }, { prompt: 11999, cached: 9399 }];
    expect(parityVerdict({ meow: [{ prompt: 62661, cached: 0 }], agy }).ok).toBe(false);
    expect(parityVerdict({ meow: agy, agy: [{ prompt: 11448, cached: 0 }] }).ok).toBe(false);
  });
  test("the lines are a table of both runs", () => {
    const run = [{ prompt: 11448, cached: 0 }, { prompt: 11999, cached: 9399 }];
    const out = parityVerdict({ meow: run, agy: run }).lines.join("\n");
    expect(out).toMatch(/run {7}request {2}prompt {4}cached {4}gap\nmeowcode {2}1 {8}11448 {5}0 {9}-\nmeowcode {2}2 {8}11999 {5}9399 {6}2049\nagy {7}1 /);
    expect(out).toContain("parity: ok");
  });
});

describe("the relay", () => {
  const closers = [];
  afterEach(() => { for (const c of closers.splice(0)) c(); });
  const serve = async (handler, caps) => {
    const hits = [];
    const upstream = http.createServer((req, res) => {
      const chunks = []; req.on("data", (c) => chunks.push(c));
      req.on("end", () => { const body = Buffer.concat(chunks).toString(); hits.push({ method: req.method, url: req.url, headers: req.headers, body }); handler(req, res, body, hits.length); });
    });
    await listen(upstream);
    const relay = await startGeminiRelay({ upstream: `http://127.0.0.1:${upstream.address().port}`, ...(caps ? { caps } : {}) });
    closers.push(() => { relay.close(); upstream.close(); });
    return { relay, hits };
  };
  const post = (relay, body, headers = {}, url = GENERATE) => fetch(`${relay.url}${url}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer gg-secret", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  test("the relay records usage per label, leaves out side calls, and keeps nothing else", async () => {
    const { relay } = await serve((req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(FIXTURE); });
    relay.label("x");
    await (await post(relay, { model: "gemini-4-hydrogen-low", requestType: "agent", request: {} })).text();
    await (await post(relay, { model: "gemini-3.5-flash-lite", requestType: "checkpoint", request: {} })).text();
    expect(relay.records).toEqual([{ label: "x", model: "gemini-4-hydrogen-low", prompt: 11692, cached: 9388, status: 200 }]);
  });

  test("a body with no requestType is recorded, the label is read when the request arrives, and a missing cached count is 0", async () => {
    const { relay } = await serve((req, res) => res.end(sse(500, 0)));
    relay.label("a");
    await (await post(relay, { model: "m1" })).text();
    relay.label("b");
    await (await post(relay, { model: "m2" })).text();
    expect(relay.records.map((r) => [r.label, r.model, r.prompt, r.cached])).toEqual([["a", "m1", 500, 0], ["b", "m2", 500, 0]]);
  });

  test("it forwards the request unchanged, minus host, content-length and hop headers, and the reply decoded", async () => {
    const { relay, hits } = await serve((req, res) => { const text = sse(7, 3); res.writeHead(200, { "x-kept": "1", "content-length": Buffer.byteLength(text) }); res.end(text); });
    const sent = '{"model":"m",  "odd" : "spacing\\u00e9"}';
    const res = await post(relay, sent, { "user-agent": "antigravity/cli/9", connection: "keep-alive", "keep-alive": "timeout=5" });
    expect(await res.text()).toContain("promptTokenCount");
    expect(res.headers.get("x-kept")).toBe("1"); expect(res.headers.get("content-length")).toBeNull();
    expect(hits[0].url).toBe(GENERATE);
    expect(hits[0].body).toBe(sent);
    expect(hits[0].headers.host).not.toBe(new URL(relay.url).host);
    expect(hits[0].headers["user-agent"]).toBe("antigravity/cli/9");
    expect(hits[0].headers["keep-alive"]).toBeUndefined();
    expect(hits[0].headers.authorization).toBe("Bearer gg-secret");
  });

  test("it serves other calls, which are neither recorded nor counted", async () => {
    const { relay, hits } = await serve((req, res) => res.end('{"ok":true}'), { requests: 1, promptTokens: 1e9 });
    for (let i = 0; i < 3; i++) expect((await post(relay, { metadata: {} }, {}, "/v1internal:loadCodeAssist")).status).toBe(200);
    expect(hits.length).toBe(3); expect(relay.records).toEqual([]); expect(relay.capped).toBe(false);
  });

  test("the relay stops at its cap and forwards nothing more", async () => {
    const { relay, hits } = await serve((req, res) => res.end(sse(10, 0)), { requests: 2, promptTokens: 1e9 });
    const answers = [];
    for (let i = 0; i < 4; i++) { const res = await post(relay, { model: "m" }); answers.push([res.status, await res.text()]); }
    expect(answers.map(([s]) => s)).toEqual([200, 200, 429, 429]);
    expect(JSON.parse(answers[2][1])).toEqual({ error: { code: 429, status: "SMOKE_CAP", message: "the smoke check's cap was reached" } });
    expect(hits.length).toBe(2); expect(relay.capped).toBe(true);
    // after the cap even a call that is not a generation is answered by the relay
    expect((await post(relay, {}, {}, "/v1internal:loadCodeAssist")).status).toBe(429);
    expect(hits.length).toBe(2);
  });

  test("the cap is flagged as reached when the reply that reaches it is counted, before anything is refused", async () => {
    const { relay } = await serve((req, res) => res.end(sse(10, 0)), { requests: 2, promptTokens: 1e9 });
    await (await post(relay, { model: "m" })).text();
    expect([relay.reached, relay.capped]).toEqual([false, false]);
    await (await post(relay, { model: "m" })).text();
    expect([relay.reached, relay.capped]).toEqual([true, false]);
    expect((await post(relay, { model: "m" })).status).toBe(429);
    expect([relay.reached, relay.capped]).toEqual([true, true]);
  });

  test("the uncached total reaching its cap flags it the same way", async () => {
    const { relay } = await serve((req, res) => res.end(sse(1000, 0)), { requests: 99, promptTokens: 1000 });
    await (await post(relay, { model: "m" })).text();
    expect([relay.reached, relay.capped]).toEqual([true, false]);
  });

  test("the uncached prompt tokens of every generation, side calls included, count towards the cap", async () => {
    const { relay, hits } = await serve((req, res) => res.end(sse(1000, 400)), { requests: 99, promptTokens: 1000 });
    const statuses = [];
    // 600 uncached each: a checkpoint call counts, though it is not recorded
    for (const body of [{ model: "m" }, { model: "side", requestType: "checkpoint" }, { model: "m" }]) { const res = await post(relay, body); statuses.push(res.status); await res.text(); }
    expect(statuses).toEqual([200, 200, 429]);
    expect(hits.length).toBe(2); expect(relay.records.length).toBe(1); expect(relay.capped).toBe(true);
    expect(GEMINI_SMOKE_CAPS).toEqual({ requests: 30, promptTokens: 400000 });
    expect(GEMINI_HOST).toBe("https://daily-cloudcode-pa.googleapis.com");
  });

  test("a non-2xx is relayed, recorded without usage, and only its status and message are printed", async () => {
    const { relay } = await serve((req, res) => { res.writeHead(429, { "content-type": "application/json", "x-secret-header": "HEADERSECRET" }); res.end(JSON.stringify({ error: { message: "quota gone", status: "RESOURCE_EXHAUSTED" }, echo: "BODYSECRET" })); });
    const lines = [], real = console.error;
    console.error = (...a) => lines.push(a.join(" "));
    // read to the end: the relay prints and records after the last chunk
    try { const res = await post(relay, { model: "m" }); expect(res.status).toBe(429); await res.text(); } finally { console.error = real; }
    expect(lines).toEqual(["relay: Google answered 429: quota gone"]);
    expect(relay.records).toEqual([{ label: "", model: "m", prompt: 0, cached: 0, status: 429 }]);
  });

  test("a compaction request and its reply are told apart", async () => {
    const { relay } = await serve((req, res, body) => res.end(sse(5, 0, body.includes("TEXT ONLY") ? "<analysis>a</analysis><summary>s</summary>" : "plain")));
    relay.label("compact");
    await (await post(relay, { model: "m", request: { contents: [{ parts: [{ text: "hello" }] }] } })).text();
    await (await post(relay, { model: "m", request: { contents: [{ parts: [{ text: "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools." }] }] } })).text();
    expect(relay.compactions).toEqual([{ label: "compact", summarizes: true, summaryTagged: true }]);
  });

  test("a summary reply with no tags is recorded as untagged", async () => {
    const { relay } = await serve((req, res) => res.end(sse(5, 0, "prose only")));
    await (await post(relay, "CRITICAL: Respond with TEXT ONLY")).text();
    expect(relay.compactions[0].summaryTagged).toBe(false);
  });
});

// ---- the ACP driver ----------------------------------------------------------------------------------

// A stand-in for `agy acp`: ACP over stdio, and the three-request turn (plus a checkpoint side call)
// that agy's live run showed, posted to the endpoint it was given.
const FAKE_AGY = `#!/usr/bin/env bun
import fs from "node:fs";
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const endpoint = args[args.indexOf("--cloud_code_endpoint") + 1];
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
log({ who: "agy", args, cwd: process.cwd(), pid: process.pid });
if (process.env.FAKE_AGY_EXIT) process.exit(Number(process.env.FAKE_AGY_EXIT));
// a helper process of agy's own (the group kill is what ends it)
const helper = spawn("sleep", ["300"], { stdio: "ignore" });
log({ helper: helper.pid });
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const post = (model, requestType, prompt, cached) => fetch(endpoint + "/v1internal:streamGenerateContent?alt=sse", { method: "POST", body: JSON.stringify({ model, requestType, request: { test: { prompt, cached } } }) }).then((r) => r.text());
const permit = new Map();
let buf = "";
process.stdin.on("data", async (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0;) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.id !== undefined && m.method === undefined) { permit.get(m.id)?.(m); continue; }
    log({ method: m.method, params: m.params });
    if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1", configOptions: [] } });
    else if (m.method === "session/set_model") out(process.env.FAKE_AGY_NO_MODEL ? { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "unknown model" } } : { jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "session/prompt" && process.env.FAKE_AGY_HANG) { /* never answers */ }
    else if (m.method === "session/prompt") {
      const answer = new Promise((ok) => permit.set(900, ok));
      out({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { options: [{ optionId: "no", kind: "reject_once" }, { optionId: "yes", kind: "allow_once" }] } });
      log({ permission: (await answer).result });
      const model = process.env.FAKE_AGY_MODEL ?? "gemini-4-hydrogen-low";
      await post(model, "agent", 11448, 0);
      await post("gemini-3.5-flash-lite", "checkpoint", 2000, 0);
      await post(model, "agent", 11999, process.env.FAKE_AGY_CACHED1 ? Number(process.env.FAKE_AGY_CACHED1) : 9399);
      await post(model, "agent", 12119, 9950);
      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
setInterval(() => {}, 1000);
`;

describe("driveAgy", () => {
  let tmp, upstream, saved, sentinel;
  const env = (k, v) => { saved.push([k, process.env[k]]); process.env[k] = v; };
  beforeEach(async () => {
    saved = [];
    sentinel = spawn("sleep", ["300"], { stdio: "ignore" });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-smoke-test-"));
    fs.writeFileSync(path.join(tmp, "agy"), FAKE_AGY, { mode: 0o755 });
    env("FAKE_LOG", path.join(tmp, "log.jsonl"));
    upstream = http.createServer((req, res) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => { const t = JSON.parse(Buffer.concat(chunks).toString())?.request?.test; res.end(sse(t?.prompt ?? 1, t?.cached ?? 0)); }); });
    await listen(upstream);
  });
  afterEach(() => {
    upstream.close();
    sentinel.kill();
    for (const [k, v] of saved.reverse()) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const logged = () => fs.readFileSync(process.env.FAKE_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  test("runs the acp calls in order against the endpoint, allows a permission request and kills agy", async () => {
    const relay = await startGeminiRelay({ upstream: `http://127.0.0.1:${upstream.address().port}` });
    try {
      relay.label("agy");
      await driveAgy({ endpoint: relay.url, cwd: tmp, model: "gemini-4-hydrogen-low", prompt: "do it", command: path.join(tmp, "agy"), timeoutMs: 20000 });
      const calls = logged();
      expect(calls[0].args).toEqual(["acp", "--cloud_code_endpoint", relay.url, "--dangerously-skip-permissions", "--disable-telemetry"]);
      expect(fs.realpathSync(calls[0].cwd)).toBe(fs.realpathSync(tmp));
      expect(calls.filter((c) => c.method).map((c) => c.method)).toEqual(["initialize", "session/new", "session/set_model", "session/prompt"]);
      expect(calls.find((c) => c.method === "session/set_model").params).toEqual({ sessionId: "sess-1", modelId: "gemini-4-hydrogen-low" });
      expect(calls.find((c) => c.method === "session/prompt").params).toEqual({ sessionId: "sess-1", prompt: [{ type: "text", text: "do it" }] });
      expect(calls.find((c) => c.permission).permission).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
      // the checkpoint call is not recorded, the three agent calls are
      expect(relay.records.map((r) => [r.label, r.model, r.prompt, r.cached])).toEqual([["agy", "gemini-4-hydrogen-low", 11448, 0], ["agy", "gemini-4-hydrogen-low", 11999, 9399], ["agy", "gemini-4-hydrogen-low", 12119, 9950]]);
      expect(parityVerdict({ meow: relay.records, agy: relay.records }).ok).toBe(true);
      const agy = calls[0].pid, helper = calls.find((c) => c.helper).helper;
      for (let i = 0; i < 100 && (alive(agy) || alive(helper)); i++) await Bun.sleep(20);
      expect([alive(agy), alive(helper)]).toEqual([false, false]);
      // the kill was of agy's own group: a process in this runner's group is untouched
      expect(alive(sentinel.pid)).toBe(true);
    } finally { relay.close(); }
  });

  test("a Ctrl-C while agy runs kills agy's group, then ends the driving process by the signal", async () => {
    const script = path.join(tmp, "drive.js");
    fs.writeFileSync(script, `import { driveAgy } from ${JSON.stringify(path.join(import.meta.dir, "../tools/fork/lib/acp-drive.js"))};\n`
      + `driveAgy({ endpoint: "http://127.0.0.1:9", cwd: ${JSON.stringify(tmp)}, model: "m", prompt: "p", command: ${JSON.stringify(path.join(tmp, "agy"))}, timeoutMs: 60000 }).catch(() => {});\n`);
    env("FAKE_AGY_HANG", "1");
    const driver = Bun.spawn(["bun", script], { stdio: ["ignore", "ignore", "ignore"], env: process.env });
    let calls = [];
    for (let i = 0; i < 250 && !calls.some((c) => c.helper) ; i++) { await Bun.sleep(20); try { calls = logged(); } catch {} }
    const agy = calls.find((c) => c.pid).pid, helper = calls.find((c) => c.helper).helper;
    expect([alive(agy), alive(helper)]).toEqual([true, true]);
    driver.kill("SIGINT");
    await driver.exited;
    expect(driver.signalCode).toBe("SIGINT");
    for (let i = 0; i < 100 && (alive(agy) || alive(helper)); i++) await Bun.sleep(20);
    expect([alive(agy), alive(helper)]).toEqual([false, false]);
  });

  test("rejects when agy is not there, ends early, refuses a call or takes too long", async () => {
    const base = { endpoint: "http://127.0.0.1:9", cwd: tmp, model: "m", prompt: "p", timeoutMs: 20000 };
    await expect(driveAgy({ ...base, command: path.join(tmp, "nonexistent-agy") })).rejects.toThrow(/could not start agy/);
    env("FAKE_AGY_EXIT", "3");
    await expect(driveAgy({ ...base, command: path.join(tmp, "agy") })).rejects.toThrow(/ended early \(exit 3\)/);
    delete process.env.FAKE_AGY_EXIT;
    env("FAKE_AGY_NO_MODEL", "1");
    await expect(driveAgy({ ...base, command: path.join(tmp, "agy") })).rejects.toThrow(/refused session\/set_model: unknown model/);
    delete process.env.FAKE_AGY_NO_MODEL;
    // the turn never ends
    env("FAKE_AGY_HANG", "1");
    await expect(driveAgy({ ...base, command: path.join(tmp, "agy"), timeoutMs: 600 })).rejects.toThrow(/did not finish within/);
  });
});

// ---- the section, whole ------------------------------------------------------------------------------

// A stand-in for the built `meowcode`: posts the requests a run of that prompt would send, through the
// relay it was told about, as the suffixed model id, and prints the result JSON a real run prints.
const FAKE_MEOWCODE = `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
const flag = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const prompt = flag("-p"), resume = flag("--resume"), effort = flag("--effort");
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ who: "meowcode", prompt, args, config: process.env.CLAUDE_CONFIG_DIR ?? null, base: process.env.MEOWCODE_GEMINI_BASE_URL ?? null, nested: process.env.CLAUDECODE ?? null }) + "\\n");
const prompt0 = prompt;
const session = resume ?? crypto.randomUUID();
const model = flag("--model") + "-" + effort;
// only the very first run reads nothing back (a later session's first request finds the prefix cached)
let n = 0, prev = 62661;
const send = async (text) => {
  const prompt = 62661 + 450 * n;
  const cold = n === 0 && prompt0.startsWith("Read a.txt and reply");
  const cached = cold || process.env.FAKE_MEOW_NOCACHE ? 0 : prev - 2049;
  const res = await fetch(process.env.MEOWCODE_GEMINI_BASE_URL + "/v1internal:streamGenerateContent?alt=sse", { method: "POST", body: JSON.stringify({ model, requestType: "agent", request: { contents: [{ parts: [{ text }] }], test: { prompt, cached } } }) });
  const body = await res.text();
  n++; prev = prompt;
  return res.status === 200 ? null : "HTTP " + res.status;
};
const count = prompt === "/compact" ? 1 : prompt.startsWith("Read a.txt and b.txt") ? 3 : prompt.startsWith("Read image") ? 2 : prompt.startsWith("Read a.txt") ? 2 : 1;
let problem = null;
for (let i = 0; i < count && !problem; i++) problem = await send(prompt === "/compact" ? "CRITICAL: Respond with TEXT ONLY. summarize" : "step " + i);
if (!problem && effort === "xhigh" && process.env.FAKE_XHIGH_FAILS) problem = "400 bad level";
const result = problem ?? (prompt.startsWith("Read a.txt and b.txt") ? "ALPHA BRAVO" : prompt.startsWith("Read a.txt") ? "ALPHA" : prompt.startsWith("Read image") ? "red" : "ok");
console.log(process.env.FAKE_NO_JSON ? "not json" : JSON.stringify({ type: "result", is_error: !!problem, result, session_id: session }));
process.exit(problem ? 1 : 0);
`;

describe("smokeProviders, Google section, against local stand-ins", () => {
  let tmp, cfg, upstream, saved, statusCalls;
  const env = (k, v) => { saved.push([k, process.env[k]]); process.env[k] = v; };
  beforeEach(async () => {
    saved = []; statusCalls = [];
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-smoke-test-"));
    cfg = path.join(tmp, "config");
    seedGoogle(cfg, { rows: GOOGLE_ROWS });
    env("FAKE_LOG", path.join(tmp, "log.jsonl")); env("CLAUDECODE", "1");
    fs.writeFileSync(path.join(tmp, "meowcode"), FAKE_MEOWCODE, { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, "agy"), FAKE_AGY, { mode: 0o755 });
    // the fake Code Assist: the usage of a request is what the stand-in wrote into it; a summarization gets tags
    upstream = http.createServer((req, res) => {
      const chunks = []; req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        const t = JSON.parse(body || "{}")?.request?.test;
        const reply = body.includes("TEXT ONLY") && !process.env.FAKE_NO_TAGS ? "<analysis>a</analysis><summary>s</summary>" : "ok";
        res.end(sse(t?.prompt ?? 1, t?.cached ?? 0, reply));
      });
    });
    await listen(upstream);
  });
  afterEach(() => {
    upstream.close();
    for (const [k, v] of saved.reverse()) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const quotas = ["Quota (Gemini models): weekly 98.0% left", "Quota (Gemini models): weekly 97.5% left"];
  const run = async (args, more = {}) => {
    const lines = [], real = console.log, err = [], realErr = console.error;
    const shellConfig = process.env.CLAUDE_CONFIG_DIR;
    console.log = (...a) => lines.push(a.join(" "));
    console.error = (...a) => err.push(a.join(" "));
    let code;
    try {
      code = await smokeProviders(args, {
        bin: path.join(tmp, "meowcode"), agy: path.join(tmp, "agy"), googleUpstream: `http://127.0.0.1:${upstream.address().port}`, configDir: cfg,
        // the status reads the config dir the way the product's modules do: from the environment
        status: async () => { statusCalls.push(process.env.CLAUDE_CONFIG_DIR); return `Linked: someone\nToken: gg-secret-token valid\n${quotas[Math.min(statusCalls.length - 1, 1)]}\nmore`; },
        ...more,
      });
    } finally { console.log = real; console.error = realErr; }
    // on every path (passed, failed, capped, not linked, no build) the shell's config dir is put back
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(shellConfig);
    return { code, out: lines.join("\n"), err: err.join("\n") };
  };
  const logged = () => fs.readFileSync(process.env.FAKE_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));

  test("passes: every step, the compaction line, the xhigh outcome, the parity table, the quota before and after", async () => {
    const { code, out } = await run(["providers", "--provider", "google"]);
    expect(out).toContain("run tool: 2 request(s)\n  ok");
    for (const name of ["image", "resume", "compact", "xhigh", "meow (parity)"]) expect(out).toContain(`run ${name}:`);
    expect(out).toContain("compaction: <summary> tags present, summarization requests 1");
    expect(out).toContain("xhigh: succeeded (gemini-4-hydrogen-xhigh 200)");
    expect(out).toMatch(/run {7}request {2}prompt {4}cached {4}gap\nmeowcode {2}1 /);
    expect(out).toContain("parity: ok");
    expect(out).toContain("quota before: Quota (Gemini models): weekly 98.0% left");
    expect(out).toContain("quota after: Quota (Gemini models): weekly 97.5% left");
    // 2 tool, 2 image, 1 resume, 1 compact, 1 xhigh, 3 agy, 3 meow
    expect(out).toContain("relay: 13 record(s)");
    expect(out).toContain("smoke: passed");
    expect(out).not.toContain("FAILED"); expect(out).not.toContain("gg-secret-token");
    expect(code).toBe(0);
    const calls = logged();
    expect(calls.filter((c) => c.who === "meowcode").map((c) => c.prompt)).toEqual([
      "Read a.txt and reply with its one word.", "Read image.png and say its main colour in one word.",
      "Without reading any file: what word did a.txt hold? Reply with the word only.", "Read a.txt and b.txt, then reply with the two words.", "/compact", "Reply with the word ready.",
    ]);
    const meows = calls.filter((c) => c.who === "meowcode");
    expect(meows.every((c) => c.nested === null && c.config === cfg && /^http:\/\/127\.0\.0\.1:\d+$/.test(c.base))).toBe(true);
    expect(meows[0].args).toEqual(expect.arrayContaining(["--model", "gemini-4-hydrogen", "--effort", "low", "--output-format", "json", "--strict-mcp-config", "--max-turns", "6"]));
    // the agy parity pair comes before the compaction and xhigh
    expect(calls.filter((c) => c.who).map((c) => c.who + (c.prompt?.startsWith("Read a.txt and b.txt") ? ":parity" : ""))).toEqual(["meowcode", "meowcode", "meowcode", "agy", "meowcode:parity", "meowcode", "meowcode"]);
    expect(meows[2].args).toContain("--resume"); expect(meows[4].args).toContain("--resume");
    expect(meows[4].args[meows[4].args.indexOf("--resume") + 1]).toBe(meows[2].args[meows[2].args.indexOf("--resume") + 1]);
    expect(meows[5].args[meows[5].args.indexOf("--effort") + 1]).toBe("xhigh");
    expect(meows[3].args[meows[3].args.indexOf("--effort") + 1]).toBe("low");
    expect(calls.find((c) => c.who === "agy").cwd).not.toBe(process.cwd());
  });

  test("--provider google reads no OpenAI sign-in, and a link in the given config dir is found whatever the environment says", async () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    expect(before).not.toBe(cfg);
    const { code, out } = await run(["providers", "--provider", "google"]);
    expect(code).toBe(0);
    expect(out.split("\n")[0]).toBe(`config: ${cfg}`);
    expect(out).not.toContain("OpenAI");
    // the status was read with the config dir pointing at the run's, and the shell's was put back
    expect(statusCalls).toEqual([cfg, cfg]);
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(before);
    expect(logged().find((c) => c.who === "meowcode").config).toBe(cfg);
  });

  test("not linked: says so, starts nothing, exits 0", async () => {
    fs.rmSync(path.join(cfg, "providers", "google.json"));
    const { code, out } = await run(["providers", "--provider", "google"]);
    expect(code).toBe(0);
    expect(out).toBe(`config: ${cfg}\nGoogle: not linked, skipped`);
    expect(fs.existsSync(process.env.FAKE_LOG)).toBe(false);
    expect(statusCalls).toEqual([]);
  });

  test("--provider openai leaves Google out, no --provider runs both sections", async () => {
    let r = await run(["providers", "--provider", "openai"]);
    expect(r.out).toBe(`config: ${cfg}\nOpenAI: not signed in, skipped`);
    r = await run(["providers"]);
    expect(r.code).toBe(0);
    expect(r.out.split("\n").slice(0, 2)).toEqual([`config: ${cfg}`, "OpenAI: not signed in, skipped"]);
    expect(r.out).toContain("Google: model gemini-4-hydrogen");
  });

  test("--bin picks the build; a missing one is reported, and --provider takes a value of its own list", async () => {
    const other = path.join(tmp, "other-build");
    fs.copyFileSync(path.join(tmp, "meowcode"), other); fs.chmodSync(other, 0o755);
    const { code } = await run(["providers", "--provider", "google", "--bin", other], { bin: path.join(tmp, "not-there") });
    expect(code).toBe(0);
    expect(logged().some((c) => c.who === "meowcode")).toBe(true);
    const missing = await run(["providers", "--provider", "google", "--bin", path.join(tmp, "nope")]);
    expect(missing.code).toBe(1); expect(missing.err).toContain("no build at");
    const real = console.error; console.error = () => {};
    try {
      expect(await smokeProviders(["providers", "--provider", "azure"])).toBe(2);
      expect(await smokeProviders(["providers", "--provider"])).toBe(2);
      expect(await smokeProviders(["providers", "--provider", "google", "--effort", "high"])).toBe(2);
      expect(await smokeProviders(["providers", "--bin"])).toBe(2);
    } finally { console.error = real; }
  });

  test("the quota comes from the build's own tree through --tree, and its absence is a note, not a failure", async () => {
    const tree = path.join(tmp, "tree");
    fs.mkdirSync(path.join(tree, "commands"), { recursive: true });
    fs.writeFileSync(path.join(tree, "commands", "gemini-command.js"), 'export const geminiCommandText = async (words, deps) => `Linked: x\\nToken: gg-secret-token\\nQuota (Gemini models): ${words.join(" ")} via ${process.env.CLAUDE_CONFIG_DIR === process.env.EXPECT_DIR} ${typeof deps.run}`;\n');
    env("EXPECT_DIR", cfg);
    const r = await run(["providers", "--provider", "google", "--tree", tree], { status: undefined });
    expect(r.out).toContain("quota before: Quota (Gemini models): status via true function");
    expect(r.out).not.toContain("gg-secret-token");
    const none = await run(["providers", "--provider", "google", "--tree", path.join(tmp, "no-tree")], { status: undefined });
    expect(none.code).toBe(0);
    expect(none.out).toContain("quota before: Quota: unavailable (no build tree at");
    expect(treeOfBuild("/x/builds/2.1.330-abc/meowcode")).toBe(path.join(STORE, "work", "2.1.330-abc", "src"));
    // the installed build is a symlink to builds/<id>/meowcode: the id is the target's directory
    fs.mkdirSync(path.join(tmp, "builds", "2.1.330-def"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "builds", "2.1.330-def", "meowcode"), "");
    fs.symlinkSync(path.join(tmp, "builds", "2.1.330-def", "meowcode"), path.join(tmp, "meowcode-current"));
    expect(treeOfBuild(path.join(tmp, "meowcode-current"))).toBe(path.join(STORE, "work", "2.1.330-def", "src"));
    expect(quotaLineOf("a\nQuota: b\nc")).toBe("Quota: b");
    expect(quotaLineOf("a")).toBe("Quota: no quota line in the status");
  });

  test("a gap Meowcode does not keep fails the run, naming the request", async () => {
    env("FAKE_MEOW_NOCACHE", "1");
    // nothing read back costs 62K uncached a request, so the cap is lifted here
    const { code, out } = await run(["providers", "--provider", "google"], { caps: { requests: 30, promptTokens: 1e9 } });
    expect(code).toBe(1);
    expect(out).toMatch(/request 2 read back 0 of the previous 62661; agy's gap is 2049/);
    expect(out).toContain("FAILED: the parity check failed");
    expect(out).toContain("smoke: FAILED");
  });

  test("agy's gaps disagreeing is reported as Google's rule having changed", async () => {
    env("FAKE_AGY_CACHED1", "9000");
    const { code, out } = await run(["providers", "--provider", "google"]);
    expect(code).toBe(1);
    expect(out).toContain("Google's read-back rule changed: agy's gaps were 2448, 2049");
  });

  test("a failed xhigh is reported as failed and fails the run, but the parity check still runs", async () => {
    env("FAKE_XHIGH_FAILS", "1");
    const { code, out } = await run(["providers", "--provider", "google"]);
    expect(code).toBe(1);
    expect(out).toContain("xhigh: failed (gemini-4-hydrogen-xhigh 200)");
    expect(out).toContain("parity: ok");
  });

  test("a /compact whose summary has no tags is recorded, not failed", async () => {
    env("FAKE_NO_TAGS", "1");
    const { code, out } = await run(["providers", "--provider", "google"]);
    expect(out).toContain("compaction: <summary> tags absent, summarization requests 1");
    expect(code).toBe(0);
  });

  test("a run with no JSON result and one with no agy say so", async () => {
    env("FAKE_NO_JSON", "1");
    let r = await run(["providers", "--provider", "google"]);
    expect(r.code).toBe(1); expect(r.out).toContain("FAILED: no JSON result");
    delete process.env.FAKE_NO_JSON;
    r = await run(["providers", "--provider", "google"], { agy: path.join(tmp, "no-agy") });
    expect(r.code).toBe(1); expect(r.out).toContain("FAILED: agy: could not start agy");
  });

  test("a run that reaches the cap stops, says why, and runs nothing after", async () => {
    // the tool run costs 65160 uncached tokens and the image run's first request 2049 more
    const { code, out } = await run(["providers", "--provider", "google"], { caps: { requests: 30, promptTokens: 66000 } });
    expect(code).toBe(1);
    expect(out).toContain("FAILED: the relay reached its cap (30 requests, 66000 uncached prompt tokens): no step ran after it");
    expect(logged().filter((c) => c.who === "meowcode").length).toBe(2);
    expect(logged().some((c) => c.who === "agy")).toBe(false);
    expect(out).toContain("quota after:");
  });

  test("a last request that itself reaches the cap still stops the run and says so", async () => {
    // the tool run is two requests, the second of which reaches a cap of two; nothing is refused
    const { code, out } = await run(["providers", "--provider", "google"], { caps: { requests: 2, promptTokens: 1e9 } });
    expect(code).toBe(1);
    expect(out).toContain("FAILED: the relay reached its cap (2 requests, 1000000000 uncached prompt tokens): no step ran after it");
    expect(logged().filter((c) => c.who === "meowcode").length).toBe(1);
    expect(out).not.toContain("run image");
  });

  test("a cap reached after the parity pair costs only the compaction and xhigh", async () => {
    // 12 generations: tool 2, image 2, resume 1, agy 3 and its checkpoint, Meowcode 3
    const { code, out } = await run(["providers", "--provider", "google"], { caps: { requests: 12, promptTokens: 1e9 } });
    expect(code).toBe(1);
    expect(out).toContain("parity: ok");
    expect(out).toContain("no step ran after it");
    expect(out).not.toContain("run compact"); expect(out).not.toContain("run xhigh");
  });

  test("the section's caps are the plan's: 30 requests, 400000 uncached prompt tokens", () => {
    expect(GEMINI_SMOKE_CAPS).toEqual({ requests: 30, promptTokens: 400000 });
  });
});
