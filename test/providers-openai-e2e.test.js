import "./support/openai-env.js";
// GPT turns end to end through the built binary: upstream's real query loop runs against the fake
// OpenAI (fake-openai.js) through the OpenAI translator, auth and provider fetch, with every
// Anthropic credential set to a marker and Claude's calls on the fake provider's anthropic face.
// Above all it proves the cache discipline (spec section 6 "Cache discipline (OpenAI)"): every
// request carries session-id equal to prompt_cache_key, the salted hash of the session's id (ruling
// 26), and within a session each request's instructions, tools, effort and model stay the same
// and its input only grows at the end (openaiView, append-only.js).
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. The binary cases run one at
// a time and are skipped where there is no binary.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { MISS_WARNING } from "../customize/added/src/meow-cache-monitor.js";
import { MODEL_LIST_MAX_AGE_S, writeModelCache } from "../customize/added/src/meow-openai-models.js";
import { encodeToolId } from "../customize/added/src/meow-openai-wire.js";
import { SALT_FILE, deriveCacheKey } from "../customize/added/src/meow-provider-cache-key.js";
import { appendOnlyBreaks, openaiView } from "./support/append-only.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { claudeReply, startFakeProvider } from "./support/fake-provider.js";
import { CLIENT, ROWS, seedOpenAI } from "./support/openai-env.js";
import { loadFixture, oaCall, oaCompleted, oaIncomplete, oaReasoning, oaStream, oaText } from "./support/openai-stream.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";

// Plan 1a Task 10 found that a resume does not rebuild the system prompt: no miss (controller
// ruling 60), so no break is allowed at a resumed run's first request.
const RESUME_REBUILDS_INSTRUCTIONS = false;

// Ruling 26: the key OpenAI sees for an upstream session or agent id, under the salt the binary
// made in this home's config directory.
const providerKey = (home, id) => deriveCacheKey(fs.readFileSync(path.join(home.configDir, "providers", SALT_FILE), "utf8").trim(), id);

// A session's transcript, one parsed entry per line.
function transcript(home, sessionId) {
  const projects = path.join(home.configDir, "projects");
  const file = fs.readdirSync(projects).map((dir) => path.join(projects, dir, `${sessionId}.jsonl`)).find((f) => fs.existsSync(f));
  if (!file) throw new Error(`no transcript for ${sessionId} under ${projects}`);
  return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
}

// Upstream's compact prompt asks for "a <summary> block"; nothing else in a request says so.
const summarizes = (q) => JSON.stringify(q.body.input.at(-1)).includes("<summary> block");

// A 32x32 red PNG (RGB, 8 bits), built here so no binary fixture is needed.
const RED_PNG = (() => {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(32, 0);
  ihdr.writeUInt32BE(32, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 32 }, () => [255, 0, 0]).flat())]);
  const pixels = zlib.deflateSync(Buffer.concat(Array.from({ length: 32 }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
})();

describe("openaiView", () => {
  const body = (input, over = {}) => ({ body: { model: "gpt-6.2-sol", instructions: "I", input, tools: [{ type: "namespace", name: "meowcode" }], reasoning: { effort: "low", summary: "auto" }, ...over } });
  const u = (t) => ({ role: "user", content: [{ type: "input_text", text: t }] });
  const a = (t) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: t }] });

  test("the head is model, effort, instructions and tools; the items are the input", () => {
    const q = body([u("1"), a("2")]);
    expect(openaiView(q)).toEqual({ head: { model: "gpt-6.2-sol", effort: "low", instructions: "I", tools: q.body.tools }, items: q.body.input });
    expect(appendOnlyBreaks([q, body([u("1"), a("2")], { reasoning: { effort: "high", summary: "auto" } })], openaiView)).toEqual([1]);
    expect(appendOnlyBreaks([q, body([u("1"), a("2")], { instructions: "I2" })], openaiView)).toEqual([1]);
    expect(appendOnlyBreaks([q, body([u("1"), a("2"), u("3")])], openaiView)).toEqual([]);
  });

  test("a wire-only tail is not history: the follow-up's continue and the continue-from fold", () => {
    expect(openaiView(body([u("1"), a("partial"), u("continue")]))).toBeNull();
    expect(openaiView(body([u("1"), u("continue from: partial")]))).toBeNull();
    expect(openaiView(body([u("continue"), a("2")]))).not.toBeNull(); // only as the last item
    expect(openaiView(body([u("1"), { role: "user", content: [{ type: "input_text", text: "continue" }, { type: "input_text", text: "x" }] }]))).not.toBeNull();
    expect(openaiView({})).toBeNull();
    const chain = [body([u("1")]), body([u("1"), a("p"), u("continue")]), body([u("1"), a("2"), u("3")])];
    expect(appendOnlyBreaks(chain, openaiView)).toEqual([]);
  });
});

describe.skipIf(!BIN)("gpt turns through the binary", () => {
  let fake, oa, home, ENV;
  beforeAll(async () => {
    fake = await startFakeProvider();
    oa = await startFakeOpenAI();
    ENV = {
      MEOWCODE_OPENAI_API_BASE: oa.apiBase,
      MEOWCODE_OPENAI_AUTH_BASE: oa.authBase,
      MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
      ANTHROPIC_BASE_URL: fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
    };
  });
  beforeEach(() => {
    fake.reset();
    oa.reset();
    home = freshHome();
    seedOpenAI(home.configDir);
  });
  afterEach(() => {
    home.cleanup();
  });
  afterAll(async () => {
    await fake?.close();
    await oa?.close();
  });

  test.skipIf(!BIN)("a tool turn on gpt-6.2-sol: headers, keys, session-id, the tool's output", async () => {
    fs.writeFileSync(path.join(home.cwd, "note.txt"), "NOTE_42");
    oa.script({ events: oaStream(oaCall({ callId: "call_1", name: "Read", args: { file_path: path.join(home.cwd, "note.txt") } }), oaCompleted()) });
    oa.script({ events: oaStream(oaText("read it"), oaCompleted({ input: 3000, cached: 2900 })) });
    const r = await runMeowcode({ args: ["-p", "read note.txt", "--model", "gpt-6.2-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "read it" });
    const [q1, q2] = oa.requests("responses");
    const key = providerKey(home, r.result.session_id);
    // exactly the four headers the translator names, plus what the transport adds (Global Constraints)
    const headerNames = await oa.controlHeaderNames({ "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer x", "session-id": "x" });
    for (const q of [q1, q2]) {
      expect([q.headers["session-id"], q.body.prompt_cache_key]).toEqual([key, key]);
      expect(q.headers).not.toHaveProperty("originator");
      expect(Object.keys(q.headers).sort()).toEqual(headerNames);
    }
    expect(Object.keys(q1.body)).toEqual(["model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "include", "store", "stream", "prompt_cache_key"]);
    expect(q2.body.input.find((i) => i.type === "function_call_output")).toEqual({ type: "function_call_output", call_id: "call_1", output: expect.stringContaining("NOTE_42") });
    expect(JSON.stringify(oa.requests("responses"))).not.toMatch(/SEAMKEY|x-anthropic-billing-header/);
    expect(JSON.stringify(oa.requests("responses"))).not.toContain(r.result.session_id); // ruling 26: only the hash leaves
  }, 60000);

  test.skipIf(!BIN)("append-only across tool turns and a resume, under one session-id", async () => {
    fs.writeFileSync(path.join(home.cwd, "a.txt"), "A_1");
    fs.writeFileSync(path.join(home.cwd, "b.txt"), "B_2");
    oa.script({ events: oaStream(oaCall({ callId: "call_a", name: "Read", args: { file_path: path.join(home.cwd, "a.txt") } }), oaCompleted({ input: 3000 })) });
    oa.script({ events: oaStream(oaReasoning({ id: "rs_1", summaries: ["next b"], encrypted: "ENC1" }), oaCall({ callId: "call_b", name: "Read", args: { file_path: path.join(home.cwd, "b.txt") }, outputIndex: 1 }), oaCompleted({ input: 3500, cached: 2900 })) });
    oa.script({ events: oaStream(oaText("both read"), oaCompleted({ input: 4000, cached: 3400 })) });
    const r1 = await runMeowcode({ args: ["-p", "read a.txt then b.txt", "--model", "gpt-6.2-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "both read" });
    oa.script({ events: oaStream(oaText("second turn"), oaCompleted({ input: 4200, cached: 3900 })) });
    const r2 = await runMeowcode({ args: ["-p", "and now?", "--model", "gpt-6.2-sol", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false, result: "second turn" });
    expect(oa.requests("responses").length).toBe(4);
    // controller Ruling 1: a resume that rebuilds the system prompt may miss once. If 1a Task 10 recorded that (its report says
    // whether a resume rebuilds `instructions`), allow exactly that break, at the resumed run's first request (index 3), and no other.
    expect(appendOnlyBreaks(oa.requests("responses"), openaiView).filter((i) => !(RESUME_REBUILDS_INSTRUCTIONS && i === 3))).toEqual([]);
    expect(new Set(oa.requests("responses").map((q) => q.headers["session-id"]))).toEqual(new Set([providerKey(home, r1.result.session_id)]));
    expect(JSON.stringify(oa.requests("responses"))).not.toContain(r1.result.session_id);
    expect(oa.requests("responses")[2].body.input.some((i) => i.type === "reasoning" && i.encrypted_content === "ENC1")).toBe(true);
  }, 60000);

  // The compaction case, run twice (controller ruling 60): once with the summary in upstream's <summary> tags and once
  // without. Upstream never compacts a single exchange (a one-turn -p run ends in "Prompt is too long"), so the overflow
  // comes on a resumed session's second turn, as in 1a's compaction case. The summary replies match "<summary> block",
  // words of upstream's compact prompt only: "summar" also matches the skill listing and the summary message the
  // continued turn carries. Two summary replies are queued either way; the chain shows how many upstream asked for.
  async function compaction(summaryText) {
    oa.script({ events: oaStream(oaText("first"), oaCompleted()) });
    const r0 = await runMeowcode({ args: ["-p", "turn one", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r0.result, r0.stderr).toMatchObject({ is_error: false, result: "first" });
    // One overflow only: a re-send of the overflowing request would take the continued turn's reply and end the run
    // without compacting.
    oa.script({ raw: [loadFixture("22-context-overflow").response.stream] });
    const summary = () => oa.script({ events: oaStream(oaText(summaryText), oaCompleted()) }, { match: "<summary> block" });
    summary();
    summary();
    oa.script({ events: oaStream(oaText("after compaction"), oaCompleted()) });
    const r = await runMeowcode({ args: ["-p", "go on", "--model", "gpt-6.2-sol", "--resume", r0.result.session_id], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("after compaction");
    const qs = oa.requests("responses");
    const key = providerKey(home, r.result.session_id);
    expect(qs.map((q) => q.headers["session-id"])).toEqual(Array(qs.length).fill(key)); // spec §6 (a): the compaction fork inherits
    expect(new Set(qs.map((q) => JSON.stringify(openaiView(q).head))).size).toBe(1); // instructions, tools, effort and model kept
    // Ruling 63: the in-stream overflow reaches upstream as an error event with the overflow marker, which patch 78
    // stops, so upstream compacts at once: the overflowing request goes out once, never again without streaming.
    expect(qs.filter((q) => JSON.stringify(q.body) === JSON.stringify(qs[1].body)).length).toBe(1);
    const summarizing = qs.flatMap((q, i) => (summarizes(q) ? [i] : []));
    return { qs, summarizing, breaks: appendOnlyBreaks(qs, openaiView) };
  }

  test.skipIf(!BIN)("an in-stream context_length_exceeded compacts, and the compaction keys on the session", async () => {
    const { qs, summarizing, breaks } = await compaction("<summary>SUMMARY</summary>");
    expect(qs.length).toBe(4); // turn one, the overflow, the compaction request, the continued turn
    expect(summarizing).toEqual([2]);
    expect(breaks).toEqual([2, 3]); // only the compaction request and the turn after it
  }, 60000);

  test.skipIf(!BIN)("a summary without <summary> tags is asked for once more", async () => {
    // Ruling 60's finding: upstream's reactive compaction (summarizeConversation) asks again when the reply has no
    // <summary> block (hasSummaryBlock) and no line starting <summary>: a second request with the whole history. Ruling
    // 62: no guard until Task 12's live smoke shows whether GPT leaves the tags out.
    const { qs, summarizing, breaks } = await compaction("SUMMARY");
    expect(qs.length).toBe(5);
    expect(summarizing).toEqual([2, 3]);
    expect(JSON.stringify(qs[3].body.input.at(-1))).toContain("with the summary inside <summary></summary> tags");
    expect(breaks).toEqual([2, 3, 4]);
  }, 60000);

  // Ruling 66: an overflow after output. A skipped stop after some text sends the follow-up (the partial reply and a
  // user "continue"), and the follow-up overflows, so the overflow event carries the marker after a block was emitted.
  // Upstream compacts at once (without the marker it does the same: an in-stream error after output is never re-sent),
  // and the partial reply is neither kept twice nor answered over: it stays once in the transcript, before the compact
  // boundary, and the continued turn sees the summary and "go on", not the partial.
  test.skipIf(!BIN)("an overflow after output compacts once, and the partial reply is not kept twice", async () => {
    oa.script({ events: oaStream(oaText("first"), oaCompleted()) });
    const r0 = await runMeowcode({ args: ["-p", "turn one", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r0.result, r0.stderr).toMatchObject({ is_error: false, result: "first" });
    oa.script({ events: oaStream(oaText("PARTIAL_REPLY"), oaIncomplete("content_filter")) });
    oa.script({ raw: [loadFixture("22-context-overflow").response.stream] });
    oa.script({ events: oaStream(oaText("<summary>SUMMARY</summary>"), oaCompleted()) }, { match: "<summary> block" });
    oa.script({ events: oaStream(oaText("after compaction"), oaCompleted()) });
    oa.script({ events: oaStream(oaText("EXTRA_REPLY"), oaCompleted()) }); // only a request too many takes this
    const r = await runMeowcode({ args: ["-p", "go on", "--model", "gpt-6.2-sol", "--resume", r0.result.session_id], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "after compaction" });
    const qs = oa.requests("responses");
    expect(qs.length).toBe(5); // turn one, go on (cut by the stop), its follow-up (overflows), the compaction request, the continued turn
    expect(qs[2].body.input.slice(-2)).toEqual([
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "PARTIAL_REPLY" }] },
      { role: "user", content: [{ type: "input_text", text: "continue" }] },
    ]);
    expect(qs.map(summarizes)).toEqual([false, false, false, true, false]);
    expect(JSON.stringify(qs[4].body.input)).toContain('{"type":"input_text","text":"go on"}');
    expect(JSON.stringify(qs.slice(3))).not.toContain("PARTIAL_REPLY"); // neither summarized nor kept: not answered over
    // shown once as it streamed, then the answer
    expect(r.events.filter((e) => e.type === "assistant").map((e) => e.message.content.map((b) => b.text).join(""))).toEqual(["PARTIAL_REPLY", "after compaction"]);
    // the transcript keeps the partial reply once, before the boundary; after it, only the summary and the answer
    const entries = transcript(home, r0.result.session_id);
    const boundary = entries.findIndex((e) => e.type === "system" && e.subtype === "compact_boundary");
    const said = entries.flatMap((e, i) => (e.type === "assistant" ? [[i, e.message.content.map((b) => b.text ?? "").join("")]] : []));
    expect(said.map(([, t]) => t)).toEqual(["first", "PARTIAL_REPLY", "after compaction"]);
    expect(said.map(([i]) => i < boundary)).toEqual([true, true, false]);
    expect(entries.filter((e, i) => i > boundary && e.type === "user" && e.isCompactSummary).length).toBe(1);
  }, 60000);

  test.skipIf(!BIN)("--model gpt runs gptDefault", async () => {
    fs.writeFileSync(path.join(home.configDir, ".claude.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(home.configDir, ".claude.json"), "utf8")), gptDefault: "gpt-6-luna" }));
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gpt"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false });
    expect(oa.requests("responses").map((q) => q.body.model)).toEqual(["gpt-6-luna"]);
  }, 60000);

  test.skipIf(!BIN)("start-up with a GPT default while signed out", async () => {
    seedOpenAI(home.configDir, { signedIn: false });
    const r = await runMeowcode({ args: ["-p", "hi"], env: { ...ENV, ANTHROPIC_MODEL: "gpt-6.2-sol" }, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: true, result: "GPT models need `/openai login`" });
    expect(oa.requests("responses").length).toBe(0);
    expect(fake.requests("anthropic").some((q) => /gpt/.test(q.body.model ?? ""))).toBe(false);
  }, 60000);

  test.skipIf(!BIN)("an expired token is refreshed before the request", async () => {
    seedOpenAI(home.configDir, { expiresAt: Math.floor(Date.now() / 1000) - 10 });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false });
    expect(oa.requests("token").length).toBe(1);
    expect(oa.requests("responses")[0].headers.authorization).toBe(`Bearer ${oa.auth.tokens().access}`);
  }, 60000);

  test.skipIf(!BIN)("the usage limit is printed as OpenAI said it, with the plan line, after one request", async () => {
    oa.script({ status: 429, json: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "You've hit your limit." } } });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("You've hit your limit.\nUsing ChatGPT plan. Manage usage: https://chatgpt.com/settings/usage");
    expect(oa.requests("responses").length).toBe(1);
  }, 60000);

  test.skipIf(!BIN)("switching provider both ways", async () => { // Review Focus 4
    fs.writeFileSync(path.join(home.cwd, "a.txt"), "A_1");
    fake.script("anthropic", claudeReply({ thinking: "plan", tool: { id: "toolu_01AAA", name: "Read", input: { file_path: path.join(home.cwd, "a.txt") } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "claude read it" }), { model: "opus" });
    const r1 = await runMeowcode({ args: ["-p", "read a.txt", "--model", "claude-opus-5-5", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "claude read it" });
    oa.script({ events: oaStream(oaCall({ callId: "call_9", name: "Read", args: { file_path: path.join(home.cwd, "a.txt") } }), oaCompleted()) });
    oa.script({ events: oaStream(oaText("gpt read it"), oaCompleted()) });
    const r2 = await runMeowcode({ args: ["-p", "again", "--model", "gpt-6.2-sol", "--resume", r1.result.session_id, "--allowedTools", "Read"], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false, result: "gpt read it" });
    const first = oa.requests("responses")[0].body.input;
    expect(first.find((i) => i.type === "function_call").call_id).toBe("toolu_01AAA");
    expect(first.some((i) => i.type === "reasoning")).toBe(false);
    fake.script("anthropic", claudeReply({ text: "back" }), { model: "opus" });
    const r3 = await runMeowcode({ args: ["-p", "back", "--model", "claude-opus-5-5", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r3.result?.is_error, r3.stderr).toBe(false);
    expect(JSON.stringify(fake.requests("anthropic").at(-1).body.messages)).toContain(encodeToolId("call_9"));
  }, 90000);

  test.skipIf(!BIN)("an image from Read follows the outputs", async () => {
    fs.writeFileSync(path.join(home.cwd, "red.png"), RED_PNG);
    oa.script({ events: oaStream(oaCall({ callId: "call_i", name: "Read", args: { file_path: path.join(home.cwd, "red.png") } }), oaCompleted()) });
    const r = await runMeowcode({ args: ["-p", "look", "--model", "gpt-6.2-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false });
    const input = oa.requests("responses")[1].body.input, at = input.findIndex((i) => i.type === "function_call_output");
    expect(input[at + 1]?.role).toBe("user");
    expect(input[at + 1].content.some((p) => p.type === "input_image" && p.detail === "auto")).toBe(true);
  }, 60000);

  test.skipIf(!BIN)("two misses in a row print the warning once, and it never reaches OpenAI", async () => {
    fs.writeFileSync(path.join(home.cwd, "note.txt"), "NOTE_42");
    // Four misses after the first request: the warning is queued after the third request and again (were it not once
    // only) after the fourth, which the loop still takes before the fifth. A row queued after the last request of a -p
    // run is never shown, so three calls could not tell once from every time.
    for (const n of [1, 2, 3, 4]) oa.script({ events: oaStream(oaCall({ callId: `call_${n}`, name: "Read", args: { file_path: path.join(home.cwd, "note.txt") } }), oaCompleted({ input: 5000 * n, cached: 0 })) });
    oa.script({ events: oaStream(oaText("done"), oaCompleted({ input: 25000, cached: 0 })) });
    const r = await runMeowcode({ args: ["-p", "read note.txt four times", "--model", "gpt-6.2-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "done" });
    expect(oa.requests("responses").length).toBe(5);
    // the row reaches -p's stream-json events (upstream does not filter it from headless output)
    expect(r.events.filter((e) => e.type === "system" && e.content === MISS_WARNING)).toEqual([expect.objectContaining({ subtype: "informational", level: "warning" })]);
    expect(JSON.stringify(oa.requests("responses"))).not.toContain("GPT prompt cache missed");
  }, 60000);

  // Controller ruling 60 (ruling 43's note): start-up lists a stale model cache only once upstream has decided the session
  // is interactive (patch 82 calls startUpDecided), so -p lists nothing. The seeded token is the fake's own and good for an
  // hour: a GET /models would be answered, so only the interactivity decision keeps it away.
  // Ruling 66: openaiView's null path through the binary. A skipped stop (content_filter) after some text makes the
  // fetch send a wire-only follow-up: the same request plus the partial reply and a user "continue". It is not history,
  // so the request after it must extend the one before it; compared with the follow-up itself it would be a break.
  test.skipIf(!BIN)("a skipped stop's follow-up is wire-only, and the chain stays append-only", async () => {
    fs.writeFileSync(path.join(home.cwd, "note.txt"), "NOTE_42");
    oa.script({ events: oaStream(oaText("part"), oaIncomplete("content_filter")) });
    oa.script({ events: oaStream(oaText(" rest"), oaCall({ callId: "call_s", name: "Read", args: { file_path: path.join(home.cwd, "note.txt") }, outputIndex: 1 }), oaCompleted()) });
    oa.script({ events: oaStream(oaText("done"), oaCompleted()) });
    const r = await runMeowcode({ args: ["-p", "read note.txt", "--model", "gpt-6.2-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "done" });
    const qs = oa.requests("responses");
    expect(qs.length).toBe(3); // the request, its follow-up, the turn after the tool
    expect(qs[1].body.input.slice(-2)).toEqual([
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "part" }] },
      { role: "user", content: [{ type: "input_text", text: "continue" }] },
    ]);
    expect(qs.map((q) => openaiView(q) === null)).toEqual([false, true, false]);
    expect(appendOnlyBreaks(qs, openaiView)).toEqual([]);
    expect(appendOnlyBreaks(qs, (q) => ({ head: null, items: q.body.input }))).toEqual([2]); // the null path is what keeps it clean
  }, 60000);

  // Ruling 68: an id the list does not hold never reaches the first-party route, and is never sent.
  const NO_LIST = "OpenAI is unavailable right now: the ChatGPT model list hasn't been fetched yet; run /openai models";
  const NOT_LISTED = "gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use.";
  const modelsFile = () => path.join(home.configDir, "providers", "openai-models.json");
  const sentNothing = () => {
    expect(fake.requests("anthropic")).toEqual([]);
    expect(oa.requests("responses")).toEqual([]);
    expect(oa.requests("token")).toEqual([]);
  };

  test.skipIf(!BIN)("no model cache: --model gpt-6.2-sol sends nothing anywhere and says the list isn't fetched", async () => {
    fs.rmSync(modelsFile());
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: true, result: NO_LIST });
    sentNothing();
  }, 60000);

  test.skipIf(!BIN)("no model cache: --model gpt sends nothing anywhere and says the list isn't fetched", async () => {
    fs.rmSync(modelsFile());
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gpt"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: true, result: NO_LIST });
    sentNothing();
  }, 60000);

  // A -p run never reloads the list (only an interactive start-up, /openai models and /openai login do), so
  // the reload is the one those make: the cache rewritten without the session's model, which it keeps as
  // dropped. In-process, reloadForeignList keeps the id owned too (test/providers-openai-models.test.js).
  for (const fallback of [false, true]) {
    test.skipIf(!BIN)(`a reload that drops the session's model: refused, nothing sent${fallback ? ", and no fallback to claude" : ""}`, async () => {
      const r1 = await runMeowcode({ args: ["-p", "hi", "--model", "gpt-6.2-sol"], env: ENV, ...home });
      expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "ok" });
      expect(oa.requests("responses").length).toBe(1);
      writeModelCache(CLIENT, [ROWS[1]], { nowS: Math.floor(Date.now() / 1000), file: modelsFile() });
      expect(JSON.parse(fs.readFileSync(modelsFile(), "utf8")).accounts[CLIENT].dropped.map((row) => row.id)).toEqual(["gpt-6.2-sol"]);
      fake.reset(); oa.reset();
      if (fallback) fake.script("anthropic", claudeReply({ text: "from claude" }), { model: "sonnet" });
      const extra = fallback ? ["--fallback-model", "claude-sonnet-5-5"] : [];
      const r2 = await runMeowcode({ args: ["-p", "again", "--model", "gpt-6.2-sol", "--resume", r1.result.session_id, ...extra], env: ENV, ...home });
      expect(r2.result, r2.stderr).toMatchObject({ is_error: true, result: NOT_LISTED });
      sentNothing();
    }, 90000);
  }

  // Ruling 72 (a): the gpt alias never moves a session to another GPT model. The resume restores the
  // model the session ran, the target the alias had, and refuses it once the list dropped it.
  test.skipIf(!BIN)("a gpt session whose target a later list drops: the resume is refused, never moved to another model", async () => {
    const r1 = await runMeowcode({ args: ["-p", "hi", "--model", "gpt"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "ok" });
    expect(oa.requests("responses").map((q) => q.body.model)).toEqual(["gpt-6.2-sol"]);
    writeModelCache(CLIENT, [ROWS[1]], { nowS: Math.floor(Date.now() / 1000), file: modelsFile() });
    fake.reset(); oa.reset();
    const r2 = await runMeowcode({ args: ["-p", "again", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: true, result: NOT_LISTED });
    sentNothing();
  }, 90000);

  // Ruling 72 (c): the binary writes the ownership ledger, and an id a list once gave stays OpenAI's
  // after the model cache is lost: refused, never sent to Anthropic.
  test.skipIf(!BIN)("an id a list once gave is still OpenAI's with no model cache: nothing reaches Anthropic", async () => {
    const CODEX = { id: "codex-mini-latest", displayName: "Codex Mini", imageInput: false, pdfInput: false };
    seedOpenAI(home.configDir, { rows: [...ROWS, CODEX] });
    const r1 = await runMeowcode({ args: ["-p", "hi", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "ok" });
    const ledger = path.join(home.configDir, "providers", "owned.json");
    expect(JSON.parse(fs.readFileSync(ledger, "utf8"))).toEqual({ version: 1, owned: { "gpt-6.2-sol": "openai", "gpt-6-luna": "openai", "codex-mini-latest": "openai" } });
    expect(fs.statSync(ledger).mode & 0o777).toBe(0o600);
    fs.rmSync(modelsFile()); fake.reset(); oa.reset();
    const r2 = await runMeowcode({ args: ["-p", "hi", "--model", "codex-mini-latest"], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: true, result: NO_LIST });
    sentNothing();
  }, 90000);

  test.skipIf(!BIN)("a -p run with a stale model list and a good token lists nothing and refreshes nothing", async () => {
    seedOpenAI(home.configDir, { fetchedAt: Math.floor(Date.now() / 1000) - MODEL_LIST_MAX_AGE_S - 60 });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "ok" });
    expect(oa.requests("responses").length).toBe(1);
    expect(oa.requests("models")).toEqual([]);
    expect(oa.requests("token")).toEqual([]);
  }, 60000);
});
