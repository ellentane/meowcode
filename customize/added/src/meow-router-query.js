// The effort router's side query, and its hookup to upstream (spec §2–§3). The router, the
// next-message classifier and the auditor all ask their model through routerQuery, the `query`
// every router module is handed:
//   query({ systemPrompt, userPrompt, schema, model, effort, querySource, maxTokens, signal,
//           credentials }) -> Promise<{ text, usage, costUsd, model, isError }>
// `model` is an alias (haiku, sonnet, opus); the returned `model` is the id that answered.
// It runs upstream's queryModel the way upstream runs its own helpers (queryHaikuWithModel): under
// the caller's query source (meow_router, meow_router_signal, meow_router_audit: auxiliary sources,
// so their usage never reaches the main loop's counters, while upstream still adds their cost to
// the session's /cost totals), with the session's sticky betas cloned, its rate-limit state left
// alone and no tools. Thinking is adaptive where the model takes it, so the effort the caller picks
// governs how much the model thinks (queryModel's default, thinking off, would make Haiku's three
// efforts all but the same for a short JSON answer). The effort goes in as a hook's would, the one
// place CLAUDE_CODE_EFFORT_LEVEL doesn't outrank, as upstream's own sideQuery passes an explicit
// effort. The answer is structured output against the caller's schema.
//
// ensureRouterConfigured hands the runtime (meow-router-session.js) these upstream functions,
// once per process. Patch 74 calls it before the main session's requests.
import { queryModel, joinTextBlocks } from "./meowcode-engine.js";
import { calculateModelCostInUsd, createMainAgentContext, getDefaultHaikuModel, getDefaultSonnetModel, resolveModelAlias, resolveModelIdentity, resolveThinkingSettings } from "./services/api/cloud/cloud-provider-cache.js";
import { getEffortLevelFromEnvironment } from "./agent/models/permission-effort-config.js";
import { currentSessionId, getThinkingTypeOverride } from "./vendor/lodash/is-equal.js";
import { readSubagentSettings } from "./meow-subagent-settings.js";
import { configureRouter } from "./meow-router-session.js";

// The model id for an alias, picked the way upstream's own helpers pick it: haiku honours
// ANTHROPIC_SMALL_FAST_MODEL as every upstream side query on Haiku does. Anything else is taken
// as an id already.
function routerModelId(alias) {
  if (alias === "haiku") return getDefaultHaikuModel();
  if (alias === "sonnet") return getDefaultSonnetModel();
  if (alias === "opus") return resolveModelAlias("opus");
  return alias;
}

// Adaptive thinking where the request builder will send it, the test it applies itself (the
// model's support, CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING, a runtime override); else thinking off,
// queryModel's default. Asking for thinking where the builder turns it into a budget would give a
// budget of at least 1024 tokens inside the caller's token cap, which a small cap can't hold.
function routerThinking(id) {
  try {
    const adaptive = resolveThinkingSettings({ runtimeOverride: getThinkingTypeOverride(id), resolvedModel: id, canonicalModel: resolveModelIdentity(id) }) === "adaptive";
    if (adaptive) return { type: "adaptive" };
  } catch {}
  return { type: "disabled", mechanical: true };
}

// What `tokens` output tokens cost on `model`, priced by upstream.
function priceOutput(model, tokens) {
  return calculateModelCostInUsd(model, { input_tokens: 0, output_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
}

// One side query. `credentials` are the main session's latest (the runtime adds them); undefined,
// as on the process's first turn before any main request, means upstream's default auth. An abort
// before any output rejects (upstream's APIUserAbortError). An API error resolves as isError; its
// message is upstream's synthetic one, with no usage and no price, so it costs nothing, except an
// answer cut at its token cap: that one was billed, and the cap on the model asked for is the floor.
async function routerQuery({ systemPrompt, userPrompt, schema, model, effort, querySource, maxTokens, signal, credentials } = {}) {
  const id = routerModelId(model);
  const response = await queryModel({
    systemPrompt: Array.isArray(systemPrompt) ? systemPrompt : [String(systemPrompt ?? "")],
    userPrompt,
    outputFormat: schema ? { type: "json_schema", schema } : undefined,
    signal: signal ?? new AbortController().signal,
    thinkingConfig: routerThinking(id),
    options: {
      model: id,
      // a hook's effort ranks above CLAUDE_CODE_EFFORT_LEVEL, which would replace an effortValue
      // (and send none under `auto`); not helperEffortFor, which queryModel drops and which would
      // resolve the user's effort rather than the router's
      hookEffortValue: effort,
      maxOutputTokensOverride: maxTokens,
      enablePromptCaching: true,
      leavesLimitStateAlone: true,
      toolFreeHelper: true,
      agents: [],
      mcpTools: [],
      hasAppendSystemPrompt: false,
      isNonInteractiveSession: false,
      agentContext: createMainAgentContext(),
      querySource,
      credentials,
    },
  });
  const message = response?.message ?? {};
  const isError = response?.isApiErrorMessage === true;
  // the final usage: upstream writes it onto the streamed message at message_delta
  const usage = message.usage ?? null;
  // upstream yields its max-tokens error last, and only the last message comes back
  const cut = isError && (response?.apiErrorParams?.cut === "output_limit" || response?.error === "max_output_tokens");
  let costUsd = 0;
  try {
    const cost = cut ? priceOutput(id, maxTokens) : !isError && usage ? calculateModelCostInUsd(message.model, usage) : 0;
    if (Number.isFinite(cost)) costUsd = cost;
  } catch {}
  return {
    text: Array.isArray(message.content) ? joinTextBlocks(message.content) : "",
    usage,
    costUsd,
    model: typeof message.model === "string" ? message.model : null,
    isError,
  };
}

// The runtime's upstream functions, handed over once per process; later calls do nothing. The
// clock, the timers, the log and its reader are the runtime's own defaults.
const ROUTER = { configured: false };
function ensureRouterConfigured() {
  if (ROUTER.configured) return;
  ROUTER.configured = true;
  try {
    configureRouter({
      query: routerQuery,
      settings: readSubagentSettings,
      sessionId: currentSessionId,
      envEffort: getEffortLevelFromEnvironment,
      priceOutput,
    });
  } catch {}
}

export { routerQuery, ensureRouterConfigured };
