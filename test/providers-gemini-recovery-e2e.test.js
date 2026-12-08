import "./support/gemini-env.js";
// Gemini's recovery paths through the built binary (Plan 2 Task 8, fix round 1, ruling 125 I-1):
// a 401 that agy's refresh answers, a safety stop after some text, and a context overflow. As in
// providers-gemini-e2e.test.js, upstream's real loop runs against the fake provider's google face
// through the Gemini translator, the Google auth (geminiHome's fake secret-tool and agy) and the
// provider fetch. The google face's scripts are FIFO only: a Code Assist body has no messages for
// `match` to read, so each case queues its replies in the order the run asks for them.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped where there is no
// binary.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendOnlyBreaks, geminiView } from "./support/append-only.js";
import { startFakeProvider } from "./support/fake-provider.js";
import { GEMINI_TOKEN, GEMINI_TOKEN_MOVED, geminiHome, geminiReply, isGenerate } from "./support/gemini-env.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";

const KEYRING = "secret-tool lookup service gemini username antigravity";

// The texts of the run's assistant entries, in order, and the message ids they belong to. The
// answer is read from the stream: upstream's -p `result` is the last entry's, which a Gemini text
// turn's signature carrier can leave empty (Task 8's concern 1, Task 9's patch).
const assistantTexts = (r) => r.events.filter((e) => e.type === "assistant")
  .map((e) => ({ id: e.message.id, text: e.message.content.filter((b) => b.type === "text").map((b) => b.text).join("") }))
  .filter((e) => e.text);

describe.skipIf(!BIN)("gemini recovery through the binary", () => {
  let fake, home, ENV, calls;
  const setUp = async (opts) => {
    let env;
    ({ env, calls } = await geminiHome(home, fake, opts));
    ENV = {
      MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
      ANTHROPIC_BASE_URL: fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
      ...env,
    };
  };
  const generates = () => fake.requests("google").filter(isGenerate);

  beforeAll(async () => { fake = await startFakeProvider(); });
  beforeEach(() => {
    fake.reset();
    home = freshHome();
  });
  afterEach(() => { home.cleanup(); });
  afterAll(async () => { await fake?.close(); });

  test.skipIf(!BIN)("a 401 runs agy once, and the retry carries the token agy stored", async () => {
    await setUp({ agyMoves: true });
    fake.script("google", { status: 401, json: { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } } });
    fake.script("google", geminiReply([{ text: "after refresh" }]));
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "after refresh" });
    expect(generates().map((q) => q.headers.authorization)).toEqual([`Bearer ${GEMINI_TOKEN}`, `Bearer ${GEMINI_TOKEN_MOVED}`]);
    expect(calls()).toEqual([KEYRING, "agy models", KEYRING]);                       // one refresh, then the keyring again
    expect(JSON.stringify(generates()[1].body)).toBe(JSON.stringify(generates()[0].body));   // the same request, resent
  }, 60000);

  test.skipIf(!BIN)("a 401 that agy's refresh does not answer ends with Google's refused-token line", async () => {   // ruling 125
    await setUp();                                                                   // agy moves nothing
    fake.script("google", { status: 401, json: { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } } });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: true, result: "Google refused the token, and refreshing it through agy didn't help: sign in again in agy, then retry." });
    expect(generates().length).toBe(1);
    expect(calls()).toEqual([KEYRING, "agy models", KEYRING]);
  }, 60000);

  test.skipIf(!BIN)("a safety stop after some text: one wire-only follow-up, one reply, and the resume stays append-only", async () => {
    await setUp();
    fake.script("google", geminiReply([{ text: "part one" }], { finish: "SAFETY" }));
    fake.script("google", geminiReply([{ text: " and part two" }]));
    const r1 = await runMeowcode({ args: ["-p", "tell me", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false });
    const said = assistantTexts(r1);
    expect(said.map((e) => e.text).join("")).toBe("part one and part two");
    expect(new Set(said.map((e) => e.id)).size).toBe(1);                            // one reply, not two
    let qs = generates();
    expect(qs.length).toBe(2);                                                       // exactly one follow-up
    expect(qs[1].body.request.contents.slice(-2)).toEqual([
      { role: "model", parts: [{ text: "part one" }] },
      { role: "user", parts: [{ text: "continue" }] },
    ]);
    expect(qs.map((q) => geminiView(q) === null)).toEqual([false, true]);            // the follow-up is not history
    fake.script("google", geminiReply([{ text: "resumed" }]));
    const r2 = await runMeowcode({ args: ["-p", "go on", "--model", "gemini-4-neon", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false });
    expect(assistantTexts(r2).at(-1).text).toBe("resumed");
    qs = generates();
    expect(qs.length).toBe(3);
    expect(appendOnlyBreaks(qs, geminiView)).toEqual([]);
    // the reply was kept whole: the resumed request replays both parts in one model turn
    expect(qs[2].body.request.contents.find((c) => c.role === "model").parts.map((p) => p.text).join("")).toBe("part one and part two");
  }, 90000);

  test.skipIf(!BIN)("a context overflow gets upstream's prompt-too-long answer, and the request is not sent again", async () => {
    await setUp();
    fake.script("google", { status: 400, json: { error: { code: 400, message: "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", status: "INVALID_ARGUMENT" } } });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "gemini-4-neon"], env: ENV, ...home });
    expect(r.result?.is_error, r.stderr).toBe(true);
    expect(r.result.result).toMatch(/prompt is too long/i);
    expect(generates().length).toBe(1);
  }, 60000);
});
