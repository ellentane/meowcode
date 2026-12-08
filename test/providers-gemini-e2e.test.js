import "./support/gemini-env.js";
// Gemini turns end to end through the built binary (Plan 2 Task 8): upstream's real query loop runs
// against the fake provider's google face through the Gemini translator, the Google auth (the fake
// secret-tool and agy of geminiHome) and the provider fetch, with every Anthropic credential set to
// a marker and Claude's calls on the anthropic face. The google face's scripts are FIFO only: a
// Code Assist body has no messages for `match` to read, so each case queues its replies in the
// order the run asks for them.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. The binary cases run one at
// a time and are skipped where there is no binary.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { AUTH_MESSAGES } from "../customize/added/src/meow-gemini-auth.js";
import { GEMINI_USER_AGENT, geminiHeaders } from "../customize/added/src/meow-gemini-api.js";
import { SKIP_SIGNATURE, SYSTEM_POINTER } from "../customize/added/src/meow-gemini-wire.js";
import { appendOnlyBreaks, geminiView } from "./support/append-only.js";
import { claudeReply, controlHeaderNames, startFakeProvider } from "./support/fake-provider.js";
import { GEMINI_TOKEN, fixture, geminiHome, geminiReply, isGenerate } from "./support/gemini-env.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";

// Plan 1a Task 10 (controller ruling 60): a resume does not rebuild the system prompt, so a resumed
// run's first request may not break the chain.
const RESUME_REBUILDS_SYSTEM = false;

// A 1x1 PNG (RGB, 8 bits), built here so no binary fixture is needed.
const PIXEL_PNG = (() => {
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
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const pixels = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
})();

const call = (id, file, sig) => ({ functionCall: { id, name: "Read", args: { file_path: file } }, ...(sig ? { thoughtSignature: sig } : {}) });
// Every functionCall part of a request's contents.
const callParts = (q) => q.body.request.contents.flatMap((c) => c.parts.filter((p) => p.functionCall));
// The text of the run's last assistant entry that has any: what the turn answered. A Gemini text
// turn ends on its `on: "end"` signature carrier, an empty thinking entry after the text (spec 7);
// patch 88 (ruling 124) has the -p `result` pass over it, so each case checks both agree.
const answer = (r) => r.events.filter((e) => e.type === "assistant").map((e) => e.message.content.filter((b) => b.type === "text").map((b) => b.text).join("")).filter(Boolean).at(-1);
// The contents with every thoughtSignature taken out.
const unsigned = (q) => JSON.parse(JSON.stringify(q.body.request.contents, (key, value) => (key === "thoughtSignature" ? undefined : value)));

describe("geminiView", () => {
  const body = (contents, over = {}) => ({ body: { project: "p", model: "gemini-4-neon-low", request: { contents, systemInstruction: { role: "user", parts: [{ text: "S" }] }, generationConfig: { maxOutputTokens: 1 }, ...over } } });
  const u = (t) => ({ role: "user", parts: [{ text: t }] });
  const m = (t) => ({ role: "model", parts: [{ text: t }] });

  test("the head is model, systemInstruction, tools and generationConfig; the items are the contents", () => {
    const q = body([u("1"), m("2")]);
    expect(geminiView(q)).toEqual({ head: { model: "gemini-4-neon-low", systemInstruction: q.body.request.systemInstruction, tools: undefined, generationConfig: { maxOutputTokens: 1 } }, items: q.body.request.contents });
    expect(appendOnlyBreaks([q, body([u("1"), m("2")], { generationConfig: { maxOutputTokens: 2 } })], geminiView)).toEqual([1]);
    expect(appendOnlyBreaks([q, { body: { ...body([u("1"), m("2")]).body, model: "gemini-4-neon-high" } }], geminiView)).toEqual([1]);
    expect(appendOnlyBreaks([q, body([u("1"), m("2"), u("3")])], geminiView)).toEqual([]);
  });

  test("a wire-only tail is not history: the follow-up's continue and the continue-from note", () => {
    expect(geminiView(body([u("1"), m("partial"), u("continue")]))).toBeNull();
    expect(geminiView(body([u("1"), u("continue from: partial")]))).toBeNull();
    expect(geminiView(body([u("continue"), m("2")]))).not.toBeNull();             // only as the last content
    expect(geminiView(body([u("1"), { role: "user", parts: [{ text: "continue" }, { text: "x" }] }]))).not.toBeNull();
    expect(geminiView(body([u("1"), { role: "user", parts: [{ text: "continue", thoughtSignature: "s" }] }]))).not.toBeNull();
    expect(geminiView({})).toBeNull();
  });
});

describe.skipIf(!BIN)("gemini turns through the binary", () => {
  let fake, home, ENV, calls;
  const BASE = () => ({
    MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
    ANTHROPIC_BASE_URL: fake.anthropicUrl,
    ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
    ANTHROPIC_AUTH_TOKEN: "SEAMTOKEN",
    ANTHROPIC_CUSTOM_HEADERS: "X-Seam-Custom: SEAMCUSTOM",
    MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
  });
  const setUp = async (opts) => {
    let env;
    ({ env, calls } = await geminiHome(home, fake, opts));
    ENV = { ...BASE(), ...env };
  };
  const generates = () => fake.requests("google").filter(isGenerate);

  beforeAll(async () => { fake = await startFakeProvider(); });
  beforeEach(async () => {
    fake.reset();
    home = freshHome();
    await setUp();
  });
  afterEach(() => { home.cleanup(); });
  afterAll(async () => { await fake?.close(); });

  test.skipIf(!BIN)("a Gemini tool turn: agy's User-Agent, the envelope, the system part, the wire id, the signature back", async () => {
    const note = path.join(home.cwd, "note.txt");
    fs.writeFileSync(note, "NOTE_G");
    fake.script("google", geminiReply([call("call_1", note, "SIG-1"), { text: "" }]));
    fake.script("google", geminiReply([{ text: "read it" }, { text: "", thoughtSignature: "SIG-2" }]));
    const r = await runMeowcode({ args: ["-p", "read note.txt", "--model", "gemini-4-hydrogen", "--effort", "low", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "read it" }); expect(answer(r)).toBe("read it");
    const [q1, q2] = generates();
    expect(generates().length).toBe(2);
    expect(Object.keys(q1.headers).sort()).toEqual(await controlHeaderNames(fake, geminiHeaders("x")));
    expect([q1.headers["user-agent"], q1.headers.authorization]).toEqual([GEMINI_USER_AGENT, `Bearer ${GEMINI_TOKEN}`]);
    expect(q1.path).toBe("/google/v1internal:streamGenerateContent");
    expect(Object.keys(q1.body)).toEqual(["project", "model", "request"]);
    expect([q1.body.project, q1.body.model]).toEqual(["proj-test", "gemini-4-hydrogen-low"]);
    expect(q1.body.request.generationConfig).toEqual({ maxOutputTokens: 262144, thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" } });
    expect(q1.body.request.contents[0].parts[0].text.startsWith("<system_instructions>\n")).toBe(true);
    expect(q1.body.request.systemInstruction).toEqual({ role: "user", parts: [{ text: SYSTEM_POINTER }] });
    expect(JSON.stringify(fake.requests("google"))).not.toMatch(/x-anthropic-billing-header|SEAMKEY|SEAMTOKEN|SEAMCUSTOM/);
    expect(q2.body.request.contents.find((c) => c.role === "model").parts[0]).toEqual(call("call_1", note, "SIG-1"));
    expect(JSON.stringify(q2.body.request.contents.at(-1))).toContain("NOTE_G");
    for (const q of fake.requests("google")) expect(q.headers["user-agent"]).toBe(GEMINI_USER_AGENT);
    expect(calls()).toEqual(["secret-tool lookup service gemini username antigravity"]);   // read once, held for the run
  }, 60000);

  test.skipIf(!BIN)("append-only across a resume; the only break is the effort change", async () => {
    const note = path.join(home.cwd, "note.txt");
    fs.writeFileSync(note, "NOTE_G");
    fake.script("google", geminiReply([call("call_1", note, "SIG-1"), { text: "" }]));
    fake.script("google", geminiReply([{ text: "first" }, { text: "", thoughtSignature: "SIG-2" }]));
    const r1 = await runMeowcode({ args: ["-p", "read note.txt", "--model", "gemini-4-hydrogen", "--effort", "low", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "first" }); expect(answer(r1)).toBe("first");
    fake.script("google", geminiReply([{ text: "second" }, { text: "", thoughtSignature: "SIG-3" }]));
    const r2 = await runMeowcode({ args: ["-p", "and now?", "--model", "gemini-4-hydrogen", "--effort", "low", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false, result: "second" }); expect(answer(r2)).toBe("second");
    fake.script("google", geminiReply([{ text: "third" }]));
    const r3 = await runMeowcode({ args: ["-p", "think harder", "--model", "gemini-4-hydrogen", "--effort", "high", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r3.result, r3.stderr).toMatchObject({ is_error: false, result: "third" }); expect(answer(r3)).toBe("third");
    const qs = generates();
    expect(qs.length).toBe(4);
    expect(appendOnlyBreaks(qs.slice(0, 3), geminiView).filter((i) => !(RESUME_REBUILDS_SYSTEM && i === 2))).toEqual([]);
    expect(appendOnlyBreaks(qs, geminiView).filter((i) => !(RESUME_REBUILDS_SYSTEM && i === 2))).toEqual([3]);
    expect([qs[2].body.model, qs[3].body.model]).toEqual(["gemini-4-hydrogen-low", "gemini-4-hydrogen-high"]);
    // the signatures come back on each resumed request: SIG-1 on its call, and each `on: "end"`
    // carrier as an empty signed text part right after its turn's text
    const modelParts = (q) => q.body.request.contents.filter((c) => c.role === "model").map((c) => c.parts);
    const callTurn = [call("call_1", note, "SIG-1")];
    const first = [{ text: "first" }, { text: "", thoughtSignature: "SIG-2" }];
    expect(modelParts(qs[2])).toEqual([callTurn, first]);
    expect(modelParts(qs[3])).toEqual([callTurn, first, [{ text: "second" }, { text: "", thoughtSignature: "SIG-3" }]]);
    expect(qs[3].body.request.generationConfig.thinkingConfig.thinkingLevel).toBe("HIGH");
    // only the head moved: the history the effort change sends is the one before it, extended
    expect(appendOnlyBreaks(qs, (q) => ({ head: null, items: q.body.request.contents }))).toEqual([]);
  }, 120000);

  test.skipIf(!BIN)("--model gemini runs geminiDefault", async () => {
    const file = path.join(home.configDir, ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), geminiDefault: "gemini-4-carbon" }));
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "ok" }); expect(answer(r)).toBe("ok");
    expect(generates().map((q) => q.body.model)).toEqual(["gemini-4-carbon-medium"]);
  }, 60000);

  test.skipIf(!BIN)("an image read by a tool goes in a user part after the responses", async () => {
    const png = path.join(home.cwd, "pixel.png");
    fs.writeFileSync(png, PIXEL_PNG);
    fake.script("google", geminiReply([call("call_i", png, "SIG-I"), { text: "" }]));
    fake.script("google", geminiReply([{ text: "seen" }]));
    const r = await runMeowcode({ args: ["-p", "look at pixel.png", "--model", "gemini-4-hydrogen", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "seen" }); expect(answer(r)).toBe("seen");
    const last = generates()[1].body.request.contents.at(-1);
    expect(last.role).toBe("user");
    expect(last.parts.map((p) => Object.keys(p)[0])).toEqual(["functionResponse", "inlineData"]);
    expect(last.parts[0].functionResponse).toMatchObject({ id: "call_i", name: "Read" });
    expect(last.parts[1].inlineData.mimeType).toBe("image/png");
  }, 60000);

  test.skipIf(!BIN)("the missing-signature 400 is retried once with the skip value on every call, and the mode sticks", async () => {
    const a = path.join(home.cwd, "a.txt"), b = path.join(home.cwd, "b.txt");
    fs.writeFileSync(a, "A_1"); fs.writeFileSync(b, "B_2");
    fake.script("google", geminiReply([call("call_a", a, "SIG-1"), { text: "" }]));
    fake.script("google", { status: 400, json: fixture("error-400-missing-signature.json").response.body });
    fake.script("google", geminiReply([call("call_b", b, "SIG-3"), { text: "" }]));
    fake.script("google", geminiReply([{ text: "done" }]));
    const r = await runMeowcode({ args: ["-p", "read a.txt then b.txt", "--model", "gemini-4-hydrogen", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "done" }); expect(answer(r)).toBe("done");
    const qs = generates();
    expect(qs.length).toBe(4);
    expect(callParts(qs[1]).map((p) => p.thoughtSignature)).toEqual(["SIG-1"]);
    expect(unsigned(qs[2])).toEqual(unsigned(qs[1]));                                // the retry: the same contents but for signatures
    expect(callParts(qs[2]).map((p) => p.thoughtSignature)).toEqual([SKIP_SIGNATURE]);
    // sticky for the session's cacheKey: SIG-3's call goes with the skip value too
    expect(callParts(qs[3]).map((p) => [p.functionCall.id, p.thoughtSignature])).toEqual([["call_a", SKIP_SIGNATURE], ["call_b", SKIP_SIGNATURE]]);
  }, 60000);

  // Ruling 124, patch 88: the carrier spec 7 puts after a text turn's text is the last entry
  // upstream's print loop sees, and the loop set the -p result from the last entry's last block,
  // so the result was "" (Task 8, concern 1). The loop now passes over an entry of carriers only.
  test.skipIf(!BIN)("ruling 124, patch 88: a text turn ending on its signature carrier gives its text as the -p result", async () => {
    fake.script("google", geminiReply([{ text: "carried" }, { text: "", thoughtSignature: "SIG-E" }]));
    const r1 = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "carried" });
    expect(answer(r1)).toBe("carried");
    expect(r1.events.filter((e) => e.type === "assistant").at(-1).message.content.map((b) => b.type)).toEqual(["thinking"]);
    fake.script("google", geminiReply([{ text: "plain" }]));                        // no carrier: the text, as before
    const r2 = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false, result: "plain" });
  }, 60000);

  test.skipIf(!BIN)("the bare 429 ends the turn with the 429 line after one request", async () => {
    fake.script("google", { status: 429, json: fixture("error-429-bare.json").response.body });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("Google answered 429 RESOURCE_EXHAUSTED with no retry delay: the plan's quota is spent, or Google refused the request's content. /gemini status shows the quota.");
    expect(generates().length).toBe(1);
  }, 60000);

  test.skipIf(!BIN)("403 SUBSCRIPTION_REQUIRED prints Google's refusal", async () => {
    const body = fixture("error-403-subscription.json").response.body;
    fake.script("google", { status: 403, json: body });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe(`Google refused the Antigravity plan request (SUBSCRIPTION_REQUIRED): ${body.error.message}`);
    expect(r.result.is_error).toBe(true);
    expect(generates().length).toBe(1);
  }, 60000);

  test.skipIf(!BIN)("a locked keyring ends the turn with the locked message after one keyring read", async () => {   // Review Focus 2
    await setUp({ keyring: "locked" });
    const t0 = Date.now();
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: true, result: AUTH_MESSAGES.keyring_locked() });
    expect(fake.requests("google")).toEqual([]);
    expect(calls()).toEqual(["secret-tool lookup service gemini username antigravity"]);
    expect(Date.now() - t0).toBeLessThan(15000);
  }, 60000);

  test.skipIf(!BIN)("a token near expiry is refreshed through agy before the request", async () => {
    await setUp({ expiresInMs: 60e3 });                                              // inside the 5-minute margin
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "ok" }); expect(answer(r)).toBe("ok");
    // the fake agy moves nothing, so the old token is used until it expires (spec section 10)
    expect(calls()).toEqual(["secret-tool lookup service gemini username antigravity", "agy models", "secret-tool lookup service gemini username antigravity"]);
    expect(generates().map((q) => q.headers.authorization)).toEqual([`Bearer ${GEMINI_TOKEN}`]);
  }, 60000);

  test.skipIf(!BIN)("a stale list is fetched once in the background after the first token, with agy's headers", async () => {
    await setUp({ listFetchedAgoMs: 2 * 3600e3 });
    const before = JSON.parse(fs.readFileSync(path.join(home.configDir, "providers", "models-google.json"), "utf8")).fetchedAt;
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "ok" }); expect(answer(r)).toBe("ok");
    const lists = fake.requests("google").filter((q) => q.path.endsWith(":fetchAvailableModels"));
    expect(lists.map((q) => [q.body, q.headers.authorization, q.headers["user-agent"]])).toEqual([[{ project: "proj-test" }, `Bearer ${GEMINI_TOKEN}`, GEMINI_USER_AGENT]]);
    expect(Object.keys(lists[0].headers).sort()).toEqual(await controlHeaderNames(fake, geminiHeaders("x")));
    expect(JSON.parse(fs.readFileSync(path.join(home.configDir, "providers", "models-google.json"), "utf8")).fetchedAt).toBeGreaterThan(before);
  }, 60000);

  test.skipIf(!BIN)("a Claude-only session with Gemini linked never calls Google nor runs secret-tool or agy", async () => {
    await setUp({ listFetchedAgoMs: 2 * 3600e3 });
    fake.script("anthropic", claudeReply({ text: "claude here" }), { model: "opus" });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "claude-opus-5-5"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "claude here" }); expect(answer(r)).toBe("claude here");
    expect(fake.requests("google").length).toBe(0);
    expect(calls()).toEqual([]);
  }, 60000);

  test.skipIf(!BIN)("not linked: --model gemini-4-neon answers the login line and sends nothing", async () => {   // I1
    fs.rmSync(path.join(home.configDir, "providers", "google.json"));
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: true, result: "Gemini models need `/gemini login`" });
    expect(fake.requests("google")).toEqual([]);
    expect(fake.requests("anthropic").some((q) => /gemini/.test(q.body.model ?? ""))).toBe(false);
    expect(calls()).toEqual([]);
  }, 60000);
});
