// Patch 78 (provider errors) on the files a build produced: a marked provider error (HTTP 422 or
// an in-stream `error` event carrying `meow_provider`) is shown as its own message, is not sent
// again from the stream-failure path, and upstream's fallback-model machinery never crosses from
// a registry model to Claude or back (decision 6: no silent fallback). The binary cases run the
// real query loop against the fake provider.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped only where there
// is no tree at all.
import "./support/provider-env.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/78-provider-errors.js";
import { isMarkedProviderError, isProviderOverflowError, markedErrorBody, overflowBody, streamOverflowBody } from "../customize/added/src/meow-provider-seam.js";
import { foldDeadlineMs, useUpstreamApiTimeout } from "../customize/added/src/meow-provider-fetch.js";
import { fail, finish, open, startFakeProvider, text } from "./support/fake-provider.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { CPC, ENGINE, SRC, cpcLink, engineLink, freshCatalog } from "./support/upstream.js";

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;

const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");

// The text of an API error message's content.
const textOf = (message) => (message?.message?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("");

// The first statement of the top-level function holding `needle`: its first line after the
// opening brace, trimmed (an inserted statement is one line).
function firstStatement(text, needle) {
  const at = text.indexOf(needle);
  const head = text.lastIndexOf("\nfunction ", at);
  const open = text.indexOf("{\n", head);
  return text.slice(open + 2, text.indexOf("\n", open + 2)).trim();
}

// The config leaves buildAvailabilityFallbackChain and getFallbackModelConfig read, found by
// running them: the session's model-access fallback state, a class instance per session host
// (which the linker cannot build). A fresh session: no ladder registered, nothing refused or
// configured.
const freshFallbackState = () => ({
  ladders: new Map(), rungIndex: new Map(), refused: new Map(), unprovenRefusals: new Map(), answeredAt: new Map(), formerHeads: new Set(), configured: new Set(),
  chainStepDowns: new Set(), sessionFallbacks: [], tierMoveListeners: new Set(), checks: new Map(), conversationSizes: new Map(), failedChecks: new Map(),
});
const FALLBACK_STANDS = { getModelAccessFallbackState: freshFallbackState };
// formatApiErrorResult tests its error against these classes: DesignOauthLockContendedError and
// ImageSizeError are defined in the engine (the linker takes functions and values, not classes);
// ImageResizeError is imported, so it links for real
const FORMAT_STANDS = { DesignOauthLockContendedError: class extends Error {}, ImageSizeError: class extends Error {} };

const FIRST_PARTY = { shouldUseFirstPartyBaseUrl: () => true };

const E2E_ENV = (fake) => ({ MEOWCODE_FAKE_PROVIDER: fake.fakeUrl, ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: "sk-ant-SEAMKEY", MEOWCODE_PROVIDER_TIME_SCALE: "0.01" });

let fake;
beforeAll(async () => {
  fake = await startFakeProvider();
  if (present) await freshCatalog();
});
beforeEach(() => fake.reset());
afterAll(async () => {
  await fake?.close();
  removeTrees();
});

suite("provider errors (patch 78)", () => {
  // parsing the engine and cpc takes tens of seconds on a loaded machine
  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: [ENGINE, CPC], patchId: "provider-errors" }), 180000);

  test("a marked error prints verbatim, before the stream and in it", async () => {
    const { APIError } = await import(path.join(SRC, "services/api/api-errors.js")); // the SDK's class; `this.error` holds the body
    const format = (await engineLink(FORMAT_STANDS)).get("formatApiErrorResult");
    const body = markedErrorBody("fake", { kind: "terminal", code: "x", message: "Fake provider is unavailable right now: upstream 503" });
    const preStream = APIError.generate(422, body, undefined, new Headers());
    const inStream = new APIError(undefined, body, undefined, new Headers(), "api_error"); // as session:1550 builds it; generate() would give a connection error
    for (const err of [preStream, inStream]) expect(textOf(format(err, "fake-sol", {}))).toBe("Fake provider is unavailable right now: upstream 503");
    const unmarked = APIError.generate(422, { type: "error", error: { type: "api_error", message: "plain" } }, undefined, new Headers());
    expect(isMarkedProviderError(unmarked)).toBe(false);
    expect(firstStatement(read(ENGINE), "A mod's http.fetch hook stopped this request")).toContain("// meowcode: provider-errors format");
  }, 60000);

  // The stream row as the build wrote it: the line right before the server-error test.
  const STREAM_ROW = /if \(isMarkedProviderError\((\w+)\) \|\| isProviderOverflowError\(\1\)\) \{ yield\* ([\w$]+)\(\{ responseUnfinished: true \}\); throw \1; \} \/\/ meowcode: provider-errors stream\n *$/;
  const streamRow = () => {
    const text = read(ENGINE), at = text.indexOf("let isServerError = isOverloadedError(error)");
    return text.slice(text.lastIndexOf("\n", text.lastIndexOf("\n", at) - 1) + 1, at);
  };

  test("the stream stop sits right before the server-error test", () => {
    expect(streamRow()).toMatch(STREAM_ROW);
  });

  // Ruling 63: the row stops an in-stream overflow carrying the seam's overflow marker as it stops
  // a marked error (upstream would otherwise send it again without streaming, and it would
  // overflow again), and leaves every other error, an unmarked overflow included, to upstream.
  test("the stream row stops a marked error and a marked overflow, and nothing else", async () => {
    const { APIError } = await import(path.join(SRC, "services/api/api-errors.js"));
    const [, err, finish] = STREAM_ROW.exec(streamRow());
    const line = streamRow().trim();
    // the row as written, in a generator of the same shape: it stops (throws the error) or upstream goes on
    const run = new Function("isMarkedProviderError", "isProviderOverflowError", `return function* (${err}, ${finish}) { ${line}\n return "upstream"; };`)(isMarkedProviderError, isProviderOverflowError);
    const outcome = (error) => {
      const finished = [];
      try {
        const it = run(error, function* (opts) { finished.push(opts); });
        let step;
        do step = it.next(); while (!step.done);
        return { went: step.value, finished };
      } catch (thrown) {
        return { stopped: thrown === error, finished };
      }
    };
    // as session:1554 builds an in-stream error: the event's body as `error`, its error.type as the type
    const inStream = (body) => new APIError(undefined, body, undefined, new Headers(), body.error.type);
    const overflow = overflowBody({ tokens: 210000, limit: 190000, estimate: 1 });
    for (const error of [inStream(streamOverflowBody(overflow)), inStream(markedErrorBody("openai", { kind: "terminal", message: "stop now" }))])
      expect(outcome(error)).toEqual({ stopped: true, finished: [{ responseUnfinished: true }] });
    for (const error of [inStream(overflow), inStream({ type: "error", error: { type: "api_error", message: "Overloaded" } }), APIError.generate(400, overflow, undefined, new Headers()), new Error("socket hang up")])
      expect(outcome(error)).toEqual({ went: "upstream", finished: [] });
  });

  // Ruling 63: once stopped, the in-stream overflow meets upstream's formatting as a 400's overflow
  // does: the same prompt-too-long message, and the same token counts for reactive compaction.
  test("an in-stream marked overflow formats and parses as a 400's overflow does", async () => {
    const { APIError } = await import(path.join(SRC, "services/api/api-errors.js"));
    const engine = await engineLink(FORMAT_STANDS);
    const format = engine.get("formatApiErrorResult"), overage = engine.get("getPromptTokenOverage");
    const overflow = overflowBody({ tokens: 210000, limit: 190000, estimate: 1 });
    const http = format(APIError.generate(400, overflow, undefined, new Headers()), "gpt-6.2-sol", {});
    const stream = format(new APIError(undefined, streamOverflowBody(overflow), undefined, new Headers(), "invalid_request_error"), "gpt-6.2-sol", {});
    expect(textOf(stream)).toBe(textOf(http));
    expect(textOf(stream)).toMatch(/^Prompt is too long/);
    expect(stream.errorDetails).toContain("prompt is too long: 210000 tokens > 190000 maximum");
    expect([overage(stream), overage(http)]).toEqual([20000, 20000]);
  }, 60000);

  // Final review I1: the fold deadline reads upstream's own non-streaming timeout.
  // A marked error never reaches upstream's retry hooks: one of them (the server classifier's
  // probe) would send a 422 on a request carrying its beta once more, and turn the check off.
  test("the retry decision returns before its hooks for a marked error", async () => {
    const lines = read(ENGINE).split("\n");
    const at = lines.findIndex((l) => l.endsWith("// meowcode: provider-errors retry-hooks"));
    expect(at).toBeGreaterThan(-1);
    const [, err] = /^\s*if \(isMarkedProviderError\(([\w$]+)\)\) return; \/\/ meowcode: provider-errors retry-hooks$/.exec(lines[at]) ?? [];
    expect(err).toBeTruthy();
    const [, hook] = /^\s*for \(let ([\w$]+) of [\w$]+\) \{$/.exec(lines[at + 1]) ?? [];
    expect(hook).toBeTruthy();
    expect(lines[at + 2].trim()).toMatch(new RegExp(`^let [\\w$]+ = await ${hook.replace(/\$/g, "\\$")}\\(${err.replace(/\$/g, "\\$")}, `));
    const { APIError } = await import(path.join(SRC, "services/api/api-errors.js"));
    const marked = new APIError(422, markedErrorBody("fake", { kind: "terminal", message: "no" }), "422 no", new Headers());
    const run = (e) => new Function("isMarkedProviderError", err, `${lines[at]}\nreturn "hooks";`)(isMarkedProviderError, e);
    expect(run(marked)).toBeUndefined();
    expect(run(new APIError(422, { type: "error", error: { type: "invalid_request_error", message: "no" } }, "422 no", new Headers()))).toBe("hooks");
  });

  test("the fold deadline is 90% of the timeout upstream's non-streaming fallback uses", async () => {
    const lines = read(ENGINE).split("\n").filter((l) => l.endsWith("// meowcode: provider-errors fold-timeout"));
    expect(lines.length).toBe(1);
    const [, name] = /^useUpstreamApiTimeout\(([\w$]+)\);/.exec(lines[0]);
    const saved = { API_TIMEOUT_MS: process.env.API_TIMEOUT_MS, CLAUDE_CODE_REMOTE: process.env.CLAUDE_CODE_REMOTE };
    try {
      useUpstreamApiTimeout((await engineLink()).get(name));
      process.env.API_TIMEOUT_MS = "20000";
      expect(foldDeadlineMs(600000)).toBe(18000);
      delete process.env.API_TIMEOUT_MS;
      useUpstreamApiTimeout((await engineLink({ parseIntegerWithDefault: () => undefined })).get(name));
      process.env.CLAUDE_CODE_REMOTE = "1";
      expect(foldDeadlineMs(600000)).toBe(108000);
      delete process.env.CLAUDE_CODE_REMOTE;
      expect(foldDeadlineMs(600000)).toBe(270000);
    } finally {
      useUpstreamApiTimeout(null);
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }, 60000);

  test("no fallback crosses providers", async () => {
    const cpc = await cpcLink({ isModelFallbackDisabled2: () => false, setConfiguredModels: () => {}, ...FALLBACK_STANDS });
    expect(cpc.get("buildAvailabilityFallbackChain")("fake-sol", ["claude-sonnet-5"])).toEqual(["fake-sol"]);
    expect(cpc.get("buildAvailabilityFallbackChain")("claude-opus-5-5", ["fake-sol", "claude-sonnet-5"])).not.toContain("fake-sol");
    expect(cpc.get("getFallbackModelConfig")("fake-sol", "claude-sonnet-5")).toEqual({});
    expect(cpc.get("getFallbackModelConfig")("claude-opus-5-5", "fake-sol")).toEqual({});
    expect((await engineLink()).get("canFallbackToModel")("claude-opus-5-5", "fake-sol")).toBe(false);
  }, 60000);

  test("a Claude model's fallbacks are unchanged", async () => {
    const cpc = await cpcLink({ isModelFallbackDisabled2: () => false, setConfiguredModels: () => {}, ...FALLBACK_STANDS });
    const chain = cpc.get("buildAvailabilityFallbackChain")("claude-opus-5-5", ["claude-sonnet-5"]);
    expect(chain[0]).toBe("claude-opus-5-5");
    // the chain the lines leave for Claude ids is upstream's own: the patched function with the
    // two lines made inert gives the same answer
    const upstream = await cpcLink({ isModelFallbackDisabled2: () => false, setConfiguredModels: () => {}, ...FALLBACK_STANDS, foreignProviderOf: () => null });
    expect(chain).toEqual(upstream.get("buildAvailabilityFallbackChain")("claude-opus-5-5", ["claude-sonnet-5"]));
    expect(cpc.get("getFallbackModelConfig")("claude-opus-5-5", "claude-sonnet-5")).toEqual(upstream.get("getFallbackModelConfig")("claude-opus-5-5", "claude-sonnet-5"));
    // a first-party session: whether its base URL is the default reads its API key (config)
    const engine = await engineLink(FIRST_PARTY), plain = await engineLink({ ...FIRST_PARTY, foreignProviderOf: () => null });
    expect(engine.get("canFallbackToModel")("claude-opus-5-5", "claude-sonnet-5")).toBe(plain.get("canFallbackToModel")("claude-opus-5-5", "claude-sonnet-5"));
  }, 60000);

  describe.skipIf(!BIN)("on the binary, against the fake provider", () => {
    let home;
    beforeEach(() => {
      home = freshHome();
    });
    afterEach(() => home.cleanup());

    test("terminal error before the stream: verbatim, one request", async () => {
      fake.script("fake", { status: 429, json: { error: { kind: "terminal", message: "weekly cap reached" } } });
      const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol"], env: E2E_ENV(fake), ...home });
      expect(r.result).toMatchObject({ is_error: true, result: "weekly cap reached" });
      expect(fake.requests("fake").length).toBe(1);
    }, 60000);

    test("retryable exhausted: four requests, then the unavailable line", async () => {
      for (let i = 0; i < 4; i++) fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "upstream 503" } } });
      const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol"], env: E2E_ENV(fake), ...home });
      expect(r.result.result).toBe("Fake provider is unavailable right now: upstream 503");
      expect(fake.requests("fake").length).toBe(4);
    }, 60000);

    test("a foreign 5xx with --fallback-model sonnet stays foreign and stops", async () => {
      for (let i = 0; i < 4; i++) fake.script("fake", { status: 503, json: { error: { kind: "retryable", message: "upstream 503" } } });
      const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol", "--fallback-model", "sonnet"], env: E2E_ENV(fake), ...home });
      expect(r.result.result).toBe("Fake provider is unavailable right now: upstream 503");
      expect(fake.requests("anthropic").some((q) => /sonnet/.test(q.body.model ?? ""))).toBe(false);
    }, 60000);

    // Final review I1: a drop in the first open block makes upstream re-send without streaming;
    // a folded reply that outlasts the deadline must end marked before upstream's own cut
    // (API_TIMEOUT_MS here, 10 s), or upstream aborts it and sends it again.
    test("a folded re-send past its deadline ends marked before upstream's cut, not re-sent", async () => {
      fake.script("fake", { events: [...open("partial"), { drop: true }] });
      for (let i = 0; i < 3; i++) fake.script("fake", { events: [{ sleep: 25000 }, ...text("late"), finish({ kind: "end_turn" })] });
      const t0 = performance.now();
      const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol"], env: { ...E2E_ENV(fake), API_TIMEOUT_MS: "10000" }, ...home, timeoutMs: 40000 });
      const took = performance.now() - t0;
      expect(fake.requests("fake").map((q) => q.body.shape)).toEqual(["stream", "fold"]);
      expect(r.result, r.stderr).toMatchObject({ is_error: true, result: "Fake provider took too long: the reply did not finish within 9 s without streaming, so it was stopped and not sent again" });
      expect(took).toBeLessThan(10000);
      expect(fake.requests("fake")[1].closed).toBe(true);
    }, 60000);

    test("a marked error mid-stream is not re-sent", async () => {
      fake.script("fake", { events: [...text("a"), fail("terminal", "stop now")] });
      const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol"], env: E2E_ENV(fake), ...home });
      expect(r.result.result).toBe("stop now");
      expect(fake.requests("fake").length).toBe(1);
    }, 60000);
  });
});
