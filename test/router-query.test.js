// The effort router's side query (meow-router-query.js): what routerQuery hands upstream's
// queryModel for each model alias, what it returns, that an abort rejects, and what
// ensureRouterConfigured hands the runtime. The module's own functions run from a built tree
// (test/upstream-link.js), with queryModel, the model pickers and the pricing stood in, so no
// request leaves the process and no config is read.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { link } from "./upstream-link.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
// skipped only where there is no tree at all; a tree without the router fails
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;

const SCHEMA = { type: "object", properties: { level: { type: "string" } }, required: ["level"], additionalProperties: false };
const ARGS = { systemPrompt: "You set the effort.", userPrompt: "## Request\nfix it", schema: SCHEMA, model: "haiku", effort: "medium", querySource: "meow_router", maxTokens: 2000 };
// what upstream's pickers return for each alias (stood in: they read the provider and the config)
const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };

// A response as collectAssistantMessage returns it: the streamed message, its final usage
// written on at message_delta, thinking before the answer.
const response = (over = {}) => ({
  type: "assistant",
  isApiErrorMessage: false,
  message: {
    model: "claude-haiku-5-5-20261101",
    content: [{ type: "thinking", thinking: "a read step" }, { type: "text", text: '{"level":' }, { type: "text", text: '"low"}' }],
    usage: { input_tokens: 900, output_tokens: 40, cache_read_input_tokens: 2400, cache_creation_input_tokens: 0 },
  },
  ...over,
});

async function setup({ reply = () => response(), configureRouter, models = MODELS } = {}) {
  if (!fs.existsSync(`${SRC}/meow-router-query.js`)) throw new Error(`${SRC}: no meow-router-query.js (the router's side query is not in this tree)`);
  const calls = [];
  const priced = [];
  const eng = await link(SRC, "meowcode-engine.js");
  const APIUserAbortError = eng.get("APIUserAbortError");
  const mod = await link(SRC, "meow-router-query.js", {
    // upstream's queryModel, as far as the router sees it: an abort before any output rejects
    // the way collectAssistantMessage rejects it
    queryModel: async (req) => {
      calls.push(req);
      if (req.signal.aborted) throw new APIUserAbortError();
      return reply(req);
    },
    getDefaultHaikuModel: () => models.haiku,
    getDefaultSonnetModel: () => models.sonnet,
    resolveModelAlias: (alias) => (alias === "opus" ? models.opus : null),
    calculateModelCostInUsd: (model, usage) => (priced.push({ model, usage }), 0.00125),
    ...(configureRouter && { configureRouter }),
  });
  return { calls, priced, mod, APIUserAbortError };
}

suite("routerQuery", () => {
  test("hands queryModel the router's model, effort, schema and isolation for each model alias", async () => {
    const { calls, mod } = await setup();
    const routerQuery = mod.get("routerQuery");
    const credentials = { accessToken: "tok", expiresAt: 1 };
    for (const [alias, id] of Object.entries(MODELS)) {
      await routerQuery({ ...ARGS, model: alias, effort: "low", credentials });
      const req = calls.at(-1);
      expect(req.options.model).toBe(id);
      expect(req.options.hookEffortValue).toBe("low");
      // every 5.5 model thinks adaptively, so the effort governs how much
      expect(req.thinkingConfig).toEqual({ type: "adaptive" });
    }
    const req = calls.at(-1);
    expect(req.systemPrompt).toEqual(["You set the effort."]);
    expect(req.userPrompt).toBe("## Request\nfix it");
    expect(req.thinkingConfig).toEqual({ type: "adaptive" });
    expect(req.outputFormat).toEqual({ type: "json_schema", schema: SCHEMA });
    expect(req.signal).toBeInstanceOf(AbortSignal);
    expect(req.signal.aborted).toBe(false);
    const { agentContext, ...rest } = req.options;
    expect(agentContext.agentType).toBe("main");
    expect(rest).toEqual({
      model: MODELS.opus,
      hookEffortValue: "low",
      maxOutputTokensOverride: 2000,
      enablePromptCaching: true,
      leavesLimitStateAlone: true,
      toolFreeHelper: true,
      agents: [],
      mcpTools: [],
      hasAppendSystemPrompt: false,
      isNonInteractiveSession: false,
      querySource: "meow_router",
      credentials,
    });
    // upstream's helper-effort hook resolves the user's effort, not the router's: never passed;
    // nor is effortValue, which CLAUDE_CODE_EFFORT_LEVEL outranks (router-wire.test.js runs it)
    expect("helperEffortFor" in req.options).toBe(false);
    expect("effortValue" in req.options).toBe(false);
  });

  test("a model without adaptive thinking gets thinking off, never a thinking budget inside the token cap", async () => {
    // Haiku 4.5 (ANTHROPIC_SMALL_FAST_MODEL, ANTHROPIC_DEFAULT_HAIKU_MODEL, a provider's fallback)
    const { calls, mod } = await setup({ models: { ...MODELS, haiku: "claude-haiku-4-5", opus: "claude-opus-4-6" } });
    const routerQuery = mod.get("routerQuery");
    await routerQuery({ ...ARGS, model: "haiku", maxTokens: 4000 });
    expect(calls[0].options.model).toBe("claude-haiku-4-5");
    expect(calls[0].thinkingConfig).toEqual({ type: "disabled", mechanical: true });
    // CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING turns a 4.6 model to a budget: thinking off there too
    await routerQuery({ ...ARGS, model: "opus" });
    expect(calls[1].thinkingConfig).toEqual({ type: "adaptive" });
    const before = process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING;
    process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING = "1";
    try {
      await routerQuery({ ...ARGS, model: "opus" });
      expect(calls[2].thinkingConfig).toEqual({ type: "disabled", mechanical: true });
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING;
      else process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING = before;
    }
  });

  test("the query source and token cap are the caller's; no credentials yet means upstream's default auth", async () => {
    const { calls, mod } = await setup();
    const routerQuery = mod.get("routerQuery");
    await routerQuery({ ...ARGS, querySource: "meow_router_audit", maxTokens: 4000 });
    expect(calls[0].options).toMatchObject({ querySource: "meow_router_audit", maxOutputTokensOverride: 4000 });
    // the process's first turn, before any main request: no credentials to hand on
    expect(calls[0].options.credentials).toBeUndefined();
  });

  test("returns the text, the final usage, the cost and the resolved model", async () => {
    const { priced, mod } = await setup();
    const out = await mod.get("routerQuery")(ARGS);
    expect(out).toEqual({
      text: '{"level":"low"}',
      usage: { input_tokens: 900, output_tokens: 40, cache_read_input_tokens: 2400, cache_creation_input_tokens: 0 },
      costUsd: 0.00125,
      model: "claude-haiku-5-5-20261101",
      isError: false,
    });
    expect(priced).toEqual([{ model: "claude-haiku-5-5-20261101", usage: out.usage }]);
  });

  test("an API error message is an error, and its synthetic model is never priced", async () => {
    const error = response({ isApiErrorMessage: true });
    error.message = { ...error.message, model: "<synthetic>", content: [{ type: "text", text: "API Error: overloaded" }] };
    const { priced, mod } = await setup({ reply: () => error });
    const out = await mod.get("routerQuery")(ARGS);
    expect(out).toMatchObject({ text: "API Error: overloaded", costUsd: 0, isError: true });
    expect(priced).toEqual([]);
  });

  test("an answer cut at its token cap is priced at the cap, on the model asked for", async () => {
    // upstream yields its max-tokens error last, and collectAssistantMessage keeps only that: the
    // billed tokens are gone, so the cap is the floor
    const cut = (apiErrorParams) => () => ({
      type: "assistant",
      isApiErrorMessage: true,
      apiError: "max_output_tokens",
      apiErrorParams,
      error: "max_output_tokens",
      message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: the response exceeded the output token maximum." }], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    });
    const floor = { input_tokens: 0, output_tokens: 6000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    for (const params of [{ cut: "output_limit" }, { cut: "context_window" }]) {
      const { priced, mod } = await setup({ reply: cut(params) });
      const out = await mod.get("routerQuery")({ ...ARGS, maxTokens: 6000 });
      expect(out).toMatchObject({ costUsd: 0.00125, isError: true });
      expect(priced).toEqual([{ model: MODELS.haiku, usage: floor }]);
    }
  });

  test("an abort before any output rejects, and decide reports it as aborted", async () => {
    const { mod, APIUserAbortError } = await setup();
    const routerQuery = mod.get("routerQuery");
    const controller = new AbortController();
    controller.abort();
    await expect(routerQuery({ ...ARGS, signal: controller.signal })).rejects.toBeInstanceOf(APIUserAbortError);
    const { decide } = await import(`${SRC}/meow-router-client.js`);
    const outer = new AbortController();
    const pending = decide({ digest: "## Request\nfix it", choice: "haiku-medium", query: routerQuery, signal: outer.signal });
    outer.abort();
    expect(await pending).toMatchObject({ ok: false, error: "aborted" });
  });

  test("decide over routerQuery: a decision, with its usage and cost", async () => {
    const answer = response();
    answer.message = { ...answer.message, content: [{ type: "text", text: '{"level":"low","confidence":0.8,"kind":"read","reason":"reading files"}' }] };
    const { calls, mod } = await setup({ reply: () => answer });
    const { decide } = await import(`${SRC}/meow-router-client.js`);
    const out = await decide({ digest: "## Request\nfix it", choice: "haiku-high", query: mod.get("routerQuery") });
    expect(out).toMatchObject({ ok: true, decision: { level: "low", confidence: 0.8, kind: "read", reason: "reading files" }, costUsd: 0.00125 });
    expect(calls[0].options).toMatchObject({ model: MODELS.haiku, hookEffortValue: "high", querySource: "meow_router", maxOutputTokensOverride: 6000 });
  });
});

suite("ensureRouterConfigured", () => {
  test("configures the runtime once, with upstream's settings, session id, env effort and output pricing", async () => {
    const configured = [];
    const { mod, priced } = await setup({ configureRouter: (o) => configured.push(o) });
    const ensure = mod.get("ensureRouterConfigured");
    ensure();
    ensure();
    expect(configured).toHaveLength(1);
    const o = configured[0];
    const { readSubagentSettings } = await import(`${SRC}/meow-subagent-settings.js`);
    expect(o.query).toBe(mod.get("routerQuery"));
    expect(o.settings).toBe(readSubagentSettings);
    expect(o.sessionId).toBe(mod.get("currentSessionId"));
    expect(o.envEffort).toBe(mod.get("getEffortLevelFromEnvironment"));
    // the clock, the timers, the log and its reader are the runtime's own defaults (ruling 1)
    expect(Object.keys(o).sort()).toEqual(["envEffort", "priceOutput", "query", "sessionId", "settings"]);
    expect(o.priceOutput("claude-opus-5-5", 1000)).toBe(0.00125);
    expect(priced).toEqual([{ model: "claude-opus-5-5", usage: { input_tokens: 0, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }]);
  });
});
